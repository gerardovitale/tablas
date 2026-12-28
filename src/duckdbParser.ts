import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BIGINT,
  DOUBLE,
  DuckDBInstance,
  DuckDBTypeId,
  JsonDuckDBValueConverter,
  StatementType,
  VARCHAR,
  version,
  type DuckDBConnection,
  type DuckDBDataChunk,
  type DuckDBPreparedStatement,
  type DuckDBResult,
  type DuckDBType,
  type Json,
} from '@duckdb/node-api';
import {
  clipNativeType,
  clipStat,
  histogramFromCounts,
  planHistogram,
  reportStatsFailure,
  skippedStats,
  StatsCache,
  STATS_TIMED_OUT_REASON,
  statsLimits,
} from './columnStats';
import {
  hasUnknownColumn,
  filterLimits,
  ISO_DATE_PREFIX_PATTERN,
  ISO_DAY_LENGTH,
  isIsoDateOperand,
  NUMBER_PATTERN,
  parseNumber,
  FILTER_FAILED_REASON,
  FILTER_TIMED_OUT_REASON,
  FILTER_UNKNOWN_COLUMN_REASON,
  reportFilterFailure,
  type ColumnFilterSpec,
  type CompareOp,
  type FilterOutcome,
} from './filter';
import type { SortRequest } from './filterMessage';
import { SORT_ROW_NUMBER } from './sort';
import { QUERY_CANCELLED_MESSAGE, RESULT_GONE_REASON, type QueryOutcome } from './queryMessage';
import { describeSniffedFormat, looksLikeSuffix, sniffFormat } from './formatSniff';
import { leadingWords } from './sqlScan';
import { duckdbTableId, quoteIdentifier, quoteIdentifierIfNeeded, quoteSqlString } from './sqlNames';
import {
  clampMaxRows,
  emptyMultiTableData,
  emptyParsedTable,
  errorMessage,
  pickTable,
  type Cell,
  MAIN_SCHEMA,
  type ColumnKind,
  type ColumnStats,
  type MultiTableData,
  type MultiTableParseOutcome,
  type ParsedTable,
  type ParseError,
  type TableRef,
  type TableStats,
} from './tableData';

/**
 * Unlike sql.js/exceljs, `@duckdb/node-api` opens a database from a file
 * *path*, not an in-memory byte buffer. To keep `parseDuckdb(bytes, ...)`
 * symmetric with `parseSqlite`/`parseXlsx` -- same signature shape, same
 * unit-test style (fixtures loaded as bytes via `fs.readFileSync`), and
 * correctness over non-local `vscode.FileSystemProvider` filesystems -- the
 * bytes are written to a temp file first, and DuckDB is opened against that.
 * The copy lives in its own private folder and keeps the *source file's name*
 * (see `tempCopyName`: DuckDB derives the catalog name from it, and views can
 * hard-code that catalog). `DuckdbHandle.close()` deletes the folder alongside
 * closing the connection/instance, so every caller that opens a handle also
 * owns cleaning up its temp copy.
 *
 * Known residual limitation: cleanup only happens if `close()` actually
 * runs. If the extension host process is killed (crash, forced quit)
 * between `openDuckdbDatabase` and disposal, the temp folder -- holding a full
 * copy of the source database's bytes -- is orphaned in `os.tmpdir()`. The
 * folder (mode 0700) and file (0600) limit who can read it while it exists,
 * but don't make it self-cleaning; OS temp-dir reaping is the only
 * backstop. SQLite/XLSX don't have this exposure at all, since they never
 * write the source bytes to disk in the first place.
 */
export interface DuckdbHandle {
  readonly connection: DuckDBConnection;
  /** The temp copy of the database file; absent for a handle that is not a copy of a database (see `fileSqlEngine.ts`). */
  readonly tempFilePath?: string;
  /**
   * True when the source's `.wal` was given but the open only worked without it
   * (see `OpenDuckdbOptions.wal`): the view may miss the latest changes. A reload
   * treats that as a failure worth retrying, since the file was changing.
   */
  readonly walDropped?: boolean;
  /**
   * Views whose rows can be read with their position in the view's own order attached, more
   * cheaply than numbering them (a Parquet file's view: `read_parquet(.., file_row_number = true)`),
   * keyed by the view's quoted name: a `FROM` source with the view's columns followed by that
   * position. A sort uses it to break ties (see `filterFor`).
   */
  readonly positionedSources?: ReadonlyMap<string, string>;
  close(): void;
}

/**
 * Settings every DuckDB instance Tablas creates is opened with. Extension
 * auto-install is off: DuckDB otherwise downloads a known extension the moment
 * something needs it (attaching a SQLite file pulls `sqlite_scanner`, a query on
 * an `https://` path pulls `httpfs`), so opening a file or running a read query
 * could fetch and load code from the network. Extensions the user already
 * installed still auto-load. The SQL box refuses `SET`, so a query cannot turn
 * it back on.
 */
export const DUCKDB_INSTANCE_SETTINGS: Readonly<Record<string, string>> = {
  autoinstall_known_extensions: 'false',
};

/** Used when the caller does not say what the source file is called. */
const DEFAULT_TEMP_NAME = 'database.duckdb';

/**
 * The file name of the temp copy. It is the *source file's own name*, not a random
 * one: DuckDB names a database's catalog after its file, and a view can hard-code
 * that catalog (dbt-duckdb writes `"warehouse"."main"."stg_orders"` into view SQL
 * for a file called `warehouse.duckdb`). A copy called `tablas-1a2b.duckdb` has a
 * different catalog, so such a view fails with `schema "warehouse.main" does not
 * exist`. Characters a file name cannot hold are replaced, so any name is safe.
 */
export function tempCopyName(fileName: string | undefined): string {
  const cleaned = Array.from(fileName ?? '')
    .map((ch) => (ch.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(ch) ? '_' : ch))
    .join('')
    .trim();
  return cleaned === '' || cleaned.startsWith('.') ? DEFAULT_TEMP_NAME : cleaned.slice(0, 200);
}


/**
 * Reads `from` (a quoted table, or `table AS s(..) WHERE ..`) as the text DuckDB itself prints
 * for each value: every column cast to VARCHAR in SQL, the same text the `duckdb` CLI shows
 * (`0.1` for a FLOAT, `1.0` for a whole DOUBLE, `3 days 04:00:00` for an INTERVAL, `infinity`
 * for an infinite DATE, `{k=1}` for a MAP). NULL stays `null`. Column *names* must come from an
 * uncast query: `COLUMNS(*)` renames duplicate names (`a`, `a_1`). `shape.exclude` leaves a helper
 * column of `from` out of the rows; `shape.orderBy` goes before the `LIMIT` (it must name `from`'s
 * columns qualified, `s.c1`: a bare `c1` would bind to the cast text of the select list).
 */
async function readTextRows(
  handle: DuckdbHandle,
  from: string,
  limit: number | undefined,
  params?: Array<string | number>,
  types?: DuckDBType[],
  shape: { exclude?: string; orderBy?: string } = {}
): Promise<Cell[][]> {
  const columns = shape.exclude !== undefined ? `COLUMNS(* EXCLUDE (${shape.exclude}))` : 'COLUMNS(*)';
  const sql =
    `SELECT ${columns}::VARCHAR FROM ${from}` +
    (shape.orderBy !== undefined ? ` ORDER BY ${shape.orderBy}` : '') +
    (limit !== undefined && Number.isFinite(limit) ? ` LIMIT ${limit}` : '');
  const reader = await handle.connection.runAndReadAll(sql, params, types);
  return reader.getRowsJson().map((row) => row.map((value) => (value === null ? null : String(value))));
}

/**
 * One cell read via `getRowsJson()`, for the one path that has no table to read text from (a
 * query result whose types could not be saved as a table). node-api's JSON converter is close to
 * DuckDB's text but not equal (`0.10000000149011612` for a FLOAT, an INTERVAL as JSON), which is
 * why every other path goes through `readTextRows`.
 */
export function stringifyDuckdbCell(value: Json): Cell {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}


/**
 * DuckDB's message when the file's storage version is newer than the bundled
 * engine understands. Only the closing sentence tells newer from older: the
 * "version number N, but we can only read ..." line is the same for a file too
 * old to read, which an update would not help. ("... version number 999, but we can only read versions
 * between 64 and 68. The database file was created with an newer version of
 * DuckDB."). Storage is backward- but not forward-compatible, so the only
 * fixes are a newer engine (update Tablas) or re-saving the file for an older
 * one -- neither is obvious from DuckDB's raw text, which reads like a
 * corrupt file.
 */
const NEWER_STORAGE_PATTERN = /created with an? newer version of DuckDB/i;

/**
 * The `ParseError.code` of an open that failed because the file is from a newer DuckDB
 * than the bundled one: unlike a half-written file, trying again cannot help.
 */
export const DUCKDB_NEWER_FORMAT_CODE = 'NewerFormat';

/**
 * The `ParseError.code` of a file whose header says it is a SQLite database. It is
 * never handed to DuckDB, which would attach it through its `sqlite_scanner`
 * extension; the editors open such a file with sql.js instead (see
 * `databaseEditors.ts`), so this only shows when a DuckDB file was replaced by a
 * SQLite one while open. Like a newer format, reading again does not help.
 */
export const DUCKDB_NOT_DUCKDB_CODE = 'NotADuckdbFile';

/** The code for a `DuckDBInstance.create` failure message (see `DUCKDB_NEWER_FORMAT_CODE`). */
export function duckdbOpenErrorCode(message: string): string {
  return NEWER_STORAGE_PATTERN.test(message) ? DUCKDB_NEWER_FORMAT_CODE : 'OpenFailed';
}

/**
 * Whether a failed refresh is worth trying again a moment later: anything (a half-written,
 * empty or unreadable file, a view whose files a build has not written yet) except a file
 * from a newer DuckDB or a SQLite file, which stay unreadable however often they are read.
 */
export function isRetryableReloadFailure(outcome: MultiTableParseOutcome): boolean {
  return (
    !outcome.success &&
    !outcome.errors.some((error) => error.code === DUCKDB_NEWER_FORMAT_CODE || error.code === DUCKDB_NOT_DUCKDB_CODE)
  );
}

/**
 * Turns a `DuckDBInstance.create` failure message into what the user sees.
 * A newer-storage-version failure gets an actionable hint naming the bundled
 * engine version, with DuckDB's own text kept underneath; anything else is
 * returned unchanged. Pure so it can be unit-tested without a native open.
 */
export function describeDuckdbOpenError(message: string, bundledVersion: string): string {
  if (!NEWER_STORAGE_PATTERN.test(message)) {
    return message;
  }
  return (
    `This file was written by a newer DuckDB than the one built into Tablas ` +
    `(DuckDB ${bundledVersion}). Update Tablas, or re-save the file with an older ` +
    `storage_compatibility_version.\n\n${message}`
  );
}

/**
 * Views often read files by a relative path (`read_parquet('../data/*.parquet')`).
 * The database is opened from a temp copy, so DuckDB would resolve those
 * against the extension host's working directory and find nothing. Pointing
 * `file_search_path` at the source file's folder makes them resolve next to the
 * original. Best effort: a failure here must not stop the file from opening.
 * `file_search_path` is a comma-separated list, so a folder with a comma in its
 * name is skipped rather than split.
 */
async function applyFileSearchPath(connection: DuckDBConnection, searchDir: string | undefined): Promise<void> {
  if (!searchDir || searchDir.includes(',')) {
    return;
  }
  try {
    await connection.run(`SET file_search_path = ${quoteSqlString(searchDir)}`);
  } catch {
    // best-effort, as described above
  }
}

/**
 * Opens the temp copy read-only. If a `.wal` sits next to it and the open fails,
 * the WAL is the likely cause (one from another checkpoint than the main file),
 * so it is removed and the copy opened once more without it; the first error
 * is the one thrown if that fails too, since it is about the file as it is.
 */
async function createReadOnlyInstance(tempFilePath: string): Promise<{ instance: DuckDBInstance; walDropped: boolean }> {
  const create = (): Promise<DuckDBInstance> =>
    DuckDBInstance.create(tempFilePath, { ...DUCKDB_INSTANCE_SETTINGS, access_mode: 'READ_ONLY' });
  try {
    return { instance: await create(), walDropped: false };
  } catch (err) {
    const walPath = `${tempFilePath}.wal`;
    if (!fs.existsSync(walPath)) {
      throw err;
    }
    fs.rmSync(walPath, { force: true });
    try {
      return { instance: await create(), walDropped: true };
    } catch {
      throw err;
    }
  }
}

/**
 * Prefixes a failed open's message with what the file looks like, when its
 * header says it is something else (a Parquet file renamed `.db`, a text file):
 * DuckDB's own text for those reads like a corrupt database.
 */
function withSniffedFormat(message: string, bytes: Uint8Array): string {
  const format = sniffFormat(bytes);
  if (format === 'duckdb' || describeSniffedFormat(format) === undefined) {
    return message;
  }
  return `File does not look like a DuckDB database.${looksLikeSuffix(format)}\n\n${message}`;
}

/** Options of `openDuckdbDatabase`. */
export interface OpenDuckdbOptions {
  /** Where relative file paths inside views resolve (see `applyFileSearchPath`). */
  searchDir?: string;
  /** The source file's name, which the temp copy keeps so the catalog name is the same (see `tempCopyName`). */
  fileName?: string;
  /**
   * The bytes of the source's `<file>.wal`, if it has one. DuckDB keeps committed
   * changes there until a checkpoint folds them into the main file, so a database
   * whose writer is still open (DuckDB's UI extension keeps `ui.db` open and most
   * of its data in `ui.db.wal`) looks stale or empty without it. Written next to
   * the copy, where a READ_ONLY open replays it (verified on 2.0.0; a torn last
   * entry from a writer mid-commit is skipped). **Read it before the main file**:
   * a large insert writes its data blocks into the main file and only their
   * location into the WAL, so a WAL read after the main file can point at blocks
   * the copy does not have ("Could not read enough bytes", or wrong data;
   * reproduced). Read first, every block it names is already in the main file.
   * A WAL from another checkpoint than the main file (the writer checkpointed
   * between the two reads) makes the open fail; it is then opened again without
   * the WAL (`walDropped`), a little stale rather than not at all.
   */
  wal?: Uint8Array;
}

/**
 * Opens a DuckDB database from raw file bytes by writing them to a temp
 * file and opening that read-only (see the module comment above), with
 * `DUCKDB_INSTANCE_SETTINGS`. A SQLite file is refused before DuckDB sees it
 * (`DUCKDB_NOT_DUCKDB_CODE`). The failures it rewords are a file from a newer DuckDB than the bundled engine
 * (see `describeDuckdbOpenError`) and a file whose header says it is another
 * format (see `withSniffedFormat`); DuckDB's own text is kept in both.
 */
export async function openDuckdbDatabase(
  bytes: Uint8Array,
  options: OpenDuckdbOptions = {}
): Promise<DuckdbHandle | { error: ParseError }> {
  if (sniffFormat(bytes) === 'sqlite') {
    // DuckDB would open it, through an extension it may have to download.
    return {
      error: {
        type: 'DuckdbError',
        code: DUCKDB_NOT_DUCKDB_CODE,
        message: 'This file is a SQLite database, not a DuckDB one. Close and reopen it to view it as SQLite.',
      },
    };
  }
  // A private folder per open (mode 0700, from mkdtemp), holding the copy under the
  // source file's name. os.tmpdir() is shared and world-readable on a multi-user
  // machine, and this is a full copy of the source database for as long as the
  // handle stays open; unlike sql.js/exceljs, which never touch disk, it would
  // otherwise be readable by any other local user (the file is 0600 as well).
  let tempDir: string | undefined;
  const removeTemp = (): void => {
    if (tempDir === undefined) {
      return;
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup -- a leaked temp folder isn't worth failing the caller over
    }
  };
  let tempFilePath: string;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-db-'));
    tempFilePath = path.join(tempDir, tempCopyName(options.fileName));
    fs.writeFileSync(tempFilePath, bytes, { mode: 0o600 });
    if (options.wal !== undefined && options.wal.byteLength > 0) {
      fs.writeFileSync(`${tempFilePath}.wal`, options.wal, { mode: 0o600 });
    }
  } catch (err) {
    removeTemp();
    const message = errorMessage(err);
    return { error: { type: 'DuckdbError', code: 'OpenFailed', message } };
  }

  let instance: DuckDBInstance;
  let walDropped: boolean;
  try {
    ({ instance, walDropped } = await createReadOnlyInstance(tempFilePath));
  } catch (err) {
    removeTemp();
    const raw = errorMessage(err);
    const message = withSniffedFormat(describeDuckdbOpenError(raw, version()), bytes);
    return { error: { type: 'DuckdbError', code: duckdbOpenErrorCode(raw), message } };
  }

  try {
    const connection = await instance.connect();
    await applyFileSearchPath(connection, options.searchDir);
    return {
      connection,
      tempFilePath,
      ...(walDropped && { walDropped }),
      close: () => {
        try {
          connection.closeSync();
        } catch {
          // best-effort -- nothing more to do if the connection is already gone
        }
        try {
          instance.closeSync();
        } catch {
          // best-effort, same as above
        }
        removeTemp();
      },
    };
  } catch (err) {
    // instance.connect() failed after create() already succeeded -- close
    // the instance itself here (not just the temp file), otherwise it's a
    // native handle leaked for the process's lifetime since no `close()`
    // was ever handed back to the caller to do it.
    try {
      instance.closeSync();
    } catch {
      // best-effort, as above
    }
    removeTemp();
    const message = errorMessage(err);
    return { error: { type: 'DuckdbError', code: 'OpenFailed', message } };
  }
}

// One connection serves a whole document, and `connection.interrupt()` (used
// to cap a runaway stats query) is connection-wide: it kills whatever query
// happens to be running. Users can switch tables faster than stats finish, so
// every operation that touches the connection is queued per handle -- an
// interrupt then only ever hits the stats query that armed it.
const queues = new WeakMap<DuckdbHandle, Promise<void>>();

/**
 * Runs `fn` once every earlier `runExclusive` call on this handle has settled
 * (successfully or not), and resolves/rejects with `fn`'s own outcome. Never
 * nest calls on the same handle: the inner one would wait on the outer forever.
 */
export function runExclusive<T>(handle: DuckdbHandle, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(handle) ?? Promise.resolve();
  const run = previous.then(fn);
  queues.set(handle, run.then(() => undefined, () => undefined));
  return run;
}

// The table list of each handle, by `TableRef.name`. A handle is a snapshot of
// one file's bytes, so its list never changes; the SQL builders below look a
// name up here to know which schema it lives in. A name that was never listed
// (a caller that skipped `listDuckdbTables`) is a bare `main` table.
const tableRefs = new WeakMap<DuckdbHandle, Map<string, TableRef>>();
// And the list itself: stats and filter requests list the tables just to check
// a name is known, which must not re-run the catalog join every time.
const tableLists = new WeakMap<DuckdbHandle, TableRef[]>();

/**
 * The query result a handle keeps as a TEMP table (see `duckdbRunQuery`): the
 * newest one only, since the box shows one result at a time. `seq` is the
 * `run-query` that made it, which is how the webview addresses it; `sqlName` is
 * the table's unique name (also its stats-cache key) and `quoted` how SQL refers
 * to it. Temp tables go away with the connection, so a reload's handle swap
 * drops the old result by itself and the new handle starts with none.
 */
interface ResultTable {
  seq: number;
  sqlName: string;
  quoted: string;
}
const resultTables = new WeakMap<DuckdbHandle, ResultTable>();

/** `"schema"."table"` for a table outside `main`, else `"table"`; see `tableRefs`. */
function quotedTableName(handle: DuckdbHandle, name: string): string {
  const ref = tableRefs.get(handle)?.get(name);
  return ref?.schema !== undefined
    ? `${quoteIdentifier(ref.schema)}.${quoteIdentifier(ref.table ?? name)}`
    : quoteIdentifier(ref?.table ?? name);
}


/**
 * Lists the user tables and views of every schema in the database (not
 * `information_schema` / `pg_catalog`; dbt keeps models in schemas such as
 * `staging` or `main_marts`), `main` first, then by schema and name. Tables
 * in `main` keep their bare name, so a name stays valid however many other
 * schemas the file gains; the rest are `schema.table`. `approxRows` comes from
 * `duckdb_tables()` (no scan) and is left out for views.
 */
export function listDuckdbTables(handle: DuckdbHandle): Promise<TableRef[]> {
  // Still through the queue when cached: a caller that lists first and checks
  // whether it was overtaken (the filter's `seq` check) relies on that wait.
  return runExclusive(handle, async () => {
    const cached = tableLists.get(handle);
    if (cached) {
      return cached;
    }
    const reader = await handle.connection.runAndReadAll(
      `SELECT t.table_schema, t.table_name, t.table_type, d.estimated_size
       FROM information_schema.tables t
       LEFT JOIN duckdb_tables() d
         ON d.database_name = t.table_catalog AND d.schema_name = t.table_schema AND d.table_name = t.table_name
       WHERE t.table_catalog = current_database() AND t.table_schema NOT IN ('information_schema', 'pg_catalog')
       ORDER BY (t.table_schema = '${MAIN_SCHEMA}') DESC, t.table_schema ASC, t.table_name ASC`
    );
    const refs = reader.getRowsJson().map((row): TableRef => {
      const schema = String(row[0]);
      const table = String(row[1]);
      const size = row[3] === null || row[3] === undefined ? NaN : Number(row[3]);
      const name = duckdbTableId(schema === MAIN_SCHEMA ? undefined : schema, table);
      return {
        name,
        type: row[2] === 'VIEW' ? 'view' : 'table',
        ...(schema !== MAIN_SCHEMA && { schema }),
        ...((schema !== MAIN_SCHEMA || name !== table) && { table }),
        ...(Number.isFinite(size) && size >= 0 && { approxRows: size }),
      };
    });
    tableRefs.set(handle, new Map(refs.map((ref) => [ref.name, ref])));
    tableLists.set(handle, refs);
    return refs;
  });
}

/** Column kind implied by DuckDB's own type system (no value inference needed). */
function duckdbKind(typeId: DuckDBTypeId): ColumnKind {
  switch (typeId) {
    case DuckDBTypeId.TINYINT:
    case DuckDBTypeId.SMALLINT:
    case DuckDBTypeId.INTEGER:
    case DuckDBTypeId.BIGINT:
    case DuckDBTypeId.UTINYINT:
    case DuckDBTypeId.USMALLINT:
    case DuckDBTypeId.UINTEGER:
    case DuckDBTypeId.UBIGINT:
    case DuckDBTypeId.HUGEINT:
    case DuckDBTypeId.UHUGEINT:
      return 'integer';
    case DuckDBTypeId.FLOAT:
    case DuckDBTypeId.DOUBLE:
    case DuckDBTypeId.DECIMAL:
      return 'float';
    case DuckDBTypeId.BOOLEAN:
      return 'boolean';
    case DuckDBTypeId.DATE:
    case DuckDBTypeId.TIME:
    case DuckDBTypeId.TIME_TZ:
    case DuckDBTypeId.TIME_NS:
    case DuckDBTypeId.TIMESTAMP:
    case DuckDBTypeId.TIMESTAMP_S:
    case DuckDBTypeId.TIMESTAMP_MS:
    case DuckDBTypeId.TIMESTAMP_NS:
    case DuckDBTypeId.TIMESTAMP_TZ:
      return 'date';
    case DuckDBTypeId.VARCHAR:
    case DuckDBTypeId.ENUM:
    case DuckDBTypeId.UUID:
      return 'text';
    default:
      return 'other'; // BLOB, INTERVAL, LIST, STRUCT, MAP, ARRAY, UNION, BIT, ...
  }
}

// Aggregates selected per column, in the order buildDuckdbColumn reads them.
// Unused slots are selected as NULL so every column has the same layout.
const DUCKDB_STATS_VALUES_PER_COLUMN = 7;

// Handles are read-only for the document's lifetime, so asking again for an
// already-computed table's stats -- including one that timed out or failed --
// reuses the answer instead of re-scanning.
const statsCache = new StatsCache<DuckdbHandle>();

/**
 * Drops the kept statistics of `handle`, for a re-read through the same handle: a view over outside
 * files can show new data. Queued, so a scan already running cannot store its old numbers afterwards.
 */
export function forgetDuckdbStats(handle: DuckdbHandle): Promise<void> {
  return runExclusive(handle, async () => statsCache.forget(handle));
}

function statsSelectList(quotedColumn: string, typeId: DuckDBTypeId): string[] {
  const kind = duckdbKind(typeId);
  const isNumeric = kind === 'integer' || kind === 'float';
  const isFloating = typeId === DuckDBTypeId.FLOAT || typeId === DuckDBTypeId.DOUBLE;
  const x = `CAST(${quotedColumn} AS DOUBLE)`;
  // FLOAT/DOUBLE extremes come back as numbers and are formatted with
  // String() so they match the table cell text (CAST AS VARCHAR gives "10.0").
  const wantsTextExtremes = kind !== 'other' && kind !== 'boolean' && !isFloating;
  return [
    `COUNT(${quotedColumn})`,
    kind === 'other' ? 'NULL' : `COUNT(DISTINCT ${quotedColumn})`,
    wantsTextExtremes ? `CAST(MIN(${quotedColumn}) AS VARCHAR)` : 'NULL',
    wantsTextExtremes ? `CAST(MAX(${quotedColumn}) AS VARCHAR)` : 'NULL',
    isNumeric ? `AVG(${x}) FILTER (WHERE isfinite(${x}))` : 'NULL',
    isNumeric ? `MIN(${x}) FILTER (WHERE isfinite(${x}))` : 'NULL',
    isNumeric ? `MAX(${x}) FILTER (WHERE isfinite(${x}))` : 'NULL',
  ];
}

async function buildDuckdbColumn(
  handle: DuckdbHandle,
  quotedTable: string,
  quotedColumn: string,
  typeId: DuckDBTypeId,
  total: number,
  agg: readonly Json[]
): Promise<ColumnStats> {
  const [nonNullRaw, distinctRaw, minText, maxText, avgRaw, loRaw, hiRaw] = agg;
  const kind = duckdbKind(typeId);
  const stats: ColumnStats = { type: kind, nullCount: total - Number(nonNullRaw ?? 0) };
  if (kind === 'other') {
    return stats;
  }
  stats.distinctCount = Number(distinctRaw ?? 0);

  if (kind === 'text' || kind === 'date') {
    if (typeof minText === 'string' && typeof maxText === 'string') {
      stats.min = clipStat(minText);
      stats.max = clipStat(maxText);
    }
  } else if ((kind === 'integer' || kind === 'float') && typeof loRaw === 'number' && typeof hiRaw === 'number') {
    const isFloating = typeId === DuckDBTypeId.FLOAT || typeId === DuckDBTypeId.DOUBLE;
    stats.min = typeof minText === 'string' && !isFloating ? minText : String(loRaw);
    stats.max = typeof maxText === 'string' && !isFloating ? maxText : String(hiRaw);
    if (typeof avgRaw === 'number' && Number.isFinite(avgRaw)) {
      stats.mean = avgRaw;
    }
    const plan = planHistogram(loRaw, hiRaw, kind === 'integer');
    if (plan) {
      const x = `CAST(${quotedColumn} AS DOUBLE)`;
      // LEAST clamps the max value into the last bin, mirroring
      // columnStats.bucketIndex. GROUP BY/ORDER BY use ordinals: an alias
      // could collide with a user column of the same name. The bounds are
      // bound as explicit DOUBLEs: node-api would otherwise turn a whole
      // number like a HUGEINT column's max into an int64 and reject it.
      const reader = await handle.connection.runAndReadAll(
        `SELECT LEAST(CAST(FLOOR((${x} - ?) / ?) AS BIGINT), ?), COUNT(*) FROM ${quotedTable} ` +
          `WHERE isfinite(${x}) GROUP BY 1 ORDER BY 1`,
        [plan.lo, plan.width, plan.bins - 1],
        [DOUBLE, DOUBLE, BIGINT]
      );
      stats.histogram = histogramFromCounts(
        plan,
        reader.getRowsJson().map((row) => [Number(row[0]), Number(row[1])] as const)
      );
    }
  }
  return stats;
}

/** The uncached work behind `duckdbTableStats`; may throw (including on interrupt). */
async function computeDuckdbStats(handle: DuckdbHandle, quotedTable: string): Promise<TableStats | undefined> {
  // Column names and types come from a zero-row read, which still carries
  // the full result schema.
  const schemaReader = await handle.connection.runAndReadAll(`SELECT * FROM ${quotedTable} LIMIT 0`);
  const headers = schemaReader.columnNames();
  if (headers.length === 0) {
    return undefined;
  }
  const typeIds = headers.map((_, i) => schemaReader.columnTypeId(i));
  const nativeTypes = headers.map((_, i) => clipNativeType(schemaReader.columnType(i).toString()));

  const quotedColumns = headers.map(quoteIdentifier);
  const selectList = quotedColumns.flatMap((q, i) => statsSelectList(q, typeIds[i]));
  const aggReader = await handle.connection.runAndReadAll(
    `SELECT COUNT(*), ${selectList.join(', ')} FROM ${quotedTable}`
  );
  const row = aggReader.getRowsJson()[0];
  if (!row) {
    return undefined;
  }
  const total = Number(row[0]);
  const columns: ColumnStats[] = [];
  for (let i = 0; i < headers.length; i++) {
    const offset = 1 + i * DUCKDB_STATS_VALUES_PER_COLUMN;
    const column = await buildDuckdbColumn(
      handle,
      quotedTable,
      quotedColumns[i],
      typeIds[i],
      total,
      row.slice(offset, offset + DUCKDB_STATS_VALUES_PER_COLUMN)
    );
    if (nativeTypes[i] !== '') {
      column.nativeType = nativeTypes[i];
    }
    columns.push(column);
  }
  return { columns };
}

/**
 * Whole-table column statistics via SQL push-down (regardless of
 * `tablas.maxRows`): one aggregate scan plus one small bucket query per
 * numeric column. Computed on request -- the webview asks right after it
 * renders each table. DuckDB is native and async so it doesn't block the
 * extension host the way sql.js would, but a pathological table could still
 * run long, hence a wall-clock budget enforced with `connection.interrupt()`
 * (safe because `runExclusive` guarantees nothing else is running); hitting it
 * yields a `skippedStats` result. `undefined` = no stats (no columns, or a
 * failure, reported through `statsHooks`); it never throws. Every outcome,
 * timeouts and failures included, is remembered per handle so re-selecting
 * the table doesn't repeat an expensive attempt.
 */
export function duckdbTableStats(handle: DuckdbHandle, tableName: string): Promise<TableStats | undefined> {
  return statsFor(handle, () => ({ key: tableName, quoted: quotedTableName(handle, tableName) }));
}

/**
 * `duckdbTableStats` for the query result kept under `resultSeq` (see
 * `duckdbRunQuery`); `undefined` if that result is gone. Cached under the result
 * table's own unique name, so a later run never inherits it.
 */
export function duckdbResultStats(handle: DuckdbHandle, resultSeq: number): Promise<TableStats | undefined> {
  return statsFor(handle, () => {
    const result = resultTables.get(handle);
    return result && result.seq === resultSeq ? { key: result.sqlName, quoted: result.quoted } : undefined;
  });
}

/**
 * Interrupts the handle's running statement once `ms` have passed; `timedOut()` tells a failure
 * caused by that apart from any other. Only call inside the handle's own `runExclusive` callback
 * (`interrupt()` is connection-wide), and always `clear()` it in a `finally`.
 */
function startTimeLimit(handle: DuckdbHandle, ms: number): { timedOut: () => boolean; clear: () => void } {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    handle.connection.interrupt();
  }, ms);
  return { timedOut: () => timedOut, clear: () => clearTimeout(timer) };
}

/** Drops a table the handle created (a query result), ignoring any failure. */
function dropTable(handle: DuckdbHandle, quoted: string): Promise<unknown> {
  return handle.connection.run(`DROP TABLE IF EXISTS ${quoted}`).catch(() => undefined);
}

/** `resolve` runs inside the queue, so a result dropped while this waited is seen as gone. */
function statsFor(
  handle: DuckdbHandle,
  resolve: () => { key: string; quoted: string } | undefined
): Promise<TableStats | undefined> {
  return runExclusive(handle, async () => {
    const target = resolve();
    if (!target) {
      return undefined;
    }
    const cached = statsCache.lookup(handle, target.key);
    if (cached.hit) {
      return cached.stats;
    }
    const limit = startTimeLimit(handle, statsLimits.duckdbTimeoutMs);
    let stats: TableStats | undefined;
    try {
      stats = await computeDuckdbStats(handle, target.quoted);
    } catch (err) {
      if (limit.timedOut()) {
        stats = skippedStats(STATS_TIMED_OUT_REASON);
      } else {
        reportStatsFailure(err);
      }
    } finally {
      limit.clear();
    }
    statsCache.store(handle, target.key, stats);
    return stats;
  });
}

// ── Column filtering ────────────────────────────────────────────────────

const COMPARE_SQL: Record<CompareOp, string> = { gt: '>', gte: '>=', lt: '<', lte: '<=' };

/**
 * SQL for a cell's text: exactly what the table shows, since the table reads every value
 * through the same CAST (`readTextRows`), with NULL as ''. Unlike JS, SQL `trim()` strips only
 * spaces, so tab/newline/NBSP padding is not treated as blank.
 */
function filterTextExpr(column: string): string {
  return `COALESCE(CAST(${column} AS VARCHAR), '')`;
}

/**
 * One filter as a SQL boolean. Every user-supplied value is appended to
 * `params`/`types` (positionally, in the order its `?` appears) -- none is
 * spliced into the SQL text. Mirrors `compileCellPredicate` in filter.ts.
 */
function filterPredicateSql(
  spec: ColumnFilterSpec,
  typeId: DuckDBTypeId,
  params: Array<string | number>,
  types: DuckDBType[]
): string {
  const column = `c${spec.column}`;
  const text = filterTextExpr(column);
  const { op, value } = spec.filter;
  switch (op) {
    case 'contains':
    case 'notContains':
      params.push(value.toLowerCase());
      types.push(VARCHAR);
      return `${op === 'notContains' ? 'NOT ' : ''}contains(lower(${text}), ?)`;
    case 'equals':
    case 'notEquals':
      params.push(value);
      types.push(VARCHAR);
      return `${text} ${op === 'equals' ? '=' : '<>'} ?`;
    case 'empty':
      return `trim(${text}) = ''`;
    case 'notEmpty':
      return `trim(${text}) <> ''`;
    default: {
      const symbol = COMPARE_SQL[op];
      const operand = parseNumber(value);
      if (operand === undefined) {
        if (isIsoDateOperand(value)) {
          // Day compare: only cells starting with an ISO day take part, compared
          // by their first ISO_DAY_LENGTH characters (DATE prints '2024-01-01',
          // TIMESTAMP '2024-01-01 10:30:00'). NULL is '' here, which fails the
          // prefix test. Mirrors the date branch of `compileCellPredicate`.
          params.push(ISO_DATE_PREFIX_PATTERN, value);
          types.push(VARCHAR, VARCHAR);
          return `(regexp_matches(${text}, ?) AND left(${text}, ${ISO_DAY_LENGTH}) ${symbol} ?)`;
        }
        // Plain string compare for any other non-number operand; empty cells never match.
        params.push(value);
        types.push(VARCHAR);
        return `(trim(${text}) <> '' AND ${text} ${symbol} ?)`;
      }
      const kind = duckdbKind(typeId);
      if (kind === 'integer' || kind === 'float') {
        const x = `CAST(${column} AS DOUBLE)`;
        params.push(operand);
        types.push(DOUBLE);
        return `(isfinite(${x}) AND ${x} ${symbol} ?)`;
      }
      // Any other column: only cells whose text is a number take part.
      const trimmed = `trim(${text})`;
      const cast = `TRY_CAST(${trimmed} AS DOUBLE)`;
      params.push(NUMBER_PATTERN, operand);
      types.push(VARCHAR, DOUBLE);
      return `(regexp_full_match(${trimmed}, ?) AND isfinite(${cast}) AND ${cast} ${symbol} ?)`;
    }
  }
}

/**
 * Filters (and with `sort`, sorts) one table/view across all of its rows (regardless of
 * `tablas.maxRows`) with a native SQL `WHERE` and `ORDER BY`: up to `maxRows` matching rows
 * plus the exact match count (two queries, one `COUNT(*)` and one `LIMIT`).
 * Runs under `runExclusive` with the same wall-clock budget mechanism as
 * stats (`filterLimits.duckdbTimeoutMs`, enforced with `interrupt()`); hitting
 * it yields a `failedReason`. Never throws.
 *
 * Columns are renamed to `c0..cN` (`FROM "t" AS s(c0, ...)`) so the SQL never
 * depends on user-visible names. See `filterTextExpr` for where the text DuckDB
 * filters on can differ from the table's cell text, and `sortOrderSql` for the order.
 */
export function duckdbTableFilter(
  handle: DuckdbHandle,
  tableName: string,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  sort?: SortRequest
): Promise<FilterOutcome> {
  return filterFor(handle, () => quotedTableName(handle, tableName), specs, maxRows, sort);
}

/**
 * `duckdbTableFilter` for the query result kept under `resultSeq`: the same SQL
 * over the result's table, so a filter (or sort) means the same thing as on a real table.
 * A result that is gone yields a `failedReason`.
 */
export function duckdbResultFilter(
  handle: DuckdbHandle,
  resultSeq: number,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  sort?: SortRequest
): Promise<FilterOutcome> {
  return filterFor(
    handle,
    () => {
      const result = resultTables.get(handle);
      return result && result.seq === resultSeq ? result.quoted : undefined;
    },
    specs,
    maxRows,
    sort
  );
}

/**
 * The `ORDER BY` of a sort (see sort.ts), over the columns of `s` (`c0..cN`) and `rowOrder`, each
 * row's position in the table's own order: blank cells last, then the column's typed order, ties
 * in that row order (DuckDB's sort is not stable). A VARCHAR can be `''`, which `NULLIF` makes the
 * same blank as NULL, so the two tie. Every column is qualified with `s.`: a bare `c1` would bind
 * to the `::VARCHAR` text of the select list and sort `10` before `9`.
 */
function sortOrderSql(sort: SortRequest, typeId: DuckDBTypeId, rowOrder: string): string {
  const column = `s.c${sort.column}`;
  const key = typeId === DuckDBTypeId.VARCHAR ? `NULLIF(${column}, '')` : column;
  return `${key} ${sort.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, ${rowOrder}`;
}

/**
 * Whether `quotedTable` is a table whose `rowid` gives each row's position in the order
 * `SELECT *` reads it (a table, or a query result's temp table): the cheap tie-break for a sort.
 * A view has none, and a column named `rowid` takes the name.
 */
async function hasRowid(handle: DuckdbHandle, quotedTable: string, headers: readonly string[]): Promise<boolean> {
  if (headers.some((name) => name.toLowerCase() === 'rowid')) {
    return false;
  }
  try {
    await handle.connection.runAndReadAll(`SELECT rowid FROM ${quotedTable} LIMIT 0`);
    return true;
  } catch {
    return false; // a view: "Referenced column rowid not found"
  }
}

/** `resolve` runs inside the queue, so a result dropped while this waited is seen as gone. */
function filterFor(
  handle: DuckdbHandle,
  resolve: () => string | undefined,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  sort?: SortRequest
): Promise<FilterOutcome> {
  return runExclusive(handle, async (): Promise<FilterOutcome> => {
    const quotedTable = resolve();
    if (quotedTable === undefined) {
      return { failedReason: RESULT_GONE_REASON };
    }
    const limit = startTimeLimit(handle, filterLimits.duckdbTimeoutMs);
    try {
      const schemaReader = await handle.connection.runAndReadAll(`SELECT * FROM ${quotedTable} LIMIT 0`);
      const headers = schemaReader.columnNames();
      if (headers.length === 0 || hasUnknownColumn(specs, headers.length, sort)) {
        return { failedReason: FILTER_UNKNOWN_COLUMN_REASON };
      }
      const typeIds = headers.map((_, i) => schemaReader.columnTypeId(i));

      const params: Array<string | number> = [];
      const types: DuckDBType[] = [];
      const where = specs.map((spec) => filterPredicateSql(spec, typeIds[spec.column], params, types)).join(' AND ');
      const aliases = headers.map((_, i) => `c${i}`).join(', ');
      const from = `${quotedTable} AS s(${aliases})${where ? ` WHERE ${where}` : ''}`;

      const countReader = await handle.connection.runAndReadAll(
        `SELECT COUNT(*) FROM ${from}`,
        params,
        types
      );
      const matchCount = Number(countReader.getRowsJson()[0]?.[0] ?? 0);
      if (matchCount === 0) {
        return { rows: [], matchCount };
      }
      if (!sort) {
        return { rows: await readTextRows(handle, from, clampMaxRows(maxRows), params, types), matchCount };
      }
      // Ties go in the table's own row order. The cheapest way to know it: a Parquet file's row
      // position, then a table's rowid, else (a view) numbering the rows.
      const typeId = typeIds[sort.column];
      const positioned = handle.positionedSources?.get(quotedTable);
      if (positioned !== undefined) {
        const source = `${positioned} AS s(${aliases}, ${SORT_ROW_NUMBER})${where ? ` WHERE ${where}` : ''}`;
        const rows = await readTextRows(handle, source, clampMaxRows(maxRows), params, types, {
          exclude: SORT_ROW_NUMBER,
          orderBy: sortOrderSql(sort, typeId, `s.${SORT_ROW_NUMBER}`),
        });
        return { rows, matchCount };
      }
      if (await hasRowid(handle, quotedTable, headers)) {
        const rows = await readTextRows(handle, from, clampMaxRows(maxRows), params, types, {
          orderBy: sortOrderSql(sort, typeId, 's.rowid'),
        });
        return { rows, matchCount };
      }
      // The number is taken after the WHERE (so a filter is still pushed down into the scan),
      // over the matches in the table's own order, which orders ties the same as their positions
      // in the table would. It costs: DuckDB numbers rows on one thread (measured ~2-4 s for 10M
      // Parquet rows, against ~0.5 s for the same sort by file position).
      const numbered = `(SELECT *, row_number() OVER () AS ${SORT_ROW_NUMBER} FROM ${from}) AS s`;
      const rows = await readTextRows(handle, numbered, clampMaxRows(maxRows), params, types, {
        exclude: SORT_ROW_NUMBER,
        orderBy: sortOrderSql(sort, typeId, `s.${SORT_ROW_NUMBER}`),
      });
      return { rows, matchCount };
    } catch (err) {
      if (limit.timedOut()) {
        return { failedReason: FILTER_TIMED_OUT_REASON };
      }
      reportFilterFailure(err);
      return { failedReason: FILTER_FAILED_REASON };
    } finally {
      limit.clear();
    }
  });
}

/** How a query's display rows are read back from its result table (mutable so a test can make it fail). */
export const queryHooks = {
  readResultRows: (handle: DuckdbHandle, quotedTable: string, maxRows: number): Promise<Cell[][]> =>
    readTextRows(handle, quotedTable, maxRows),
};

/** Limits for the read-only SQL box (mutable so tests can drive the timeout and length paths). */
export const queryLimits = {
  /** Wall-clock budget per query, enforced with `connection.interrupt()`. */
  duckdbTimeoutMs: 30_000,
  /** Longest query text accepted; the webview's textarea carries the same `maxlength`. */
  maxSqlLength: 100_000,
  /**
   * Most rows a result keeps as a table (the first ones; at least `tablas.maxRows`). Statistics and
   * filters cover that table, so beyond it they cover "the first N rows". A constant, not a setting:
   * workspace settings can come from an untrusted repo (see `MAX_ROWS_CEILING`).
   */
  maxResultRows: 100_000,
  /**
   * Rough size a result may take while it is buffered (it is held twice for a moment, as chunks and
   * as the temp table), estimated from the text of sampled rows. Wide rows (long text, BLOBs) hit it
   * long before `maxResultRows`; the result is then capped like any other (never below `tablas.maxRows`
   * rows, which the grid shows anyway). One chunk (2048 rows) is always read whole: DuckDB's API
   * has no smaller step.
   */
  maxResultBytes: 128 * 1024 * 1024,
};

/** The average size, as JSON text, of up to 8 evenly spaced rows of `chunk`: a cheap stand-in for its memory. */
function averageRowBytes(chunk: DuckDBDataChunk): number {
  const rows = chunk.rowCount;
  if (rows === 0) {
    return 0;
  }
  const samples = Math.min(8, rows);
  let bytes = 0;
  for (let i = 0; i < samples; i++) {
    bytes += JSON.stringify(chunk.convertRowValues(Math.floor((i * rows) / samples), JsonDuckDBValueConverter)).length;
  }
  return bytes / samples;
}

/** Cuts `chunks` (together `total` rows) down to their first `limit` rows, dropping chunks that end up empty. */
function trimChunksTo(chunks: DuckDBDataChunk[], total: number, limit: number): DuckDBDataChunk[] {
  let excess = total - limit;
  while (excess > 0 && chunks.length > 0) {
    const last = chunks[chunks.length - 1];
    if (last.rowCount <= excess) {
      excess -= last.rowCount;
      chunks.pop();
    } else {
      last.rowCount = last.rowCount - excess;
      excess = 0;
    }
  }
  return chunks;
}

/** The result table's columns are renamed `c0..cN`, so duplicate or odd result names cannot break the DDL. */
function resultColumnDefinitions(types: readonly DuckDBType[]): string {
  return types.map((type, i) => `c${i} ${type.toString()}`).join(', ');
}

/**
 * Keeps the rows of a finished stream as a new TEMP table, not yet the handle's
 * current result (`registerResult` does that once its rows were read back, so a
 * failure on the way leaves the old result usable). `chunks` hold at most `limit`
 * rows once trimmed. Returns the table, or `undefined` when no table could be made
 * (a type whose `toString()` is not valid DDL): the caller then shows the rows
 * without statistics or filters.
 */
async function materializeResult(
  handle: DuckdbHandle,
  seq: number,
  types: readonly DuckDBType[],
  chunks: readonly DuckDBDataChunk[]
): Promise<ResultTable | undefined> {
  const sqlName = `__tablas_result_${crypto.randomBytes(4).toString('hex')}_${seq}`;
  const quoted = `temp.main.${quoteIdentifier(sqlName)}`;
  try {
    await handle.connection.run(`CREATE TEMP TABLE ${quoteIdentifier(sqlName)} (${resultColumnDefinitions(types)})`);
  } catch {
    return undefined;
  }
  try {
    const appender = await handle.connection.createAppender(sqlName, 'main', 'temp');
    try {
      for (const chunk of chunks) {
        appender.appendDataChunk(chunk);
      }
    } finally {
      appender.closeSync();
    }
  } catch {
    await dropTable(handle, quoted);
    return undefined;
  }
  return { seq, sqlName, quoted };
}

/** Makes `table` the handle's current result and drops the one it replaces. Never throws. */
async function registerResult(handle: DuckdbHandle, table: ResultTable): Promise<void> {
  const previous = resultTables.get(handle);
  resultTables.set(handle, table);
  if (previous) {
    await dropTable(handle, previous.quoted);
  }
}

/**
 * Forgets the result kept under `seq` (the webview stopped showing it) and drops
 * its table. A newer result is left alone. Never throws.
 */
export function duckdbDropResult(handle: DuckdbHandle, seq: number): Promise<void> {
  return dropResult(handle, seq);
}

/**
 * Drops whichever result the handle holds *by the time this reaches the front of the queue*:
 * a run still in flight when the user picked a table has registered its result by then.
 */
export function duckdbDropCurrentResult(handle: DuckdbHandle): Promise<void> {
  return dropResult(handle);
}

/** Drops the handle's result table, only if it is `seq`'s when one is given; queued. Never throws. */
function dropResult(handle: DuckdbHandle, seq?: number): Promise<void> {
  return runExclusive(handle, async () => {
    const current = resultTables.get(handle);
    if (!current || (seq !== undefined && current.seq !== seq)) {
      return;
    }
    resultTables.delete(handle);
    await dropTable(handle, current.quoted);
  });
}

/** The seq of the result the handle keeps as a table, if any (for the provider and tests). */
export function currentResultSeq(handle: DuckdbHandle): number | undefined {
  return resultTables.get(handle)?.seq;
}

// What the SQL box will run: reads. `SELECT` covers WITH, FROM-first, SHOW,
// DESCRIBE, SUMMARIZE and the read-style pragmas (`PRAGMA table_info(..)`,
// `PRAGMA database_size`); MULTI is what PIVOT expands to; EXPLAIN is allowed
// only without ANALYZE (below). Everything else is refused *before* it runs,
// because the database being read-only does not make a statement harmless:
// `COPY .. TO` writes a file, `INSTALL`/`LOAD` fetch and load extension code,
// `ATTACH` opens other files, `PRAGMA profiling_output = ..` redirects a file
// every later query writes to, `CALL` runs functions with side effects (a plain
// `SELECT * FROM fn()` covers the read-only ones), and the box re-runs its query
// after every refresh. This is a guard against slips on the user's own machine,
// not a sandbox.
const READ_STATEMENT_TYPES: ReadonlySet<StatementType> = new Set([
  StatementType.SELECT,
  StatementType.EXPLAIN,
  StatementType.MULTI,
]);

// `EXPLAIN ANALYZE <statement>` *executes* the statement (it is typed EXPLAIN, so
// the allow-list cannot tell it apart): `EXPLAIN ANALYZE COPY .. TO 'f'` writes
// the file. Matched anywhere in the text, so `EXPLAIN (ANALYZE) ..` and
// `EXPLAIN /* */ ANALYSE ..` are caught too; a stray hit only costs the user a
// clear message and a plain EXPLAIN.
const EXPLAIN_ANALYZE_PATTERN = /\banaly[sz]e\b/i;
const EXPLAIN_ANALYZE_REFUSAL = 'EXPLAIN ANALYZE runs the statement it explains, so it is not available here. Use EXPLAIN instead.';

// Writers recognisable by their first word, refused before anything is prepared:
// binding can already act (`EXPORT DATABASE '<dir>'` creates `<dir>` while binding).
// Every other text (`WITH .. INSERT`, `PRAGMA ..`) is typed by `prepare`, which stays
// the authority.
const REFUSED_LEADING_WORDS: ReadonlyMap<string, StatementType> = new Map([
  ['COPY', StatementType.COPY],
  ['EXPORT', StatementType.EXPORT],
  ['INSTALL', StatementType.LOAD],
  ['LOAD', StatementType.LOAD],
  ['ATTACH', StatementType.ATTACH],
  ['DETACH', StatementType.DETACH],
  ['CREATE', StatementType.CREATE],
  ['INSERT', StatementType.INSERT],
  ['UPDATE', StatementType.UPDATE],
  ['DELETE', StatementType.DELETE],
  ['DROP', StatementType.DROP],
  ['ALTER', StatementType.ALTER],
  ['CALL', StatementType.CALL],
  ['SET', StatementType.SET],
  ['VACUUM', StatementType.VACUUM],
]);

function refusal(statementType: StatementType): string {
  const label = statementType === StatementType.LOAD ? 'INSTALL or LOAD' : (StatementType[statementType] ?? 'different');
  const article = /^[AEIOU]/.test(label) ? 'an' : 'a';
  return (
    'Only read queries can be run here (SELECT/WITH, FROM, SHOW, DESCRIBE, SUMMARIZE, PIVOT, EXPLAIN). ' +
    `This is ${article} ${label} statement.`
  );
}

/** `select * from <table> limit 5`, with the table qualified as the file needs it. */
export function suggestQuery(handle: DuckdbHandle, tableName: string): string {
  const ref = tableRefs.get(handle)?.get(tableName);
  const name =
    ref?.schema !== undefined
      ? `${quoteIdentifierIfNeeded(ref.schema)}.${quoteIdentifierIfNeeded(ref.table ?? tableName)}`
      : quoteIdentifierIfNeeded(ref?.table ?? tableName);
  return `select * from ${name} limit 5`;
}

/**
 * Runs one SQL text from the query box and reads at most `maxRows` rows (it asks
 * DuckDB for one more, to know whether the result was cut). Several statements
 * run in order and the last one's result is returned, like the DuckDB CLI; the
 * earlier ones are streamed to the end and their rows dropped, so none of them is
 * ever held whole.
 *
 * Only read statements run (see `READ_STATEMENT_TYPES`): every statement is
 * prepared first, which binds but does not execute it, and anything else is
 * answered with an error before the first one runs. The result is streamed, so
 * `SELECT * FROM huge_table` never materializes the table; the stream is closed
 * after reading, which also frees the connection for the next request. Runs
 * under `runExclusive` with a wall-clock budget (`queryLimits.duckdbTimeoutMs`)
 * enforced with `interrupt()`. Never throws: problems come back as `{ error }`
 * with DuckDB's own message. `shouldRun` is asked once the request reaches the
 * front of the queue; `false` means a newer request overtook it, and nothing
 * runs (`undefined` is returned).
 *
 * `signal` cancels the run: before its turn it never starts; while it holds the
 * connection, `interrupt()` stops DuckDB (only then, so the interrupt cannot hit
 * another request's query). DuckDB drops an interrupt that arrives between two
 * statements when the next one starts, so the steps also check the signal
 * themselves. Once the rows are read, saving them as the result table is not
 * interrupted (it would leave neither the old result nor the new one). A
 * cancelled run answers `{ error: QUERY_CANCELLED_MESSAGE, cancelled: true }`.
 */
export function duckdbRunQuery(
  handle: DuckdbHandle,
  sql: string,
  maxRowsInput: number,
  options: { shouldRun?: () => boolean; resultSeq?: number; signal?: AbortSignal } = {}
): Promise<QueryOutcome | undefined> {
  if (sql.length > queryLimits.maxSqlLength) {
    return Promise.resolve({
      error: `The query is too long (${sql.length.toLocaleString()} characters; the limit is ${queryLimits.maxSqlLength.toLocaleString()}).`,
    });
  }
  const words = leadingWords(sql);
  // Comments and semicolons alone are no query either (DuckDB answers them with
  // "Error in native callback").
  if (words.length === 0) {
    return Promise.resolve({ error: 'Type a query to run.' });
  }
  for (const word of words) {
    const refused = REFUSED_LEADING_WORDS.get(word);
    if (refused !== undefined) {
      return Promise.resolve({ error: refusal(refused) });
    }
  }
  const { signal } = options;
  const cancelled: QueryOutcome = { error: QUERY_CANCELLED_MESSAGE, cancelled: true };
  return runExclusive(handle, async (): Promise<QueryOutcome | undefined> => {
    if (options.shouldRun && !options.shouldRun()) {
      return undefined;
    }
    if (signal?.aborted) {
      return cancelled;
    }
    const started = Date.now();
    const limit = startTimeLimit(handle, queryLimits.duckdbTimeoutMs);
    const onAbort = (): void => handle.connection.interrupt();
    signal?.addEventListener('abort', onAbort);
    let stream: DuckDBResult | undefined;
    // Bound once: these are what runs below, so the text is never parsed or bound again.
    const prepared: DuckDBPreparedStatement[] = [];
    try {
      const statements = await handle.connection.extractStatements(sql);
      for (let i = 0; i < statements.count; i++) {
        if (signal?.aborted) {
          return cancelled;
        }
        const statement = await statements.prepare(i);
        prepared.push(statement);
        const { statementType } = statement;
        if (!READ_STATEMENT_TYPES.has(statementType)) {
          return { error: refusal(statementType) };
        }
        if (statementType === StatementType.EXPLAIN && EXPLAIN_ANALYZE_PATTERN.test(sql)) {
          return { error: EXPLAIN_ANALYZE_REFUSAL };
        }
      }
      const maxRows = clampMaxRows(maxRowsInput) ?? 1;
      // What the result table may hold; the grid itself shows at most `maxRows` of it. The cap
      // shrinks as the rows turn out to be wide (`maxResultBytes`), but never below `maxRows`.
      const rowCap = Math.max(queryLimits.maxResultRows, maxRows);
      let cap = rowCap;
      let rowBytes = 0;
      if (signal?.aborted) {
        return cancelled;
      }
      // All but the last are streamed to the end and their rows dropped (one chunk at a time, never
      // the whole result: `run()` would buffer it), so an error late in the scan still fails the
      // query. Each result is closed before the next statement uses the connection.
      for (let i = 0; i < prepared.length - 1; i++) {
        let earlier: DuckDBResult | undefined;
        try {
          earlier = await prepared[i].stream();
          while (!signal?.aborted) {
            const chunk = await earlier.fetchChunk();
            if (!chunk || chunk.rowCount === 0) {
              break;
            }
          }
        } finally {
          try {
            earlier?.closeSync();
          } finally {
            prepared[i].destroySync();
          }
        }
        if (signal?.aborted) {
          return cancelled;
        }
      }
      stream = await prepared[prepared.length - 1].stream();
      const headers = stream.columnNames();
      const types = stream.columnTypes();
      // Streamed, so `SELECT * FROM huge_table` never materializes more than `cap` + one chunk.
      let chunks: DuckDBDataChunk[] = [];
      let total = 0;
      if (headers.length > 0) {
        while (total <= cap) {
          if (signal?.aborted) {
            return cancelled;
          }
          const chunk = await stream.fetchChunk();
          if (!chunk || chunk.rowCount === 0) {
            break;
          }
          chunks.push(chunk);
          total += chunk.rowCount;
          rowBytes = Math.max(rowBytes, averageRowBytes(chunk));
          cap = Math.max(maxRows, Math.min(rowCap, Math.floor(queryLimits.maxResultBytes / Math.max(rowBytes, 1))));
        }
      }
      // The stream must be closed before anything else runs on the connection (see the finally).
      stream.closeSync();
      stream = undefined;
      // The last point a cancel stops the run; past it the result is saved whole (see the doc).
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        return cancelled;
      }
      const capped = total > cap;
      if (capped) {
        chunks = trimChunksTo(chunks, total, cap);
        total = cap;
      }
      // Kept as a table so the table-keyed protocol (statistics, filters) can serve it, and read
      // back from it as DuckDB's own text, like a table of the file.
      let table = headers.length > 0 ? await materializeResult(handle, options.resultSeq ?? 0, types, chunks) : undefined;
      let rows: Cell[][] | undefined;
      if (table !== undefined) {
        try {
          rows = await queryHooks.readResultRows(handle, table.quoted, maxRows);
          await registerResult(handle, table);
        } catch {
          // The read-back failed (the time limit's interrupt can land here): the query itself
          // finished, so show its rows from the chunks below, as a result without a table, and
          // keep the previous result as it was.
          await dropTable(handle, table.quoted);
          table = undefined;
          rows = undefined;
        }
      }
      if (rows === undefined) {
        rows = [];
        for (const chunk of chunks) {
          if (rows.length >= maxRows) {
            break;
          }
          for (const row of chunk.convertRows(JsonDuckDBValueConverter)) {
            if (rows.length >= maxRows) {
              break;
            }
            rows.push(row.map(stringifyDuckdbCell));
          }
        }
      }
      return {
        data: {
          headers,
          rows,
          rowCount: rows.length,
          columnCount: headers.length,
          columnKinds: types.map((type) => duckdbKind(type.typeId)),
          ...(table !== undefined && total > rows.length && { totalRowCount: total }),
        },
        truncated: total > rows.length || capped,
        elapsedMs: Date.now() - started,
        ...(table !== undefined && { result: table.seq, materializedRows: total, ...(capped && { capped: true }) }),
      };
    } catch (err) {
      if (signal?.aborted) {
        return cancelled;
      }
      if (limit.timedOut()) {
        return { error: `The query was stopped after ${queryLimits.duckdbTimeoutMs / 1000} s (the limit for queries run from Tablas).` };
      }
      const raw = errorMessage(err);
      return { error: raw.replace(/^Failed to extract statements: /, '') };
    } finally {
      limit.clear();
      signal?.removeEventListener('abort', onAbort);
      try {
        stream?.closeSync();
      } catch {
        // best effort: the connection is only blocked if the result stays open
      }
      for (const statement of prepared) {
        try {
          statement.destroySync();
        } catch {
          // best effort: GC frees it anyway
        }
      }
    }
  });
}

/** Reads one table/view's contents, honoring `maxRowsInput` the same way CSV/Parquet/SQLite/XLSX do. */
export function readDuckdbTable(
  handle: DuckdbHandle,
  tableName: string,
  maxRowsInput?: number
): Promise<ParsedTable> {
  return runExclusive(handle, async () => {
    const maxRows = clampMaxRows(maxRowsInput);
    const quoted = quotedTableName(handle, tableName);

    const countReader = await handle.connection.runAndReadAll(`SELECT COUNT(*) FROM ${quoted}`);
    const totalRowCount = Number(countReader.getRowsJson()[0]?.[0] ?? 0);

    const schemaReader = await handle.connection.runAndReadAll(`SELECT * FROM ${quoted} LIMIT 0`);
    const headers = schemaReader.columnNames();
    const columnKinds = headers.map((_, i) => duckdbKind(schemaReader.columnTypeId(i)));
    const rows = await readTextRows(handle, quoted, maxRows);

    return {
      headers,
      rows,
      rowCount: rows.length,
      columnCount: headers.length,
      totalRowCount,
      columnKinds,
    };
  });
}

/**
 * Selects a table (falling back to the first one, alphabetically, if
 * `desiredTable` is unset or doesn't exist) and reads it, wrapping the
 * result in the `MultiTableData` shape shared by every multi-table source --
 * mirrors sqliteParser.ts's/xlsxParser.ts's readSelectedTable/readSelectedSheet.
 */
export async function readSelectedTable(
  handle: DuckdbHandle,
  tables: TableRef[],
  desiredTable: string | undefined,
  maxRowsInput?: number
): Promise<MultiTableData> {
  if (tables.length === 0) {
    return emptyMultiTableData();
  }
  const target = pickTable(tables, desiredTable);
  try {
    const data = await readDuckdbTable(handle, target, maxRowsInput);
    return { tables, selectedTable: target, data };
  } catch (err) {
    // A view can fail on its own (e.g. `read_parquet` over files that are not
    // there). Keep the table list so the user can pick another table.
    const tableError = errorMessage(err);
    return { tables, selectedTable: target, data: emptyParsedTable(), tableError };
  }
}

/**
 * One-shot convenience wrapper used by tests and any caller that doesn't
 * need to keep the database open across multiple table selections. The
 * editor provider keeps its own long-lived `DuckdbHandle` instead (see
 * duckdbEditorProvider.ts) so switching tables re-queries the already-open
 * database rather than re-opening it (and re-writing its temp file) on
 * every selection.
 */
export async function parseDuckdb(
  bytes: Uint8Array,
  maxRowsInput?: number,
  selectedTable?: string
): Promise<MultiTableParseOutcome> {
  if (bytes.byteLength === 0) {
    return {
      success: true,
      data: emptyMultiTableData(),
      errors: [],
    };
  }

  const opened = await openDuckdbDatabase(bytes);
  if ('error' in opened) {
    return { success: false, errors: [opened.error] };
  }

  try {
    const tables = await listDuckdbTables(opened);
    const data = await readSelectedTable(opened, tables, selectedTable, maxRowsInput);
    return { success: true, data, errors: [] };
  } catch (err) {
    const message = errorMessage(err);
    return { success: false, errors: [{ type: 'DuckdbError', code: 'ReadFailed', message }] };
  } finally {
    opened.close();
  }
}
