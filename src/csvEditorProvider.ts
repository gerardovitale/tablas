import * as vscode from 'vscode';
import * as path from 'path';
import {
  csvRowsForFilter,
  csvStats,
  delimiterForFileName,
  guessCsvDelimiter,
  parseCsv,
  CsvParseOutcome,
} from './csvParser';
import { decodeTextBytes, describeEncoding, type DecodedText } from './textDecode';
import { reportStatsFailure } from './columnStats';
import {
  filterPayload,
  fitsFilterCache,
  planFilter,
  reportFilterFailure,
  FILTER_FAILED_REASON,
  type FilterableRows,
} from './filter';
import { filterAndSortTable } from './sort';
import { filterDataMessage, isFilterMessage, type FilterMessage, type FilterPayload } from './filterMessage';
import { isGetStatsMessage, statsDataMessage, type StatsPayload } from './statsMessage';
import { createFileQuerySession, queryInfoFor } from './fileSqlHost';
import type { CsvReadOptions } from './fileSqlEngine';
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
import { errorMessage } from './tableData';

/** A CSV file's text and how to read it: decoded once, the delimiter fixed for table, stats and filters alike. */
interface CsvSource {
  decoded: DecodedText;
  delimiter: string;
}

async function readCsvSource(uri: vscode.Uri): Promise<CsvSource> {
  const decoded = decodeTextBytes(await vscode.workspace.fs.readFile(uri));
  const delimiter = delimiterForFileName(path.posix.basename(uri.path)) ?? guessCsvDelimiter(decoded.text);
  return { decoded, delimiter };
}

class CsvDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}
  /** `seq` of the newest `filter` request received; an older request still waiting on I/O is dropped. */
  filterSeq = 0;
  /**
   * The file's rows as strings, kept only while a filter or a sort is active and only
   * for tables small enough to hold (`fitsFilterCache`), so typing in a filter
   * box doesn't re-read and re-parse the file per keystroke (nor re-sort it: the sorted
   * order is kept with the rows, see sort.ts). Released when the
   * filters and the sort are cleared and on dispose; a file edited on disk meanwhile is
   * not noticed until then.
   */
  filterRows?: FilterableRows;
  /** The SQL box's engine, created on the first query (see `QuerySession`). */
  sql?: QuerySession;
  /** How the last load read the file (delimiter, encoding), so the SQL box reads the same columns. */
  readAs?: CsvReadOptions;
  dispose(): void {
    this.filterRows = undefined;
    this.sql?.dispose();
  }
}

export class CsvEditorProvider
  implements vscode.CustomReadonlyEditorProvider<CsvDocument>
{
  public static readonly viewType = 'tablas.csvViewer';

  /**
   * Registers the provider and returns both the disposable (for
   * `context.subscriptions`) and the provider instance itself, so callers
   * — namely `extension.ts`'s public API — can observe
   * `onDidPostCsvData`. Integration tests subscribe to that event to
   * verify the extension-host/webview handshake actually completes,
   * since `vscode.commands.executeCommand('vscode.openWith', ...)`
   * resolving doesn't imply the webview ever received data: the
   * `onDidReceiveMessage` handler below is async and unawaited by
   * `resolveCustomEditor`, so an error inside it can't reject that
   * command's promise.
   */
  public static register(context: vscode.ExtensionContext): {
    disposable: vscode.Disposable;
    provider: CsvEditorProvider;
  } {
    const provider = new CsvEditorProvider(context);
    const disposable = vscode.window.registerCustomEditorProvider(
      CsvEditorProvider.viewType,
      provider,
      CUSTOM_EDITOR_OPTIONS
    );
    return { disposable, provider };
  }

  private readonly _onDidPostCsvData = new vscode.EventEmitter<CsvParseOutcome>();
  /** Fires whenever `csv-data` has been posted to a webview, with the parsed outcome. */
  public readonly onDidPostCsvData: vscode.Event<CsvParseOutcome> = this._onDidPostCsvData.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  dispose(): void {
    this._onDidPostCsvData.dispose();
  }

  openCustomDocument(uri: vscode.Uri): CsvDocument {
    return new CsvDocument(uri);
  }

  async resolveCustomEditor(
    document: CsvDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    const webview = webviewPanel.webview;

    initWebview(webview, this.context.extensionPath, 'CSV Viewer');

    // Stays registered for the document's lifetime: after the 'ready'
    // handshake it also answers 'get-stats' requests (the guard keeps a
    // duplicate 'ready' from parsing the file twice).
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
        const outcome = await this.loadAndParseCsv(document);
        await webview.postMessage({ type: 'csv-data', payload: outcome });
        this._onDidPostCsvData.fire(outcome);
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
   * Filters (and sorts) the whole file for the webview's filter row and sort buttons: up to
   * `tablas.maxRows` matching rows plus the exact match count. Returns
   * `undefined` (nothing to post) when the filters and the sort were cleared or a newer
   * request superseded this one. Public so an integration test can exercise it
   * without a webview.
   */
  public async handleFilter(document: CsvDocument, message: FilterMessage): Promise<FilterPayload | undefined> {
    if (message.result !== undefined) {
      // A query result the SQL engine keeps as a table, not the file's own rows.
      return this.sqlSession(document).resultFilter(message, getMaxRowsSetting());
    }
    document.filterSeq = message.seq;
    const plan = planFilter(message);
    if (plan.kind === 'cleared') {
      document.filterRows = undefined;
      return undefined;
    }
    if (plan.kind === 'invalid') {
      return plan.payload;
    }
    try {
      let table = document.filterRows;
      if (!table) {
        const source = await readCsvSource(document.uri);
        if (document.filterSeq !== message.seq) {
          return undefined;
        }
        const loaded = csvRowsForFilter(source.decoded.text, { delimiter: source.delimiter });
        if ('failedReason' in loaded) {
          return filterPayload(message, loaded);
        }
        table = loaded;
        if (fitsFilterCache(table)) {
          document.filterRows = table;
        }
      }
      return filterPayload(message, filterAndSortTable(table, plan.specs, plan.sort, getMaxRowsSetting()));
    } catch (err) {
      reportFilterFailure(err);
      return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
    }
  }

  /**
   * Whole-file column statistics, computed when the webview first asks for
   * them. The document keeps no parsed rows (they'd sit in memory for the
   * editor's whole lifetime), so this re-reads and re-parses the file; a file
   * edited on disk since it was loaded therefore yields stats for its newer
   * content. Public, like the multi-table providers' `handleSelectTable`, so
   * an integration test can exercise it without a real webview.
   */
  public async handleGetStats(document: CsvDocument, result?: number): Promise<StatsPayload> {
    if (result !== undefined) {
      return this.sqlSession(document).resultStats(result);
    }
    try {
      const source = await readCsvSource(document.uri);
      return { stats: csvStats(source.decoded.text, { delimiter: source.delimiter }) };
    } catch (err) {
      reportStatsFailure(err);
      return { stats: undefined };
    }
  }

  /** The document's SQL engine, created (not yet opened) on first use. */
  private sqlSession(document: CsvDocument): QuerySession {
    // Read when the engine opens, not now: a reload of the table can replace `readAs`.
    document.sql ??= createFileQuerySession(document.uri, 'csv', () => document.readAs);
    return document.sql;
  }

  /**
   * Runs the SQL box's query over the file through DuckDB (opened on the first one; see
   * `QuerySession`). `undefined` = nothing to post. Public so an integration test can call it
   * without a webview.
   */
  public async handleRunQuery(document: CsvDocument, message: RunQueryMessage): Promise<QueryPayload | undefined> {
    return this.sqlSession(document).runQuery(message, getMaxRowsSetting());
  }

  /** Stops the run `seq` if it is still going; no engine is opened just to cancel. Public for integration tests. */
  public handleCancelQuery(document: CsvDocument, seq: number): void {
    document.sql?.cancelQuery(seq);
  }

  /** The webview stopped showing the result made by run `seq`: drop its table. */
  public async handleCloseResult(document: CsvDocument, seq: number): Promise<void> {
    await this.sqlSession(document).closeResult(seq);
  }

  /**
   * The SQL box's completion catalog: the file's view and its columns, plus functions and keywords.
   * The first one opens the engine, so DuckDB sniffs the file before the first query. Public for
   * integration tests.
   */
  public handleGetCatalog(document: CsvDocument, message: GetCatalogMessage): Promise<CatalogPayload> {
    return this.sqlSession(document).catalog(message);
  }

  private async loadAndParseCsv(document: CsvDocument): Promise<CsvParseOutcome> {
    const uri = document.uri;
    try {
      const { decoded, delimiter } = await readCsvSource(uri);
      document.readAs = { delimiter, encoding: decoded.encoding };
      const outcome = parseCsv(decoded.text, getMaxRowsSetting(), { delimiter });
      if (!outcome.success) {
        return outcome;
      }
      const ragged = Boolean(outcome.data.raggedRows);
      if (ragged) {
        document.readAs.ragged = { headers: outcome.data.headers };
      }
      const sourceNote = [outcome.data.sourceNote, describeEncoding(decoded)].filter(Boolean).join(' · ');
      // The SQL box is offered next to the table (see `queryInfoFor`).
      return { ...outcome, data: { ...outcome.data, sourceNote }, ...queryInfoFor(uri, 'csv', { ragged }) };
    } catch (err) {
      const message = errorMessage(err);
      return {
        success: false as const,
        errors: [{ type: 'IOError', code: 'ReadFailed', message }],
      };
    }
  }
}
