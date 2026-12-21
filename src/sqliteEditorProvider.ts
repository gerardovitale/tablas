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
import { resolveSqliteWal, sqliteWalLimits } from './sqliteWal';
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
import { emptyMultiTableData, errorMessage, type MultiTableData, type MultiTableParseOutcome } from './tableData';
import { initWebview } from './webviewHtml';
import { getMaxRowsSetting } from './config';

/**
 * `<file>-wal`: its bytes, or nothing when there is none (the usual case: SQLite folds it into
 * the file on the last connection's clean close), or `skipped` with the reason when it exists
 * but is not read (over `sqliteWalLimits.maxBytes`, or unreadable), so the user is told.
 * See `applySqliteWal`.
 */
async function readSqliteWal(uri: vscode.Uri): Promise<{ wal?: Uint8Array; skipped?: string }> {
  const walUri = uri.with({ path: `${uri.path}-wal` });
  let size: number;
  try {
    size = (await vscode.workspace.fs.stat(walUri)).size;
  } catch {
    return {};
  }
  if (size > sqliteWalLimits.maxBytes) {
    return { skipped: `it is larger than ${Math.round(sqliteWalLimits.maxBytes / (1024 * 1024))} MB` };
  }
  try {
    return { wal: await vscode.workspace.fs.readFile(walUri) };
  } catch {
    return { skipped: 'it could not be read' };
  }
}

/**
 * The file's bytes with its `-wal` applied (`resolveSqliteWal`), and what that did, as a line for the
 * user. The log is read **before** the file, so a checkpoint in between is harmless (BACKLOG R-6
 * has the case that is not). `prefetched` predates the log: it is used only when there is none.
 */
async function readSqliteBytes(
  uri: vscode.Uri,
  prefetched?: Uint8Array
): Promise<{ bytes: Uint8Array; note?: string }> {
  const { wal, skipped } = await readSqliteWal(uri);
  const read = prefetched !== undefined && wal === undefined ? prefetched : await vscode.workspace.fs.readFile(uri);
  return resolveSqliteWal(read, { wal, skipped, name: `${path.posix.basename(uri.path)}-wal` });
}

/** What the SQL box says about the copy it runs on (shown under the box). */
export const SQLITE_QUERY_NOTE =
  'Queries run on a copy of the file read when the first one runs, so later changes to the file are not seen until you reopen it.';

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
  /** The run in flight (or waiting its turn) and how to stop it (see `handleCancelQuery`). */
  queryRun?: { seq: number; controller: AbortController };
  dispose(): void {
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

  constructor(private readonly context: vscode.ExtensionContext) {}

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
    // The SQL box's colours come from the active theme: sent after the ready handshake, and again when it changes.
    const theme = watchSqlTheme(post);
    webviewPanel.onDidDispose(() => {
      panelDisposed = true;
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
        const outcome = await this.loadInitial(document);
        await webview.postMessage({ type: 'sqlite-data', payload: outcome });
        this._onDidPostSqliteData.fire(outcome);
      } else if (message?.type === 'select-table' && typeof message.table === 'string') {
        const outcome = this.handleSelectTable(document, message.table);
        // undefined means the database isn't open yet (shouldn't happen
        // given the ready-gate above, but cheap to guard) -- no-op.
        if (outcome) {
          await webview.postMessage({ type: 'sqlite-data', payload: outcome });
          this._onDidPostSqliteData.fire(outcome);
        }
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

  /** The SQL box offered next to the table: the capability, the starting query and what the box runs on. */
  private withQuery(data: MultiTableData): MultiTableData {
    if (data.tables.length === 0) {
      return data;
    }
    return {
      ...data,
      capabilities: { query: true, erd: true },
      querySuggestion: suggestSqliteQuery(data.selectedTable),
      queryNote: SQLITE_QUERY_NOTE,
    };
  }

  /** The document's SQL engine, started on first use from the bytes of the file (read again then). */
  private engineFor(document: SqliteDocument): SqliteQueryEngine {
    document.query ??= new SqliteQueryEngine({
      workerPath: path.join(this.context.extensionPath, 'dist', 'sqliteQueryWorker.js'),
      loadBytes: async () => (await readSqliteBytes(document.uri)).bytes,
    });
    return document.query;
  }

  /** First load: reads the file, opens the database, stashes the handle, reads the first table. */
  private async loadInitial(document: SqliteDocument): Promise<MultiTableParseOutcome> {
    try {
      const { bytes, note } = await readSqliteBytes(document.uri, document.takePrefetched());
      if (bytes.byteLength === 0 && note === undefined) {
        return {
          success: true,
          data: emptyMultiTableData(),
          errors: [],
        };
      }

      const opened = await openSqliteDatabase(bytes, note);
      if ('error' in opened) {
        return { success: false, errors: [opened.error] };
      }
      document.handle = opened;

      const tables = listSqliteTables(opened);
      const data = this.withQuery(readSelectedTable(opened, tables, undefined, getMaxRowsSetting()));
      return { success: true, data, errors: [] };
    } catch (err) {
      const message = errorMessage(err);
      return {
        success: false,
        errors: [{ type: 'IOError', code: 'ReadFailed', message }],
      };
    }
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
      const data = this.withQuery(readSelectedTable(document.handle, tables, table, getMaxRowsSetting()));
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
