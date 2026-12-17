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
import { emptyMultiTableData, errorMessage, type MultiTableParseOutcome } from './tableData';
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
  dispose(): void {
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
        const payload = await this.handleGetStats(document, message.table);
        if (payload) {
          await webview.postMessage(statsDataMessage(payload, message.seq));
        }
      } else if (isFilterMessage(message)) {
        const payload = await this.handleFilter(document, message);
        if (payload) {
          await webview.postMessage(filterDataMessage(payload));
        }
      }
    });
  }

  /** First load: reads the file, opens the database, stashes the handle, reads the first table. */
  private async loadInitial(document: SqliteDocument): Promise<MultiTableParseOutcome> {
    try {
      // The log before the file, so a checkpoint in between is harmless (BACKLOG R-6 has the
      // case that is not). `prefetched` predates the log: use it only when there is none.
      const { wal, skipped } = await readSqliteWal(document.uri);
      const prefetched = document.takePrefetched();
      const read =
        prefetched !== undefined && wal === undefined ? prefetched : await vscode.workspace.fs.readFile(document.uri);
      const { bytes, note } = resolveSqliteWal(read, {
        wal,
        skipped,
        name: `${path.posix.basename(document.uri.path)}-wal`,
      });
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
      const data = readSelectedTable(opened, tables, undefined, getMaxRowsSetting());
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
    try {
      const tables = listSqliteTables(document.handle);
      const data = readSelectedTable(document.handle, tables, table, getMaxRowsSetting());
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
  public async handleGetStats(document: SqliteDocument, table?: string): Promise<StatsPayload | undefined> {
    if (!document.handle) {
      return undefined;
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
}
