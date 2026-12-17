import type { Statement } from 'sql.js';
import {
  listSqliteTables,
  sqliteColumnKinds,
  sqliteSourceFilter,
  sqliteSourceStats,
  sqliteTextExpr,
  textRow,
  type SqliteHandle,
} from './sqliteParser';
import { type ColumnFilterSpec, type FilterOutcome } from './filter';
import type { SortRequest } from './filterMessage';
import { reportStatsFailure } from './columnStats';
import { RESULT_GONE_REASON, type CatalogColumn, type CatalogTable, type QueryOutcome, type SqlCatalog } from './queryMessage';
import { quoteIdentifier, quoteIdentifierIfNeeded, suggestQueryFor } from './sqlNames';
import { statementTokens } from './sqlScan';
import { clampMaxRows, errorMessage, MAIN_SCHEMA, type Cell, type TableStats } from './tableData';

/**
 * The read-only SQL box over a SQLite database (the engine of `SqliteQueryEngine`, which runs it
 * in a worker thread: sql.js is synchronous and cannot be interrupted, so a query that never
 * ends is stopped by ending the thread). Everything here works on one `SqliteHandle` and is
 * synchronous. Kept free of any `vscode` import so it can be unit-tested from `test/unit/` and
 * bundled into the worker without pulling in the DuckDB engine.
 *
 * A result is kept as a real table, `temp."__tablas_result_<hex>_<seq>"`, so the table-keyed
 * statistics and filters serve it like any table (the same way `duckdbRunQuery` does for DuckDB).
 * A temp table lives in `sqlite_temp_master`, so `listSqliteTables` never lists it.
 */

/** Limits of the SQL box (mutable so tests can drive the paths they guard). */
export const sqliteQueryLimits = {
  /** Wall-clock budget of one request, enforced by ending the worker (see `SqliteQueryEngine`). */
  timeoutMs: 30_000,
  /** Longest query text accepted; the webview's textarea carries the same `maxlength`. */
  maxSqlLength: 100_000,
  /** Most rows a result keeps as a table (at least `tablas.maxRows`). */
  maxResultRows: 100_000,
  /** Rough size a result may take while buffered (estimated from its values); never below `tablas.maxRows` rows. */
  maxResultBytes: 128 * 1024 * 1024,
  /** Columns sent in the completion catalog; the rest is left out (`SqlCatalog.truncated`). */
  maxCatalogColumns: 20_000,
};

// Writers (and statements that change the session) recognisable by their first word. SQLite
// itself is the authority: `query_only` is on while a query runs, so a writer that hides behind
// `WITH` (`WITH x AS (..) DELETE ..`) fails with "attempt to write a readonly database".
const REFUSED_LEADING_WORDS: ReadonlySet<string> = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'CREATE',
  'DROP',
  'ALTER',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'ANALYZE',
  'BEGIN',
  'COMMIT',
  'END',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
]);

// The PRAGMAs that only read. Any other (`query_only`, `writable_schema`, `journal_mode`, ...)
// can change the session, and `PRAGMA name(value)` sets as `name = value` does.
const READING_PRAGMAS: ReadonlySet<string> = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'TABLE_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'DATABASE_LIST',
  'COMPILE_OPTIONS',
  'FUNCTION_LIST',
  'COLLATION_LIST',
  'PRAGMA_LIST',
  'MODULE_LIST',
]);

const READ_ONLY_HINT = 'Only read queries can be run here (SELECT/WITH, VALUES, EXPLAIN, and the PRAGMAs that read the schema).';

function refusalFor(word: string): string {
  const article = /^[AEIOU]/.test(word) ? 'an' : 'a';
  return `${READ_ONLY_HINT} This is ${article} ${word} statement.`;
}

/**
 * Why `sql` cannot run here, or `undefined` when it may: too long, nothing to run, a statement
 * that starts with a writer's word, or a `PRAGMA` that is not one of the readers. Decided from the
 * text alone, before anything is prepared, for every statement of the text.
 */
export function refuseSqliteQuery(sql: string): string | undefined {
  if (sql.length > sqliteQueryLimits.maxSqlLength) {
    return `The query is too long (${sql.length.toLocaleString()} characters; the limit is ${sqliteQueryLimits.maxSqlLength.toLocaleString()}).`;
  }
  const statements = statementTokens(sql, 8);
  if (statements.length === 0) {
    return 'Type a query to run.';
  }
  for (const tokens of statements) {
    const word = tokens[0];
    if (REFUSED_LEADING_WORDS.has(word)) {
      return refusalFor(word);
    }
    // A PRAGMA is also run by `EXPLAIN PRAGMA ..` / `EXPLAIN QUERY PLAN PRAGMA ..` (SQLite applies a
    // flag pragma while compiling it), so it is checked wherever it starts the statement's real text.
    const at = word === 'PRAGMA' ? 0 : word === 'EXPLAIN' ? tokens.indexOf('PRAGMA', 1) : -1;
    if (at >= 0) {
      // `PRAGMA name ..` or `PRAGMA schema.name ..`; a quoted name, or `=` after the name, is refused.
      const direct = READING_PRAGMAS.has(tokens[at + 1]) && tokens[at + 2] !== '=';
      const qualified = tokens[at + 2] === '.' && READING_PRAGMAS.has(tokens[at + 3]) && tokens[at + 4] !== '=';
      if (!direct && !qualified) {
        return `${READ_ONLY_HINT} This PRAGMA is not one of them.`;
      }
    }
  }
  return undefined;
}

type RawValue = number | bigint | string | Uint8Array | null;

/** The result table the handle currently holds (one per handle: the newest). */
interface ResultTable {
  seq: number;
  /** The table's name, unique for the handle's lifetime (also the statistics cache key). */
  name: string;
  /** `temp."<name>"`, how SQL refers to it. */
  quoted: string;
  columns: number;
}

const resultTables = new WeakMap<SqliteHandle, ResultTable>();

/** Rough bytes a row takes in memory, from its values (a stand-in for the result's footprint). */
function rowBytes(row: readonly RawValue[]): number {
  let bytes = 16;
  for (const value of row) {
    bytes += typeof value === 'string' ? 2 * value.length + 8 : value instanceof Uint8Array ? value.byteLength + 8 : 8;
  }
  return bytes;
}

/** Runs `fn` with `query_only` off (the only moment the handle may change, and only its temp tables). */
function whileWritable<T>(handle: SqliteHandle, fn: () => T): T {
  handle.db.run('PRAGMA query_only = 0');
  try {
    return fn();
  } finally {
    handle.db.run('PRAGMA query_only = 1');
  }
}

/** `c0, c1, ..` for `count` columns: a result table's columns, whatever the query called them. */
function resultColumns(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `c${i}`);
}

/**
 * Saves `rows` as the table `temp."name"` with every value in its own storage class. sql.js binds a
 * JS number that is a whole int32 as an INTEGER (a REAL 5.0 would come back `5`) and a bigint as
 * text, so a value that needs it is bound as text/int and cast back by SQL (`CASE ?flag ..`): a
 * second parameter per column says how (1 = bigint to INTEGER, 2 = whole number to REAL). Every
 * other value is bound as it is (a non-whole number as a double, text, a BLOB, NULL), so what the
 * statistics, filters and the table see is what the query returned.
 */
function saveRows(handle: SqliteHandle, name: string, columns: number, rows: readonly RawValue[][]): void {
  const quoted = `temp.${quoteIdentifier(name)}`;
  const db = handle.db;
  const slots = resultColumns(columns).map(
    (_, i) => `CASE ?${columns + i + 1} WHEN 1 THEN CAST(?${i + 1} AS INTEGER) WHEN 2 THEN CAST(?${i + 1} AS REAL) ELSE ?${i + 1} END`
  );
  // The table is created inside the transaction (SQLite DDL is transactional), so a failed insert
  // rolls it back too and nothing is left to drop.
  db.run('BEGIN');
  let insert: Statement | undefined;
  try {
    db.run(`CREATE TEMP TABLE ${quoteIdentifier(name)} (${resultColumns(columns).join(', ')})`);
    insert = db.prepare(`INSERT INTO ${quoted} VALUES (${slots.join(', ')})`);
    for (const row of rows) {
      const params: Array<string | number | Uint8Array | null> = new Array(2 * columns).fill(0);
      row.forEach((value, i) => {
        if (typeof value === 'bigint') {
          params[i] = value.toString();
          params[columns + i] = 1;
        } else if (typeof value === 'number') {
          params[i] = value;
          params[columns + i] = Number.isInteger(value) && value === (value | 0) ? 2 : 0;
        } else {
          params[i] = value;
        }
      });
      insert.run(params);
    }
    db.run('COMMIT');
  } catch (err) {
    try {
      db.run('ROLLBACK');
    } catch {
      // nothing to roll back
    }
    throw err;
  } finally {
    insert?.free();
  }
}

/** Drops a result table, ignoring any failure (it may already be gone). */
function dropResultTable(handle: SqliteHandle, table: ResultTable): void {
  try {
    whileWritable(handle, () => handle.db.run(`DROP TABLE IF EXISTS ${table.quoted}`));
  } catch {
    // best effort: the temp database goes with the handle anyway
  }
}

/**
 * Runs one SQL text from the query box and reads at most `maxRowsInput` of the last statement's
 * rows (a result keeps up to `sqliteQueryLimits.maxResultRows`). Several statements run in order and
 * the last one's result is returned, like the `sqlite3` CLI; the earlier ones are stepped to the end
 * and their rows dropped. Only reads run (see `refuseSqliteQuery`), and SQLite's own `query_only`
 * is on while they do. Never throws: problems come back as `{ error }` with SQLite's own message.
 * Synchronous: the caller bounds its time (the worker is ended after `sqliteQueryLimits.timeoutMs`).
 */
export function sqliteRunQuery(
  handle: SqliteHandle,
  sql: string,
  maxRowsInput: number,
  options: { resultSeq?: number } = {}
): QueryOutcome {
  const refusal = refuseSqliteQuery(sql);
  if (refusal !== undefined) {
    return { error: refusal };
  }
  const started = Date.now();
  const maxRows = clampMaxRows(maxRowsInput) ?? 1;
  const rowCap = Math.max(sqliteQueryLimits.maxResultRows, maxRows);
  const db = handle.db;
  let held: Statement | undefined;
  try {
    db.run('PRAGMA query_only = 1');
    // The iterator frees a statement when it advances, so the last one (nothing but comments and
    // `;` left after it) is taken without advancing: that is the one whose rows are kept.
    const iterator = db.iterateStatements(sql);
    for (let step = iterator.next(); !step.done; step = iterator.next()) {
      held = step.value;
      if (statementTokens(iterator.getRemainingSQL(), 1, false, 1).length === 0) {
        break;
      }
      try {
        drain(held);
      } finally {
        held.free();
        held = undefined;
      }
    }
    if (!held) {
      return { error: 'Type a query to run.' };
    }
    const headers = held.getColumnNames();
    const raw: RawValue[][] = [];
    let bytes = 0;
    let capped = false;
    const reader = held as unknown as { get(params: null, config: { useBigInt: boolean }): RawValue[] };
    while (held.step()) {
      if (raw.length >= rowCap || (bytes >= sqliteQueryLimits.maxResultBytes && raw.length >= maxRows)) {
        capped = true;
        break;
      }
      const row = reader.get(null, { useBigInt: true });
      bytes += rowBytes(row);
      raw.push(row);
    }
    held.free();
    held = undefined;
    if (headers.length === 0) {
      return {
        data: { headers: [], rows: [], rowCount: 0, columnCount: 0 },
        truncated: false,
        elapsedMs: Date.now() - started,
      };
    }
    const total = raw.length;
    const table = keepResult(handle, options.resultSeq ?? 0, headers.length, raw);
    raw.length = 0; // the table holds the rows now; let the buffer go before the read-back
    const rows = readBack(handle, table, maxRows);
    return {
      data: {
        headers,
        rows,
        rowCount: rows.length,
        columnCount: headers.length,
        columnKinds: sqliteColumnKinds(handle, table.quoted, headers.length, rows.length),
        ...(total > rows.length && { totalRowCount: total }),
      },
      truncated: total > rows.length || capped,
      elapsedMs: Date.now() - started,
      result: table.seq,
      materializedRows: total,
      ...(capped && { capped: true }),
    };
  } catch (err) {
    return { error: errorMessage(err) };
  } finally {
    try {
      held?.free();
    } catch {
      // best effort
    }
  }
}

/** Steps `statement` to its end, dropping its rows. */
function drain(statement: Statement): void {
  while (statement.step()) {
    // rows of an earlier statement are never shown
  }
}

/** Saves `raw` as the handle's new result table and drops the one it replaces. */
function keepResult(handle: SqliteHandle, seq: number, columns: number, raw: readonly RawValue[][]): ResultTable {
  const name = `__tablas_result_${Math.random().toString(16).slice(2, 10)}_${seq}`;
  const table: ResultTable = { seq, name, quoted: `temp.${quoteIdentifier(name)}`, columns };
  try {
    whileWritable(handle, () => saveRows(handle, name, columns, raw));
  } catch (err) {
    throw new Error(`The result could not be kept: ${errorMessage(err)}`, { cause: err });
  }
  const previous = resultTables.get(handle);
  resultTables.set(handle, table);
  if (previous) {
    dropResultTable(handle, previous);
  }
  return table;
}

/** The first `maxRows` rows of a result table, as SQLite prints them (`sqliteTextExpr`). */
function readBack(handle: SqliteHandle, table: ResultTable, maxRows: number): Cell[][] {
  const select = resultColumns(table.columns).map(sqliteTextExpr).join(', ');
  const statement = handle.db.prepare(`SELECT ${select} FROM ${table.quoted} LIMIT ${maxRows}`);
  const rows: Cell[][] = [];
  try {
    while (statement.step()) {
      rows.push(textRow(statement.get() as Array<string | number | Uint8Array | null>));
    }
  } finally {
    statement.free();
  }
  return rows;
}

/** Statistics of the result kept under `seq`; `undefined` when it is gone (or they failed). */
export function sqliteResultStats(handle: SqliteHandle, seq: number): TableStats | undefined {
  const table = resultTables.get(handle);
  return table && table.seq === seq ? sqliteSourceStats(handle, table.name, table.quoted, null) : undefined;
}

/** `sqliteTableFilter` over the result kept under `seq`; a result that is gone yields a `failedReason`. */
export function sqliteResultFilter(
  handle: SqliteHandle,
  seq: number,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  sort?: SortRequest
): FilterOutcome {
  const table = resultTables.get(handle);
  if (!table || table.seq !== seq) {
    return { failedReason: RESULT_GONE_REASON };
  }
  return sqliteSourceFilter(handle, table.quoted, specs, maxRows, sort);
}

/** Drops the result kept under `seq` (a newer one is left alone), or whichever is held when `seq` is omitted. */
export function sqliteDropResult(handle: SqliteHandle, seq?: number): void {
  const table = resultTables.get(handle);
  if (!table || (seq !== undefined && table.seq !== seq)) {
    return;
  }
  resultTables.delete(handle);
  dropResultTable(handle, table);
}

/** `select * from <table> limit 5` for a table of the file. */
export function suggestSqliteQuery(tableName: string): string {
  return suggestQueryFor(tableName, SQLITE_KEYWORDS);
}

// ── Completion catalog ─────────────────────────────────────────────────

/** The tables and columns of the file, SQLite's functions and keywords, for the box's completion. */
export function sqliteCatalog(handle: SqliteHandle): SqlCatalog {
  const refs = listSqliteTables(handle);
  const tables: CatalogTable[] = [];
  let columnCount = 0;
  let truncated = false;
  const statement = handle.db.prepare('SELECT name, type FROM pragma_table_xinfo(?) WHERE hidden IN (0, 2, 3)');
  try {
    for (const ref of refs) {
      const columns: CatalogColumn[] = [];
      if (!truncated) {
        try {
          statement.bind([ref.name]);
          while (statement.step()) {
            if (columnCount >= sqliteQueryLimits.maxCatalogColumns) {
              truncated = true;
              break;
            }
            const [name, type] = statement.get() as [string, string];
            columns.push({ name, type: String(type ?? ''), sql: quoteIdentifierIfNeeded(name, SQLITE_KEYWORDS) });
            columnCount++;
          }
        } catch (err) {
          reportStatsFailure(err);
        } finally {
          statement.reset();
        }
      }
      tables.push({
        schema: MAIN_SCHEMA,
        name: ref.name,
        type: ref.type === 'view' ? 'view' : 'table',
        schemaSql: MAIN_SCHEMA,
        sql: quoteIdentifierIfNeeded(ref.name, SQLITE_KEYWORDS),
        columns,
      });
    }
  } finally {
    statement.free();
  }
  const functions = namesFrom(handle, 'SELECT DISTINCT name FROM pragma_function_list ORDER BY name');
  const modules = namesFrom(handle, 'SELECT name FROM pragma_module_list ORDER BY name');
  const tableFunctions = [...modules, ...PRAGMA_TABLE_FUNCTIONS].sort();
  return {
    tables,
    functions,
    tableFunctions,
    keywords: SORTED_KEYWORDS,
    ...(truncated && { truncated: true }),
  };
}

const PRAGMA_TABLE_FUNCTIONS = Array.from(READING_PRAGMAS, (pragma) => `pragma_${pragma.toLowerCase()}`);

const CALLABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The callable names one query lists (none when this build lacks the pragma table). */
function namesFrom(handle: SqliteHandle, sql: string): string[] {
  try {
    const rows = handle.db.exec(sql)[0]?.values ?? [];
    return rows.map((row) => String(row[0])).filter((name) => CALLABLE_NAME.test(name));
  } catch {
    return [];
  }
}

/**
 * SQLite's keywords (sqlite.org/lang_keywords.html), lower case. A name that is one is quoted when
 * the box writes it: many may serve as a name by fallback, but quoting is always right. sql.js does
 * not export `sqlite3_keyword_name`, so the list is static.
 */
export const SQLITE_KEYWORDS: ReadonlySet<string> = new Set(
  (
    'abort action add after all alter always analyze and as asc attach autoincrement before begin between by cascade case cast check ' +
    'collate column commit conflict constraint create cross current current_date current_time current_timestamp database default ' +
    'deferrable deferred delete desc detach distinct do drop each else end escape except exclude exclusive exists explain fail filter ' +
    'first following for foreign from full generated glob group groups having if ignore immediate in index indexed initially inner ' +
    'insert instead intersect into is isnull join key last left like limit match materialized natural no not nothing notnull null ' +
    'nulls of offset on or order others outer over partition plan pragma preceding primary query raise range recursive references ' +
    'regexp reindex release rename replace restrict returning right rollback row rows savepoint select set table temp temporary then ' +
    'ties to transaction trigger unbounded union unique update using vacuum values view virtual when where window with without'
  ).split(' ')
);

const SORTED_KEYWORDS: string[] = [...SQLITE_KEYWORDS].sort();
