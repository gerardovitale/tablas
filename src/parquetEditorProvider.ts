import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import { filterDataMessage, isFilterMessage, type FilterMessage, type FilterPayload } from './filterMessage';
import { isGetStatsMessage, statsDataMessage, type StatsPayload } from './statsMessage';
import { createFileQuerySession, fileViewName, queryInfoFor } from './fileSqlHost';
import type { QuerySession } from './querySession';
import {
  isCancelQueryMessage,
  isCloseResultMessage,
  isRunQueryMessage,
  queryDataMessage,
  type QueryPayload,
  type RunQueryMessage,
} from './queryMessage';
import { watchSqlTheme } from './sqlThemeHost';
import { buildWebviewHtml } from './webviewHtml';
import { getMaxRowsSetting } from './config';
import type { TableParseOutcome } from './tableData';

/**
 * A Parquet file is read through the bundled DuckDB, not a JavaScript decoder: the grid, its
 * statistics and filters and the SQL box all query one in-memory engine with the file as a view
 * (`QuerySession`, `openFileSqlEngine`), so every codec DuckDB reads opens, DECIMALs are exact,
 * timestamps keep their micro/nanoseconds, and each value shows as `duckdb` prints it.
 */
export type ParquetParseOutcome = TableParseOutcome;

class ParquetDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}
  /** The DuckDB engine with the file as a view, opened on the first load (see `QuerySession`). */
  sql?: QuerySession;
  dispose(): void {
    this.sql?.dispose();
  }
}

export class ParquetEditorProvider
  implements vscode.CustomReadonlyEditorProvider<ParquetDocument>
{
  public static readonly viewType = 'tablas.parquetViewer';

  /**
   * Registers the provider and returns both the disposable (for
   * `context.subscriptions`) and the provider instance itself, so callers
   * — namely `extension.ts`'s public API — can observe
   * `onDidPostParquetData`. Integration tests subscribe to that event to
   * verify the extension-host/webview handshake actually completes, since
   * `vscode.commands.executeCommand('vscode.openWith', ...)` resolving
   * doesn't imply the webview ever received data: the
   * `onDidReceiveMessage` handler below is async and unawaited by
   * `resolveCustomEditor`, so an error inside it can't reject that
   * command's promise.
   */
  public static register(context: vscode.ExtensionContext): {
    disposable: vscode.Disposable;
    provider: ParquetEditorProvider;
  } {
    const provider = new ParquetEditorProvider(context);
    const disposable = vscode.window.registerCustomEditorProvider(
      ParquetEditorProvider.viewType,
      provider,
      {
        supportsMultipleEditorsPerDocument: false,
        webviewOptions: { retainContextWhenHidden: true },
      }
    );
    return { disposable, provider };
  }

  private readonly _onDidPostParquetData = new vscode.EventEmitter<ParquetParseOutcome>();
  /** Fires whenever `parquet-data` has been posted to a webview, with the parsed outcome. */
  public readonly onDidPostParquetData: vscode.Event<ParquetParseOutcome> =
    this._onDidPostParquetData.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  dispose(): void {
    this._onDidPostParquetData.dispose();
  }

  openCustomDocument(uri: vscode.Uri): ParquetDocument {
    return new ParquetDocument(uri);
  }

  async resolveCustomEditor(
    document: ParquetDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    const webview = webviewPanel.webview;

    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(path.join(this.context.extensionPath, 'media')),
      ],
    };

    // Generate a per-request nonce for CSP
    const nonce = crypto.randomBytes(16).toString('hex');

    webview.html = buildWebviewHtml(webview, this.context.extensionPath, nonce, 'Parquet Viewer');

    // Stays registered for the document's lifetime: after the 'ready'
    // handshake it also answers 'get-stats' requests (the guard keeps a
    // duplicate 'ready' from decoding the file twice).
    let hasLoadedInitial = false;
    // The SQL box colours its text with the active theme's syntax colours (see `sqlThemeHost.ts`).
    let panelDisposed = false;
    const theme = watchSqlTheme((themeMessage) => {
      if (!panelDisposed) {
        void webview.postMessage(themeMessage).then(undefined, () => undefined);
      }
    });
    webviewPanel.onDidDispose(() => {
      panelDisposed = true;
      theme.dispose();
    });
    webview.onDidReceiveMessage(async (message) => {
      if (message?.type === 'ready') {
        if (hasLoadedInitial) {
          return;
        }
        hasLoadedInitial = true;
        void theme.send();
        const outcome = await this.loadAndParseParquet(document);
        await webview.postMessage({ type: 'parquet-data', payload: outcome });
        this._onDidPostParquetData.fire(outcome);
      } else if (isGetStatsMessage(message)) {
        await webview.postMessage(statsDataMessage(await this.handleGetStats(document, message.result), message.seq));
      } else if (isFilterMessage(message)) {
        const payload = await this.handleFilter(document, message);
        if (payload) {
          await webview.postMessage(filterDataMessage(payload));
        }
      } else if (isRunQueryMessage(message)) {
        const payload = await this.handleRunQuery(document, message);
        if (payload) {
          await webview.postMessage(queryDataMessage(payload));
        }
      } else if (isCancelQueryMessage(message)) {
        this.handleCancelQuery(document, message.seq);
      } else if (isCloseResultMessage(message)) {
        await this.handleCloseResult(document, message.seq);
      }
    });
  }

  /**
   * Filters the whole file for the webview's filter row: up to
   * `tablas.maxRows` matching rows plus the exact match count. Returns
   * `undefined` (nothing to post) when the filters were cleared or a newer
   * request superseded this one. Public so an integration test can exercise it
   * without a webview.
   */
  public async handleFilter(document: ParquetDocument, message: FilterMessage): Promise<FilterPayload | undefined> {
    const session = this.sqlSession(document);
    return message.result !== undefined
      ? // A query result the engine keeps as a table, not the file's own rows.
        session.resultFilter(message, getMaxRowsSetting())
      : session.tableFilter(message, fileViewName(document.uri), getMaxRowsSetting());
  }

  /**
   * Whole-file column statistics, computed by the engine when the webview first asks for them.
   * A local file is read in place, so a file edited on disk since it was loaded yields stats for
   * its newer content. Public so an integration test can exercise it without a webview.
   */
  public async handleGetStats(document: ParquetDocument, result?: number): Promise<StatsPayload> {
    const session = this.sqlSession(document);
    return result !== undefined ? session.resultStats(result) : session.tableStats(fileViewName(document.uri));
  }

  /** The document's engine, created (not yet opened) on first use. */
  private sqlSession(document: ParquetDocument): QuerySession {
    document.sql ??= createFileQuerySession(document.uri, 'parquet');
    return document.sql;
  }

  /**
   * Runs the SQL box's query over the file through DuckDB (opened on the first one; see
   * `QuerySession`). `undefined` = nothing to post. Public so an integration test can call it
   * without a webview.
   */
  public async handleRunQuery(document: ParquetDocument, message: RunQueryMessage): Promise<QueryPayload | undefined> {
    return this.sqlSession(document).runQuery(message, getMaxRowsSetting());
  }

  /** Stops the run `seq` if it is still going; no engine is opened just to cancel. Public for integration tests. */
  public handleCancelQuery(document: ParquetDocument, seq: number): void {
    document.sql?.cancelQuery(seq);
  }

  /** The webview stopped showing the result made by run `seq`: drop its table. */
  public async handleCloseResult(document: ParquetDocument, seq: number): Promise<void> {
    await this.sqlSession(document).closeResult(seq);
  }

  private async loadAndParseParquet(document: ParquetDocument): Promise<ParquetParseOutcome> {
    try {
      const table = await this.sqlSession(document).readTable(fileViewName(document.uri), getMaxRowsSetting());
      if ('error' in table) {
        return { success: false, errors: [{ type: 'ParquetError', code: 'ParseFailed', message: table.error }] };
      }
      // The SQL box is offered next to the table (see `queryInfoFor`).
      return { success: true, data: table, errors: [], ...queryInfoFor(document.uri, 'parquet') };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, errors: [{ type: 'ParquetError', code: 'ReadFailed', message }] };
    }
  }
}
