import initSqlJs from 'sql.js';
import { looksLikeSuffix, sniffFormat } from './formatSniff';
import { resolveSqliteWal, type SqliteLog } from './sqliteWal';
import { quoteIdentifier } from './sqlNames';
import {
  clipNativeType,
  clipStat,
  exceedsStatsCellCap,
  histogramFromCounts,
  kindFromCounts,
  planHistogram,
  reportStatsFailure,
  skippedStats,
  StatsCache,
  STATS_TOO_LARGE_REASON,
  statsLimits,
} from './columnStats';
import {
  compileCellPredicate,
  exceedsFilterCellCap,
  filterLimits,
  hasUnknownColumn,
  FILTER_FAILED_REASON,
  FILTER_TOO_LARGE_REASON,
  FILTER_UNKNOWN_COLUMN_REASON,
  reportFilterFailure,
  SORT_TOO_LARGE_REASON,
  type ColumnFilterSpec,
  type FilterOutcome,
} from './filter';
import type { SortRequest } from './filterMessage';
import { SORT_ROW_NUMBER } from './sort';
import {
  clampMaxRows,
  emptyMultiTableData,
  errorMessage,
  pickTable,
  type Cell,
  type ColumnKind,
  type ColumnStats,
  type MultiTableData,
  type MultiTableParseOutcome,
  type ParsedTable,
  type ParseError,
  type TableRef,
  type TableStats,
} from './tableData';

type SqlJsStatic = Awaited<ReturnType<typeof initSqlJs>>;
type SqliteDatabase = InstanceType<SqlJsStatic['Database']>;
export type SqlCellValue = number | string | Uint8Array | null;

export interface SqliteHandle {
  readonly db: SqliteDatabase;
  /**
   * What the `-wal` file did to this open, as a line for the user (see `resolveSqliteWal`).
   * `readSelectedTable` shows it beside the row count.
   */
  readonly walNote?: string;
  close(): void;
}

// Lazily initializes the WASM VM once per extension-host process --
// instantiating it is comparatively expensive, and every file open/table
// switch after the first reuses this same cached instance.
let sqlJsPromise: Promise<SqlJsStatic> | undefined;
function loadSqlJs(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs({
      // sql.js's default locateFile resolution can behave differently
      // depending on how the caller itself was loaded (ts-node vs. an
      // esbuild-bundled, `external`-kept require) -- resolving the wasm
      // binary explicitly here works identically in both.
      locateFile: () => require.resolve('sql.js/dist/sql-wasm.wasm'),
    });
  }
  return sqlJsPromise;
}


/**
 * SQL for a value as SQLite itself prints it (what the `sqlite3` CLI shows): `CAST(.. AS TEXT)`,
 * which keeps every 64-bit INTEGER exact (sql.js would hand JS a rounded `number` past 2^53) and
 * prints a REAL in SQLite's form (`1.0`, `1.0e+300`); a BLOB as `X'00FF41'` (`quote`), so it
 * cannot pass for text; NULL stays NULL. Every read of a table's rows goes through this, in SQL,
 * so the table, a filter's rows and the filter predicate all see one text.
 */
export function sqliteTextExpr(column: string): string {
  return `CASE typeof(${column}) WHEN 'blob' THEN quote(${column}) ELSE CAST(${column} AS TEXT) END`;
}

/** A row read through `sqliteTextExpr`: every value is text or NULL. */
export function textRow(values: SqlCellValue[]): Cell[] {
  return values.map((value) => (value === null ? null : String(value)));
}

/** The names `c0..cN-1` a read renames a table's columns to, so views with duplicate or odd names work. */
function columnAliases(columnCount: number): string[] {
  return Array.from({ length: columnCount }, (_, i) => `c${i}`);
}

/** How `textSelect` sorts: the sort, and the SQL for each row's position in the table's own order. */
interface SqliteSortPlan {
  sort: SortRequest;
  rowOrder: string;
}

/**
 * `SELECT` of `table`'s rows as text, its columns renamed `c0..cN` in a CTE (so views with
 * duplicate or odd column names work, and only integers and the quoted name are interpolated).
 * With a sort the rows come in sort.ts's order: blank cells (NULL or '') last, then SQLite's own
 * order of the column (numbers, text, BLOBs), ties in the table's row order (`rowOrder`, taken in
 * the CTE: SQLite's sorter is not stable). `NULLIF(c, '')` makes a NULL and an empty string the
 * same blank, so they tie too.
 */
function textSelect(quotedTable: string, columnCount: number, where = '', limit?: number, sorted?: SqliteSortPlan): string {
  const aliases = columnAliases(columnCount);
  const source = sorted
    ? `WITH s(${[...aliases, SORT_ROW_NUMBER].join(', ')}) AS (SELECT *, ${sorted.rowOrder} FROM ${quotedTable}) `
    : `WITH s(${aliases.join(', ')}) AS (SELECT * FROM ${quotedTable}) `;
  const order = sorted
    ? ` ORDER BY NULLIF(s.c${sorted.sort.column}, '') ${sorted.sort.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, s.${SORT_ROW_NUMBER}`
    : '';
  return (
    source +
    `SELECT ${aliases.map(sqliteTextExpr).join(', ')} FROM s${where ? ` WHERE ${where}` : ''}` +
    order +
    (limit !== undefined && Number.isFinite(limit) ? ` LIMIT ${limit}` : '')
  );
}

/** The tie-break of a source without a rowid: its rows numbered in the CTE (see `rowOrderOf`). */
const NUMBERED_ROWS = 'row_number() OVER ()';

/**
 * SQL for each row's position in the order `SELECT * FROM table` reads it, the tie-break of a
 * sort. A table's own rowid is that order and costs nothing; a view (or a WITHOUT ROWID table)
 * has none, so it numbers its rows in the CTE, which makes SQLite copy the whole table first
 * (measured ~0.6 us a row more). The rowid is reached by whichever of its names (`rowid`,
 * `_rowid_`, `oid`) no column of the table took. (A table with an index covering every column
 * may be read in that index's order instead; ties then follow the rowid, still deterministic.)
 */
function rowOrderOf(handle: SqliteHandle, quotedTable: string, columnNames: readonly string[]): string {
  const taken = new Set(columnNames.map((name) => name.toLowerCase()));
  const alias = ['rowid', '_rowid_', 'oid'].find((name) => !taken.has(name));
  if (alias !== undefined) {
    try {
      handle.db.prepare(`SELECT ${alias} FROM ${quotedTable} LIMIT 0`).free();
      return alias;
    } catch {
      // A view or a WITHOUT ROWID table: "no such column".
    }
  }
  return NUMBERED_ROWS;
}

/** The column names of `quotedTable`, from a zero-row prepare (db.exec drops them for empty results). */
function columnNamesOf(handle: SqliteHandle, quotedTable: string): string[] {
  const probe = handle.db.prepare(`SELECT * FROM ${quotedTable} LIMIT 0`);
  try {
    return probe.getColumnNames();
  } finally {
    probe.free();
  }
}


/**
 * Opens a SQLite database from raw file bytes, sniffing the header first. `walNote` is what
 * `resolveSqliteWal` said about the log the bytes were built with, kept on the handle.
 */
export async function openSqliteDatabase(
  bytes: Uint8Array,
  walNote?: string
): Promise<SqliteHandle | { error: ParseError }> {
  const format = sniffFormat(bytes);
  if (format !== 'sqlite') {
    return {
      error: {
        type: 'SqliteError',
        code: 'NotASqliteFile',
        message: `File does not look like a SQLite database (missing "SQLite format 3" header).${looksLikeSuffix(format)}`,
      },
    };
  }
  try {
    const SQL = await loadSqlJs();
    const db = new SQL.Database(bytes);
    return { db, walNote, close: () => db.close() };
  } catch (err) {
    const message = errorMessage(err);
    return { error: { type: 'SqliteError', code: 'OpenFailed', message } };
  }
}

/** Lists user tables and views in a database, excluding SQLite's own bookkeeping tables. */
export function listSqliteTables(handle: SqliteHandle): TableRef[] {
  const stmt = handle.db.prepare(
    `SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`
  );
  const tables: TableRef[] = [];
  try {
    while (stmt.step()) {
      const [name, type] = stmt.get();
      tables.push({ name: String(name), type: type === 'view' ? 'view' : 'table' });
    }
  } finally {
    stmt.free();
  }
  return tables;
}

// Columns per aggregate scan. Keeps the generated SQL comfortably under
// SQLite's expression/term limits for very wide tables; each chunk is one
// full table scan.
const STATS_COLUMN_CHUNK = 40;
// Aggregates selected per column, in the order buildColumnStats reads them.
const STATS_VALUES_PER_COLUMN = 8;

// Handles are read-only for the document's lifetime, so asking again for an
// already-computed table's stats (including a failure) reuses the answer
// instead of re-scanning.
const statsCache = new StatsCache<SqliteHandle>();

/** A column's kind from its `typeof()` counts (`blobs`: everything that is neither number nor text). */
function sqliteKindOf(ints: number, reals: number, texts: number, blobs: number): ColumnKind {
  return kindFromCounts({ ints, floats: reals, texts, others: blobs, bools: 0, dates: 0 });
}

/**
 * Builds one column's stats from its aggregate row slice. Types come from
 * `typeof()` storage-class counts, not declared column types: SQLite's
 * dynamic typing lets a column declared INTEGER hold text, so declared types
 * aren't trustworthy.
 */
function buildColumnStats(
  handle: SqliteHandle,
  quotedTable: string,
  quotedColumn: string,
  total: number,
  agg: readonly SqlCellValue[]
): ColumnStats {
  const [nonNullRaw, intsRaw, realsRaw, textsRaw, distinctRaw, minRaw, maxRaw, avgRaw] = agg;
  const nonNull = Number(nonNullRaw ?? 0);
  const ints = Number(intsRaw ?? 0);
  const reals = Number(realsRaw ?? 0);
  const texts = Number(textsRaw ?? 0);
  const type = sqliteKindOf(ints, reals, texts, nonNull - ints - reals - texts);

  const stats: ColumnStats = { type, nullCount: total - nonNull };
  if (type === 'other') {
    return stats;
  }
  stats.distinctCount = Number(distinctRaw ?? 0);

  if (type === 'text') {
    stats.min = clipStat(String(minRaw));
    stats.max = clipStat(String(maxRaw));
  } else if ((type === 'integer' || type === 'float') && typeof minRaw === 'number' && typeof maxRaw === 'number') {
    let min = String(minRaw);
    let max = String(maxRaw);
    if (type === 'integer' && !(Number.isSafeInteger(minRaw) && Number.isSafeInteger(maxRaw))) {
      // sql.js hands back a rounded double for INTEGERs beyond 2^53; ask
      // SQLite for the exact text instead.
      const exact = handle.db.exec(
        `SELECT CAST(MIN(${quotedColumn}) AS TEXT), CAST(MAX(${quotedColumn}) AS TEXT) FROM ${quotedTable}`
      )[0]?.values[0];
      min = String(exact?.[0] ?? min);
      max = String(exact?.[1] ?? max);
    }
    stats.min = min;
    stats.max = max;
    if (typeof avgRaw === 'number' && Number.isFinite(avgRaw)) {
      stats.mean = avgRaw;
    }
    const plan = planHistogram(minRaw, maxRaw, type === 'integer');
    if (plan) {
      // CAST(... AS REAL) forces real division (integer / integer would
      // truncate); the two-arg scalar MIN clamps the max value into the last
      // bin, mirroring columnStats.bucketIndex.
      const buckets = handle.db.exec(
        `SELECT MIN(CAST((CAST(${quotedColumn} AS REAL) - ?) / ? AS INTEGER), ?), COUNT(*) ` +
          `FROM ${quotedTable} WHERE ${quotedColumn} IS NOT NULL GROUP BY 1 ORDER BY 1`,
        [plan.lo, plan.width, plan.bins - 1]
      )[0]?.values ?? [];
      stats.histogram = histogramFromCounts(
        plan,
        buckets.map(([bucket, count]) => [Number(bucket), Number(count)] as const)
      );
    }
  }
  return stats;
}

/** The uncached work behind `sqliteTableStats`; may throw. */
function computeSqliteStats(handle: SqliteHandle, quotedTable: string, tableInfoSql: string | null): TableStats | undefined {
  const totalRowCount = Number(handle.db.exec(`SELECT COUNT(*) FROM ${quotedTable}`)[0]?.values[0]?.[0] ?? 0);
  // Zero rows still need the column names, which db.exec drops (see readSqliteTable).
  const probe = handle.db.prepare(`SELECT * FROM ${quotedTable} LIMIT 0`);
  let headers: string[];
  try {
    headers = probe.getColumnNames();
  } finally {
    probe.free();
  }
  if (headers.length === 0) {
    return undefined;
  }
  if (exceedsStatsCellCap(totalRowCount, headers.length, statsLimits.sqliteMaxCells)) {
    return skippedStats(STATS_TOO_LARGE_REASON);
  }

  const columns: ColumnStats[] = [];
  for (let start = 0; start < headers.length; start += STATS_COLUMN_CHUNK) {
    const quotedColumns = headers.slice(start, start + STATS_COLUMN_CHUNK).map(quoteIdentifier);
    const selectList = quotedColumns
      .map(
        (q) =>
          `COUNT(${q}), SUM(typeof(${q}) = 'integer'), SUM(typeof(${q}) = 'real'), ` +
          `SUM(typeof(${q}) = 'text'), COUNT(DISTINCT ${q}), MIN(${q}), MAX(${q}), AVG(${q})`
      )
      .join(', ');
    const row = handle.db.exec(`SELECT COUNT(*), ${selectList} FROM ${quotedTable}`)[0]?.values[0];
    if (!row) {
      return undefined;
    }
    const total = Number(row[0]);
    quotedColumns.forEach((q, i) => {
      const offset = 1 + i * STATS_VALUES_PER_COLUMN;
      columns.push(
        buildColumnStats(handle, quotedTable, q, total, row.slice(offset, offset + STATS_VALUES_PER_COLUMN) as SqlCellValue[])
      );
    });
  }
  // Declared types, by position (`table_info` lists a table's or view's columns in result order).
  // An expression column has none. Skipped when the counts disagree rather than guess.
  const declared = tableInfoSql === null ? [] : (handle.db.exec(tableInfoSql)[0]?.values ?? []);
  if (declared.length === columns.length) {
    declared.forEach((info, i) => {
      const type = typeof info[2] === 'string' ? clipNativeType(info[2]) : '';
      if (type !== '') {
        columns[i].nativeType = type;
      }
    });
  }
  return { columns };
}

/**
 * Whole-table column statistics via SQL push-down (regardless of
 * `tablas.maxRows`): one aggregate scan per chunk of columns plus one small
 * bucket query per numeric column. Computed on request -- the webview asks
 * right after it renders each table -- and synchronous, so it holds the extension
 * host for the duration (hence `statsLimits.sqliteMaxCells`). `undefined` =
 * no stats (no columns, or a failure such as a view with duplicate column
 * names, reported through `statsHooks`); it never throws, and every outcome
 * is remembered per handle.
 */
export function sqliteTableStats(handle: SqliteHandle, tableName: string): TableStats | undefined {
  const quoted = quoteIdentifier(tableName);
  return sqliteSourceStats(handle, tableName, quoted, `PRAGMA table_info(${quoted})`);
}

/**
 * `sqliteTableStats` for any readable source: `quotedTable` is how SQL names it (a table, a view,
 * or a query result's `temp."..."` table) and `key` what its outcome is remembered under, which
 * must be unique for the handle's lifetime (a result's table name is). `tableInfoSql` is the
 * `PRAGMA table_info(..)` that names the declared types (`null`: the source has none).
 */
export function sqliteSourceStats(
  handle: SqliteHandle,
  key: string,
  quotedTable: string,
  tableInfoSql: string | null
): TableStats | undefined {
  const cached = statsCache.lookup(handle, key);
  if (cached.hit) {
    return cached.stats;
  }
  let stats: TableStats | undefined;
  try {
    stats = computeSqliteStats(handle, quotedTable, tableInfoSql);
  } catch (err) {
    reportStatsFailure(err);
  }
  statsCache.store(handle, key, stats);
  return stats;
}

// ── Column filtering ────────────────────────────────────────────────────

const FILTER_FUNCTION = 'tablas_match';

interface FilterState {
  /** The predicates of the filter query currently running, indexed by the UDF's second argument. */
  predicates: Array<(cell: string) => boolean>;
}

const filterStates = new WeakMap<SqliteHandle, FilterState>();

/**
 * Registers the `tablas_match(value, i)` SQL function on first use and returns
 * the per-handle state it reads. The query passes it the cell's text exactly as
 * the table shows it (`sqliteTextExpr`; NULL is matched as '') and it applies the same JS
 * predicate every other format uses -- so a filter means the same thing in
 * every format, including Unicode case folding, which SQLite's own
 * `lower()`/`LIKE` only do for ASCII. Declared with exactly two parameters:
 * sql.js registers a function with arity `func.length`.
 */
function filterStateFor(handle: SqliteHandle): FilterState {
  let state = filterStates.get(handle);
  if (!state) {
    const created: FilterState = { predicates: [] };
    handle.db.create_function(FILTER_FUNCTION, (value: SqlCellValue, i: number) =>
      created.predicates[i](value === null ? '' : String(value)) ? 1 : 0
    );
    filterStates.set(handle, created);
    state = created;
  }
  return state;
}

/**
 * Filters (and with `sort`, sorts) one table/view across all of its rows (regardless of
 * `tablas.maxRows`): up to `maxRows` matching rows plus the exact match count.
 * Without a sort, one pass; only the first `maxRows` matches are read out of the statement.
 * With one, a sorted `LIMIT` query plus a separate `COUNT(*)` when there are filters (stepping a
 * sorted statement to its end just to count makes SQLite hand out every sorted row, measured
 * ~3x slower than the `LIMIT`).
 * Synchronous and uninterruptible (sql.js), hence `filterLimits.sqliteMaxCells` and
 * `filterLimits.sqliteMaxSortRows` (checked against the rows actually sorted: the matches of a
 * table, every row of a view, which numbers them all first). Never throws -- failures come back
 * as a `failedReason`.
 *
 * The query renames the table's columns to `c0..cN` in a CTE, so views with
 * duplicate column names work and nothing user-supplied is spliced into the
 * SQL: the only interpolated pieces are the quoted table name and integers.
 */
export function sqliteTableFilter(
  handle: SqliteHandle,
  tableName: string,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  sort?: SortRequest
): FilterOutcome {
  return sqliteSourceFilter(handle, quoteIdentifier(tableName), specs, maxRows, sort);
}

/** `sqliteTableFilter` for any readable source named `quotedTable` in SQL (see `sqliteSourceStats`). */
export function sqliteSourceFilter(
  handle: SqliteHandle,
  quotedTable: string,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  sort?: SortRequest
): FilterOutcome {
  let state: FilterState | undefined;
  try {
    // Registering the UDF can throw (e.g. a closed database), so it lives inside the try.
    state = filterStateFor(handle);
    const columnNames = columnNamesOf(handle, quotedTable);
    const columnCount = columnNames.length;
    if (columnCount === 0 || hasUnknownColumn(specs, columnCount, sort)) {
      return { failedReason: FILTER_UNKNOWN_COLUMN_REASON };
    }
    const totalRows = Number(handle.db.exec(`SELECT COUNT(*) FROM ${quotedTable}`)[0]?.values[0]?.[0] ?? 0);
    if (exceedsFilterCellCap(totalRows, Math.max(1, specs.length), filterLimits.sqliteMaxCells)) {
      return { failedReason: FILTER_TOO_LARGE_REASON };
    }
    const rowOrder = sort ? rowOrderOf(handle, quotedTable, columnNames) : undefined;
    // A view numbers every row before the WHERE, so its whole size counts, and is refused before
    // any filter runs. A table's rowid costs nothing: only its matches are sorted (checked below).
    if (rowOrder === NUMBERED_ROWS && totalRows > filterLimits.sqliteMaxSortRows) {
      return { failedReason: SORT_TOO_LARGE_REASON };
    }

    state.predicates = specs.map((spec) => compileCellPredicate(spec.filter));
    const where = specs.map((spec, i) => `${FILTER_FUNCTION}(${sqliteTextExpr(`c${spec.column}`)}, ${i})`).join(' AND ');
    let matchCount: number | undefined;
    let sorted: SqliteSortPlan | undefined;
    if (sort && rowOrder !== undefined) {
      matchCount = specs.length === 0 ? totalRows : countWhere(handle, quotedTable, columnCount, where);
      if (matchCount > filterLimits.sqliteMaxSortRows) {
        return { failedReason: SORT_TOO_LARGE_REASON };
      }
      if (matchCount === 0) {
        return { rows: [], matchCount };
      }
      sorted = { sort, rowOrder };
    }
    const stmt = handle.db.prepare(textSelect(quotedTable, columnCount, where, sorted ? maxRows : undefined, sorted));
    const rows: Cell[][] = [];
    let stepped = 0;
    try {
      while (stmt.step()) {
        stepped++;
        if (rows.length < maxRows) {
          rows.push(textRow(stmt.get() as SqlCellValue[]));
        }
      }
    } finally {
      stmt.free();
    }
    return { rows, matchCount: matchCount ?? stepped };
  } catch (err) {
    reportFilterFailure(err);
    return { failedReason: FILTER_FAILED_REASON };
  } finally {
    if (state) {
      state.predicates = [];
    }
  }
}

/** How many rows of `quotedTable` (columns renamed `c0..cN`) satisfy `where`. */
function countWhere(handle: SqliteHandle, quotedTable: string, columnCount: number, where: string): number {
  const aliases = columnAliases(columnCount);
  const sql = `WITH s(${aliases.join(', ')}) AS (SELECT * FROM ${quotedTable}) SELECT COUNT(*) FROM s WHERE ${where}`;
  return Number(handle.db.exec(sql)[0]?.values[0]?.[0] ?? 0);
}

/** Reads one table/view's contents, honoring `maxRowsInput` the same way CSV/Parquet do. */
export function readSqliteTable(
  handle: SqliteHandle,
  tableName: string,
  maxRowsInput?: number
): ParsedTable {
  const maxRows = clampMaxRows(maxRowsInput);
  const quoted = quoteIdentifier(tableName);

  // Headers from the uncast table (a zero-row prepare keeps them for an empty table), rows as
  // SQLite's own text.
  const headers = columnNamesOf(handle, quoted);
  const rows: Cell[][] = [];
  if (headers.length > 0) {
    const stmt = handle.db.prepare(textSelect(quoted, headers.length, '', maxRows));
    try {
      while (stmt.step()) {
        rows.push(textRow(stmt.get() as SqlCellValue[]));
      }
    } finally {
      stmt.free();
    }
  }
  // Fewer rows than the limit (or no limit) is the whole table: no second scan to count it.
  const totalRowCount =
    headers.length > 0 && (maxRows === undefined || rows.length < maxRows)
      ? rows.length
      : Number(handle.db.exec(`SELECT COUNT(*) FROM ${quoted}`)[0]?.values[0]?.[0] ?? 0);

  return {
    headers,
    rows,
    rowCount: rows.length,
    columnCount: headers.length,
    totalRowCount,
    ...(headers.length > 0 && { columnKinds: sqliteColumnKinds(handle, quoted, headers.length, rows.length) }),
  };
}

// Columns per kinds query: four aggregates each, so 250 stays well under SQLite's 2000 result
// columns, and a table of up to that many columns is read in one pass (a view is evaluated once).
const KINDS_COLUMN_CHUNK = 250;

/**
 * The kind of each column over the first `rowLimit` rows (the ones sent), from `typeof()` storage
 * classes like the statistics, never the declared types. Counts only, one pass per chunk of
 * columns, which are renamed `c0..cN` so a view with duplicate names works. Never throws: a column
 * whose kind could not be read is `other` (drawn as text), and the statistics decide the rest.
 */
export function sqliteColumnKinds(handle: SqliteHandle, quotedTable: string, columnCount: number, rowLimit: number): ColumnKind[] {
  const kinds = new Array<ColumnKind>(columnCount).fill(rowLimit === 0 ? 'empty' : 'other');
  if (rowLimit === 0) {
    return kinds;
  }
  try {
    const aliases = columnAliases(columnCount);
    const source = `WITH s(${aliases.join(', ')}) AS (SELECT * FROM ${quotedTable} LIMIT ${rowLimit}) `;
    for (let start = 0; start < columnCount; start += KINDS_COLUMN_CHUNK) {
      const chunk = aliases.slice(start, start + KINDS_COLUMN_CHUNK);
      const selectList = chunk
        .map((a) => `COUNT(${a}), SUM(typeof(${a}) = 'integer'), SUM(typeof(${a}) = 'real'), SUM(typeof(${a}) = 'text')`)
        .join(', ');
      const row = handle.db.exec(`${source}SELECT ${selectList} FROM s`)[0]?.values[0];
      if (!row) {
        continue;
      }
      chunk.forEach((_, i) => {
        const [nonNull, ints, reals, texts] = row.slice(i * 4, i * 4 + 4).map((value) => Number(value ?? 0));
        kinds[start + i] = sqliteKindOf(ints, reals, texts, nonNull - ints - reals - texts);
      });
    }
  } catch (err) {
    reportStatsFailure(err);
  }
  return kinds;
}

/**
 * Selects a table (falling back to the first one, alphabetically, if
 * `desiredTable` is unset or doesn't exist) and reads it, wrapping the
 * result in the `MultiTableData` shape shared by every caller that needs
 * "given an open handle and its table list, produce the next thing to
 * render" -- `parseSqlite` below, and `sqliteEditorProvider.ts`'s
 * `loadInitial`/`handleSelectTable`, which otherwise each re-implement this
 * same selection-fallback + read + wrap sequence.
 */
export function readSelectedTable(
  handle: SqliteHandle,
  tables: TableRef[],
  desiredTable: string | undefined,
  maxRowsInput?: number
): MultiTableData {
  if (tables.length === 0) {
    return emptyMultiTableData();
  }
  const target = pickTable(tables, desiredTable);
  const table = readSqliteTable(handle, target, maxRowsInput);
  const data = handle.walNote === undefined ? table : { ...table, sourceNote: handle.walNote };
  return { tables, selectedTable: target, data };
}

/**
 * One-shot convenience wrapper used by tests and any caller that doesn't
 * need to keep the database open across multiple table selections. The
 * editor provider keeps its own long-lived `SqliteHandle` instead (see
 * `sqliteEditorProvider.ts`) so switching tables re-queries the
 * already-open database rather than re-opening it on every selection.
 */
export async function parseSqlite(
  bytes: Uint8Array,
  maxRowsInput?: number,
  selectedTable?: string,
  log?: SqliteLog
): Promise<MultiTableParseOutcome> {
  const { bytes: resolved, note } = resolveSqliteWal(bytes, log);
  if (resolved.byteLength === 0 && note === undefined) {
    return {
      success: true,
      data: emptyMultiTableData(),
      errors: [],
    };
  }

  const opened = await openSqliteDatabase(resolved, note);
  if ('error' in opened) {
    return { success: false, errors: [opened.error] };
  }

  try {
    const tables = listSqliteTables(opened);
    const data = readSelectedTable(opened, tables, selectedTable, maxRowsInput);
    return { success: true, data, errors: [] };
  } catch (err) {
    const message = errorMessage(err);
    return { success: false, errors: [{ type: 'SqliteError', code: 'ReadFailed', message }] };
  } finally {
    opened.close();
  }
}
