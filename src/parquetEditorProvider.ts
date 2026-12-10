import * as vscode from 'vscode';
import { filterDataMessage, isFilterMessage, type FilterMessage, type FilterPayload } from './filterMessage';
import { isGetStatsMessage, statsDataMessage, type StatsPayload } from './statsMessage';
import { createFileQuerySession, fileViewName, queryInfoFor } from './fileSqlHost';
import type { QuerySession } from './querySession';
import {
  type CatalogPayload,
  type GetCatalogMessage,
  type QueryPayload,
  routeQueryMessage,
  type RunQueryMessage,
} from './queryMessage';
import { watchPanelSqlTheme } from './sqlThemeHost';
import { CUSTOM_EDITOR_OPTIONS, initWebview } from './webviewHtml';
import { getMaxRowsSetting } from './config';
import { errorMessage, type TableParseOutcome } from './tableData';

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
      CUSTOM_EDITOR_OPTIONS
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

    initWebview(webview, this.context.extensionPath, 'Parquet Viewer');

    // Stays registered for the document's lifetime: after the 'ready'
    // handshake it also answers 'get-stats' requests (the guard keeps a
    // duplicate 'ready' from decoding the file twice).
    let hasLoadedInitial = false;
    // The SQL box colours its text with the active theme's syntax colours (see `sqlThemeHost.ts`).
    const theme = watchPanelSqlTheme(webviewPanel);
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
      } else {
        await routeQueryMessage(
          message,
          {
            run: (run) => this.handleRunQuery(document, run),
            cancel: (seq) => this.handleCancelQuery(document, seq),
            close: (seq) => this.handleCloseResult(document, seq),
            catalog: (request) => this.handleGetCatalog(document, request),
          },
          (reply) => webview.postMessage(reply)
        );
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

  /** The SQL box's completion catalog: the file's view and its columns, plus functions and keywords. Public for integration tests. */
  public handleGetCatalog(document: ParquetDocument, message: GetCatalogMessage): Promise<CatalogPayload> {
    return this.sqlSession(document).catalog(message);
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
      const message = errorMessage(err);
      return { success: false, errors: [{ type: 'ParquetError', code: 'ReadFailed', message }] };
    }
  }
}
