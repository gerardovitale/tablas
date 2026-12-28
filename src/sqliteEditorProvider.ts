import * as vscode from 'vscode';
import * as path from 'path';
import {
  listSqliteTables,
  openSqliteDatabase,
  readSelectedTable,
  sqliteTableFilter,
  sqliteTableStats,
  type SqliteHandle,
} from './sqliteParser';
import { readSqliteSnapshot, resolveSqliteWal, sqliteWalLimits } from './sqliteWal';
import { databaseStamp, fileStamp, readLogFile } from './fileStamp';
import { LiveRefresh, RefreshablePanels } from './liveRefresh';
import { retryWhileChanging } from './reloadScheduler';
import { readFileHeadAt, sniffFormat } from './formatSniff';
import { SqliteQueryEngine } from './sqliteQueryEngine';
import { suggestSqliteQuery } from './sqliteQuery';
import { sqliteErdPayload } from './sqliteErd';
import { erdDataMessage, isGetErdMessage, type ErdPayload, type GetErdMessage } from './erdMessage';
import {
  queryPayload,
  routeQueryMessage,
  QUERY_UNAVAILABLE_MESSAGE,
  RESULT_GONE_REASON,
  type CatalogPayload,
  type GetCatalogMessage,
  type QueryPayload,
  type RunQueryMessage,
} from './queryMessage';
import { watchSqlTheme } from './sqlThemeHost';
import { reportStatsFailure } from './columnStats';
import {
  filterPayload,
  planFilter,
  reportFilterFailure,
  FILTER_FAILED_REASON,
  FILTER_UNKNOWN_TABLE_REASON,
} from './filter';
import { filterDataMessage, isFilterMessage, type FilterMessage, type FilterPayload } from './filterMessage';
import { isGetStatsMessage, statsDataMessage, type StatsPayload } from './statsMessage';
import { emptyMultiTableData, errorMessage, trackShown, type MultiTableData, type MultiTableParseOutcome, type ParseError } from './tableData';
import { initWebview } from './webviewHtml';
import { getMaxRowsSetting } from './config';

/**
 * `<file>-wal`: its bytes, or nothing when there is none (the usual case: SQLite folds it into
 * the file on the last connection's clean close), or `skipped` with the reason when it exists
 * but is not read (over `sqliteWalLimits.maxBytes`, or unreadable), so the user is told.
 * See `applySqliteWal`.
 */
async function readSqliteWal(uri: vscode.Uri): Promise<{ wal?: Uint8Array; skipped?: string }> {
  const { wal, skipped } = await readLogFile(uri, '-wal', sqliteWalLimits.maxBytes);
  if (skipped === 'too-large') {
    return { skipped: `it is larger than ${Math.round(sqliteWalLimits.maxBytes / (1024 * 1024))} MB` };
  }
  return { wal, ...(skipped && { skipped: 'it could not be read' }) };
}

/** How often a read that caught a writer mid-checkpoint is tried again at once. */
const READ_ATTEMPTS = 3;

interface SqliteBytes {
  bytes: Uint8Array;
  /** What the log did, as a line for the user. */
  note?: string;
  /** False when the file and the log may be of two different moments. */
  consistent: boolean;
  /** `databaseStamp` from before a consistent read. */
  stamp?: string;
}

/**
 * The file's bytes with its `-wal` applied (`resolveSqliteWal`), read as one moment of the two
 * (`readSqliteSnapshot`). `prefetched` predates the log: it is used only when there is none.
 */
async function readSqliteBytes(uri: vscode.Uri, prefetched?: Uint8Array): Promise<SqliteBytes> {
  const stamp = await databaseStamp(uri, '-wal');
  // A rollback journal means the file may hold rows that are not committed.
  const writing = async (): Promise<boolean> => uri.scheme === 'file' && (await hasHotJournal(uri.fsPath));
  const writingBefore = await writing();
  let unused = prefetched;
  const { db, log, consistent } = await readSqliteSnapshot(
    {
      fileStamp: () => fileStamp(uri),
      readLog: async () => ({ ...(await readSqliteWal(uri)), name: `${path.posix.basename(uri.path)}-wal` }),
      readFile: async ({ wal }) => {
        // Once only: a second attempt reads what is on disk now.
        const bytes = wal === undefined ? unused : undefined;
        unused = undefined;
        return bytes ?? vscode.workspace.fs.readFile(uri);
      },
      logStamp: () => fileStamp(uri.with({ path: `${uri.path}-wal` })),
    },
    READ_ATTEMPTS
  );
  const whole = consistent && !writingBefore && !(await writing());
  return {
    ...resolveSqliteWal(db, log),
    consistent: whole,
    // A log that exists but was not read is tried again by the next refresh.
    ...(whole && db !== prefetched && log.skipped === undefined && stamp !== undefined && { stamp }),
  };
}

/** A rollback journal with a valid header: a write is under way (or one crashed). */
const JOURNAL_MAGIC = 'd9d505f920a163d7';

async function hasHotJournal(fsPath: string): Promise<boolean> {
  try {
    return Buffer.from(await readFileHeadAt(`${fsPath}-journal`, 8)).toString('hex') === JOURNAL_MAGIC;
  } catch {
    return false;
  }
}

/**
 * When a changed SQLite file is re-read (mutable for tests). `autoMaxBytes` caps the file plus its
 * log: every re-read holds the extension host while sql.js opens it, so above this only the ↻ button does.
 */
export const sqliteReloadLimits = {
  debounceMs: 750,
  maxWaitMs: 5_000,
  minIntervalMs: 5_000,
  /** macOS reports nothing for a file a writer keeps open, so the stamp is looked at too. */
  pollMs: 2_000,
  autoMaxBytes: 256 * 1024 * 1024,
};

/** Whether the file and its log are too large to re-read without being asked. */
async function overAutoLimit(uri: vscode.Uri): Promise<boolean> {
  let total = 0;
  for (const suffix of ['', '-wal']) {
    try {
      total += (await vscode.workspace.fs.stat(uri.with({ path: `${uri.path}${suffix}` }))).size;
    } catch {
      // no log, or a file that is gone: the re-read reports that
    }
  }
  return total > sqliteReloadLimits.autoMaxBytes;
}

/** Failure code of a re-read that found another engine's file: reading it again will not help. */
const NOW_DUCKDB_CODE = 'NowDuckdb';

/** A read that may mix two moments of the file (see `readSqliteBytes`). */
const BEING_WRITTEN = 'The file was being written while it was read (or a write was interrupted, leaving a -journal).';

/** What the SQL box says about the copy it runs on (shown under the box). */
export const SQLITE_QUERY_NOTE =
  'Queries run on a copy of the file, read when the first one runs after it was opened or refreshed.';

export class SqliteDocument implements vscode.CustomDocument {
  /** `prefetched`: see `DuckdbDocument`; the first load uses it instead of reading the file again. */
  constructor(
    public readonly uri: vscode.Uri,
    private prefetched?: Uint8Array
  ) {}
  takePrefetched(): Uint8Array | undefined {
    const bytes = this.prefetched;
    this.prefetched = undefined;
    return bytes;
  }
  /**
   * Unlike CsvDocument/ParquetDocument's bare stubs, this holds the live
   * database handle for the document's lifetime: switching tables re-queries
   * the already-open database instead of re-reading and re-opening the
   * whole file on every dropdown change. Undefined until the ready-handshake
   * completes (or forever, if opening the file/database failed).
   */
  handle?: SqliteHandle;
  /** `seq` of the newest `filter` request received; an older one still queued is dropped. */
  filterSeq = 0;
  /** The SQL box's engine (a worker thread with its own copy of the database), created on first use. */
  query?: SqliteQueryEngine;
  /** `seq` of the newest `run-query` received; an older one still queued never runs. */
  querySeq = 0;
  /** True once the first load has been attempted; a re-read may then do the load that did not work. */
  initialLoadDone = false;
  /** The table last posted to the webview; a re-read keeps showing it. */
  selectedTable?: string;
  /** Its (total) row count, to report how a re-read moved it. */
  shownRowCount?: number;
  /** `databaseStamp` of what `handle` was opened from; unset = read again. */
  loadedStamp?: string;
  private disposed = false;
  get isDisposed(): boolean {
    return this.disposed;
  }
  /** The run in flight (or waiting its turn) and how to stop it (see `handleCancelQuery`). */
  queryRun?: { seq: number; controller: AbortController };
  dispose(): void {
    this.disposed = true;
    this.queryRun?.controller.abort();
    this.query?.dispose();
    this.handle?.close();
  }
}

export class SqliteEditorProvider
  implements vscode.CustomReadonlyEditorProvider<SqliteDocument>
{
  public static readonly viewType = 'tablas.sqliteViewer';

  private readonly _onDidPostSqliteData = new vscode.EventEmitter<MultiTableParseOutcome>();
  /**
   * Fires whenever `sqlite-data` has been posted to a webview, with the
   * parsed outcome -- on the initial load *and* on every subsequent table
   * switch (unlike CSV/Parquet's equivalent events, which only fire once).
   */
  public readonly onDidPostSqliteData: vscode.Event<MultiTableParseOutcome> =
    this._onDidPostSqliteData.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly refreshables = new RefreshablePanels()
  ) {}

  dispose(): void {
    this._onDidPostSqliteData.dispose();
  }

  openCustomDocument(uri: vscode.Uri): SqliteDocument {
    return new SqliteDocument(uri);
  }

  async resolveCustomEditor(
    document: SqliteDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    const webview = webviewPanel.webview;

    initWebview(webview, this.context.extensionPath, 'SQLite Viewer');

    // Unlike CSV/Parquet's one-shot 'ready' listener (which disposes
    // itself), this stays registered for the document's lifetime: it also
    // handles every subsequent 'select-table' request against the same
    // already-open database.
    let hasLoadedInitial = false;
    let panelDisposed = false;
    const post = (message: unknown): void => {
      if (panelDisposed) {
        return;
      }
      try {
        void webview.postMessage(message).then(undefined, () => undefined);
      } catch {
        // webview went away between the check and the call
      }
    };
    // Every table payload goes through here, so `onDidPostSqliteData` sees exactly what was posted.
    const postData = (outcome: MultiTableParseOutcome): void => {
      post({ type: 'sqlite-data', payload: outcome });
      this._onDidPostSqliteData.fire(outcome);
    };
    let initialLoading: Promise<unknown> | undefined;
    const live = new LiveRefresh({
      uri: document.uri,
      logSuffix: '-wal',
      alsoWatch: ['-journal'],
      timings: sqliteReloadLimits,
      // A `-wal` stays for as long as any connection is open, so only a rollback journal says "writing".
      isWriteInProgress: () => hasHotJournal(document.uri.fsPath),
      waitingState: 'writing',
      poll: {
        intervalMs: sqliteReloadLimits.pollMs,
        panel: webviewPanel,
        isLoaded: () => document.initialLoadDone,
        loadedStamp: () => document.loadedStamp,
      },
      autoRefreshBlocked: async () =>
        (await databaseStamp(document.uri, '-wal')) !== document.loadedStamp && (await overAutoLimit(document.uri)),
      ready: async () => {
        if (initialLoading) {
          await initialLoading.then(undefined, () => undefined);
        }
        return !panelDisposed && (document.handle !== undefined || document.initialLoadDone);
      },
      reload: (signal) => this.reloadWithRetry(document, signal),
      publish: postData,
      post,
    });
    const registration = this.refreshables.register(webviewPanel, document.uri, () => live.run());
    // The SQL box's colours come from the active theme: sent after the ready handshake, and again when it changes.
    const theme = watchSqlTheme(post);
    webviewPanel.onDidDispose(() => {
      panelDisposed = true;
      registration.dispose();
      live.dispose();
      theme.dispose();
    });
    webview.onDidReceiveMessage(async (message) => {
      if (message?.type === 'ready') {
        // A real webview only posts 'ready' once per panel lifetime, but
        // guard against a duplicate anyway: without this, re-entering
        // loadInitial would open a second Database and overwrite
        // document.handle without closing the first one, leaking it for
        // the process's lifetime. This check runs synchronously before any
        // `await`, so it's safe even if two 'ready' messages arrive back
        // to back before the first load finishes.
        if (hasLoadedInitial) {
          return;
        }
        hasLoadedInitial = true;
        void theme.send();
        const first = this.loadInitial(document);
        // Without the outcome: `ready` would keep its rows alive as long as the panel.
        initialLoading = first.then(() => undefined);
        postData(await first);
      } else if (message?.type === 'select-table' && typeof message.table === 'string') {
        const outcome = this.handleSelectTable(document, message.table);
        // undefined means the database isn't open yet (shouldn't happen
        // given the ready-gate above, but cheap to guard) -- no-op.
        if (outcome) {
          postData(outcome);
        }
      } else if (message?.type === 'refresh') {
        await live.run();
      } else if (isGetStatsMessage(message)) {
        const payload = await this.handleGetStats(document, message.table, message.result);
        if (payload) {
          post(statsDataMessage(payload, message.seq));
        }
      } else if (isFilterMessage(message)) {
        const payload = await this.handleFilter(document, message);
        if (payload) {
          post(filterDataMessage(payload));
        }
      } else if (isGetErdMessage(message)) {
        post(erdDataMessage(this.handleGetErd(document, message)));
      } else {
        await routeQueryMessage(
          message,
          {
            run: (run) => this.handleRunQuery(document, run),
            cancel: (seq) => this.handleCancelQuery(document, seq),
            close: (seq) => this.handleCloseResult(document, seq),
            catalog: (request) => this.handleGetCatalog(document, request),
          },
          post
        );
      }
    });
  }

  /**
   * Final touches on a payload before it goes to the webview: remembers what is on screen (so a
   * re-read can keep the table and report the row delta) and advertises what the host can do.
   * `reloadAt` marks the payload as a re-read.
   */
  private publish(document: SqliteDocument, data: MultiTableData, reloadAt?: string): MultiTableData {
    const reload = trackShown(document, data, reloadAt);
    const hasTables = data.tables.length > 0;
    return {
      ...data,
      capabilities: { refresh: true, ...(hasTables && { query: true, erd: true }) },
      ...(hasTables && {
        querySuggestion: suggestSqliteQuery(data.selectedTable),
        queryNote: SQLITE_QUERY_NOTE,
      }),
      ...reload,
    };
  }

  /** The document's SQL engine, started on first use from the bytes of the file (read again then). */
  private engineFor(document: SqliteDocument): SqliteQueryEngine {
    document.query ??= new SqliteQueryEngine({
      workerPath: path.join(this.context.extensionPath, 'dist', 'sqliteQueryWorker.js'),
      loadBytes: async () => {
        const { bytes, consistent } = await readSqliteBytes(document.uri);
        if (!consistent) {
          throw new Error(`${BEING_WRITTEN} Run the query again in a moment.`);
        }
        return bytes;
      },
    });
    return document.query;
  }

  /**
   * Makes `opened` the document's database and closes the one it replaces (an earlier load or
   * reload). The SQL engine's copy of the file is dropped with it.
   */
  private adopt(document: SqliteDocument, opened: SqliteHandle, stamp: string | undefined): void {
    const old = document.handle;
    document.handle = opened;
    document.loadedStamp = stamp;
    // Queued behind what runs now, so a re-read does not cancel a query.
    void document.query?.invalidate();
    old?.close();
  }

  /**
   * First load: reads the file, opens the database, stashes the handle, reads the first table.
   * Public so an integration test can call it without a real webview.
   */
  public async loadInitial(document: SqliteDocument): Promise<MultiTableParseOutcome> {
    const failed = (errors: ParseError[]): MultiTableParseOutcome => ({
      success: false,
      errors,
      // A file caught half-written can be read again without reopening the tab.
      capabilities: { refresh: true },
    });
    try {
      const { bytes, note, stamp } = await readSqliteBytes(document.uri, document.takePrefetched());
      if (bytes.byteLength === 0 && note === undefined) {
        return { success: true, data: this.publish(document, emptyMultiTableData()), errors: [] };
      }

      const opened = await openSqliteDatabase(bytes, note);
      if ('error' in opened) {
        return failed([opened.error]);
      }
      if (document.isDisposed) {
        // The tab was closed while the file was being read: nobody else would close this one.
        opened.close();
        return failed([{ type: 'IOError', code: 'Disposed', message: 'The editor was closed while the file was loading.' }]);
      }
      let read: MultiTableData;
      try {
        read = readSelectedTable(opened, listSqliteTables(opened), undefined, getMaxRowsSetting());
      } catch (err) {
        opened.close();
        throw err;
      }
      this.adopt(document, opened, stamp);
      const data = this.publish(document, read);
      return { success: true, data, errors: [] };
    } catch (err) {
      return failed([{ type: 'IOError', code: 'ReadFailed', message: errorMessage(err) }]);
    } finally {
      document.initialLoadDone = true;
    }
  }

  /**
   * Re-reads the file into a fresh database and, if that works, swaps it in and returns the same
   * table's new contents (`reload` set). A file that has not changed is not read (`unchanged`).
   * On any failure the old database and what the webview shows stay, and a `success: false` outcome
   * says why. `undefined` = nothing to do. Public so an integration test can call it.
   */
  public async handleReload(document: SqliteDocument): Promise<MultiTableParseOutcome | undefined> {
    if (!document.handle && !document.initialLoadDone) {
      return undefined;
    }
    const failed = (message: string, code = 'ReloadFailed'): MultiTableParseOutcome => ({
      success: false,
      errors: [{ type: 'SqliteError', code, message }],
    });
    const current = await databaseStamp(document.uri, '-wal');
    if (document.handle && current !== undefined && current === document.loadedStamp) {
      return { success: true, unchanged: true, data: emptyMultiTableData(), errors: [] };
    }
    try {
      const { bytes, note, consistent, stamp } = await readSqliteBytes(document.uri);
      if (!consistent) {
        return failed(BEING_WRITTEN);
      }
      if (bytes.byteLength === 0 && note === undefined) {
        return failed('The file is empty right now (it may still be being written).');
      }
      if (sniffFormat(bytes) === 'duckdb') {
        return failed('The file is now a DuckDB database. Reopen it.', NOW_DUCKDB_CODE);
      }
      const opened = await openSqliteDatabase(bytes, note);
      if ('error' in opened) {
        return { success: false, errors: [opened.error] };
      }
      if (document.isDisposed) {
        opened.close();
        return undefined;
      }
      // Synchronous from the read of `selectedTable` to the swap, so no table pick lands in between.
      let data: MultiTableData;
      try {
        const tables = listSqliteTables(opened);
        data = readSelectedTable(opened, tables, document.selectedTable, getMaxRowsSetting());
      } catch (err) {
        opened.close();
        throw err;
      }
      this.adopt(document, opened, stamp);
      return { success: true, data: this.publish(document, data, new Date().toISOString()), errors: [] };
    } catch (err) {
      return failed(errorMessage(err));
    }
  }

  /**
   * `handleReload`, tried again a moment later when it failed while the file was changing under it
   * (see `DuckdbEditorProvider.reloadWithRetry`). Public so an integration test can call it.
   */
  public reloadWithRetry(document: SqliteDocument, signal?: AbortSignal): Promise<MultiTableParseOutcome | undefined> {
    return retryWhileChanging(() => this.handleReload(document), {
      failed: (outcome) => !outcome.success,
      final: (outcome) => !outcome.success && outcome.errors.some((e) => e.code === NOW_DUCKDB_CODE),
      stamp: () => databaseStamp(document.uri, '-wal'),
      signal,
    });
  }

  /**
   * Re-queries the already-open database for a different table. Exposed as
   * a directly-callable, public method (rather than folded straight into
   * the message listener) specifically so a unit test can exercise the
   * table-switch logic without a real webview -- `vscode-test`/
   * `@vscode/test-electron` has no way to drive a real webview's table picker
   * from Node-side test code. See test/integration/sqliteEditorProvider.test.ts
   * (it can't live under test/unit/ -- this file imports 'vscode', which
   * only exists inside a real Extension Development Host).
   *
   * Returns `undefined` (a no-op for the caller) if the document's database
   * isn't open yet.
   */
  public handleSelectTable(
    document: SqliteDocument,
    table: string
  ): MultiTableParseOutcome | undefined {
    if (!document.handle) {
      return undefined;
    }
    // A table pick ends the query result: a run still going is stopped, and the result's table is dead weight.
    document.queryRun?.controller.abort();
    void document.query?.dropResult().catch(() => undefined);
    try {
      const tables = listSqliteTables(document.handle);
      const data = this.publish(document, readSelectedTable(document.handle, tables, table, getMaxRowsSetting()));
      return { success: true, data, errors: [] };
    } catch (err) {
      const message = errorMessage(err);
      return {
        success: false,
        errors: [{ type: 'SqliteError', code: 'ReadFailed', message }],
      };
    }
  }

  /**
   * Column statistics for one table, computed against the already-open
   * database when the webview first asks for them. Like `handleSelectTable`,
   * public so an integration test can call it without a real webview.
   * Returns `undefined` if the database isn't open yet; an unknown or
   * missing table (or a failure) yields a payload without `stats`.
   */
  public async handleGetStats(document: SqliteDocument, table?: string, result?: number): Promise<StatsPayload | undefined> {
    if (!document.handle) {
      return undefined;
    }
    if (result !== undefined) {
      // A query result the SQL box's engine kept as a table; `undefined` stats if it is gone.
      try {
        return { result, stats: await document.query?.resultStats(result) };
      } catch (err) {
        reportStatsFailure(err);
        return { result, stats: undefined };
      }
    }
    try {
      const known = table !== undefined && listSqliteTables(document.handle).some((t) => t.name === table);
      return { table, stats: known ? sqliteTableStats(document.handle, table) : undefined };
    } catch (err) {
      reportStatsFailure(err);
      return { table, stats: undefined };
    }
  }

  /**
   * Filters (and sorts) one table/view of the already-open database for the webview's
   * filter row and sort buttons: up to `tablas.maxRows` matching rows plus the exact match
   * count. Returns `undefined` (nothing to post) when the database isn't open,
   * the filters and the sort were cleared, or a newer request superseded this one. An
   * unknown table yields a failed filter. Public so an integration test can
   * call it without a real webview.
   *
   * sql.js is synchronous, so the filter holds the extension host for its
   * duration. Yielding once first lets a burst of keystrokes (queued
   * messages) update `filterSeq`, so only the newest request does the work.
   */
  public async handleFilter(document: SqliteDocument, message: FilterMessage): Promise<FilterPayload | undefined> {
    if (!document.handle) {
      return undefined;
    }
    document.filterSeq = message.seq;
    const plan = planFilter(message);
    if (plan.kind === 'cleared') {
      return undefined;
    }
    if (plan.kind === 'invalid') {
      return plan.payload;
    }
    if (message.result !== undefined) {
      // A query result: the same filter over the result's own table in the SQL engine. Wait in its
      // queue first (that is where a stale request is overtaken), then drop the request if a newer one came.
      try {
        const engine = document.query;
        if (!engine) {
          return filterPayload(message, { failedReason: RESULT_GONE_REASON });
        }
        await engine.settled();
        if (document.filterSeq !== message.seq) {
          return undefined;
        }
        return filterPayload(message, await engine.resultFilter(message.result, plan.specs, getMaxRowsSetting(), plan.sort));
      } catch (err) {
        reportFilterFailure(err);
        return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (document.filterSeq !== message.seq || !document.handle) {
      return undefined;
    }
    try {
      const table = message.table;
      if (table === undefined || !listSqliteTables(document.handle).some((t) => t.name === table)) {
        return filterPayload(message, { failedReason: FILTER_UNKNOWN_TABLE_REASON });
      }
      return filterPayload(
        message,
        sqliteTableFilter(document.handle, table, plan.specs, getMaxRowsSetting(), plan.sort)
      );
    } catch (err) {
      reportFilterFailure(err);
      return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
    }
  }

  /**
   * Runs the SQL the user typed in the query box (reads only, see `refuseSqliteQuery`) on the SQL
   * engine's copy of the database and answers with the rows or the error text. Every request gets
   * an answer, except one a newer request overtook while it waited: that returns `undefined`. A
   * newer run stops this one if it is still going. Public so an integration test can call it.
   */
  public async handleRunQuery(document: SqliteDocument, message: RunQueryMessage): Promise<QueryPayload | undefined> {
    if (!document.handle) {
      return queryPayload(message, { error: QUERY_UNAVAILABLE_MESSAGE });
    }
    document.querySeq = message.seq;
    document.queryRun?.controller.abort();
    const run = { seq: message.seq, controller: new AbortController() };
    document.queryRun = run;
    try {
      const outcome = await this.engineFor(document).run(message.sql, getMaxRowsSetting(), message.seq, {
        shouldRun: () => document.querySeq === message.seq,
        signal: run.controller.signal,
      });
      return outcome === undefined ? undefined : queryPayload(message, outcome);
    } catch (err) {
      return queryPayload(message, { error: errorMessage(err) });
    } finally {
      if (document.queryRun === run) {
        document.queryRun = undefined;
      }
    }
  }

  /** Stops the run `seq` if it is the one in flight (or waiting its turn); anything else is left alone. */
  public handleCancelQuery(document: SqliteDocument, seq: number): void {
    if (document.queryRun?.seq === seq) {
      document.queryRun.controller.abort();
    }
  }

  /** The webview stopped showing the result made by `run-query` `seq`: drop its table (a newer one is left alone). */
  public async handleCloseResult(document: SqliteDocument, seq: number): Promise<void> {
    try {
      await document.query?.dropResult(seq);
    } catch {
      // the result goes with the engine anyway
    }
  }

  /** The ER diagram of the open database (declared foreign keys). Public so an integration test can call it without a webview. */
  public handleGetErd(document: SqliteDocument, message: GetErdMessage): ErdPayload {
    return sqliteErdPayload(message, document.handle);
  }

  /** The SQL box's completion catalog (tables with columns, functions, keywords); the error text when not available. */
  public async handleGetCatalog(document: SqliteDocument, message: GetCatalogMessage): Promise<CatalogPayload> {
    if (!document.handle) {
      return { seq: message.seq, error: QUERY_UNAVAILABLE_MESSAGE };
    }
    try {
      return { seq: message.seq, catalog: await this.engineFor(document).catalog() };
    } catch (err) {
      return { seq: message.seq, error: errorMessage(err) };
    }
  }
}
