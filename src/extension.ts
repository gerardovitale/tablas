import * as vscode from 'vscode';
import { CsvEditorProvider } from './csvEditorProvider';
import { ParquetEditorProvider } from './parquetEditorProvider';
import { XlsxEditorProvider } from './xlsxEditorProvider';
import { registerDatabaseEditors } from './databaseEditors';
import { registerDbtSupport } from './dbtCommands';
import type { CsvParseOutcome } from './csvParser';
import type { ParquetParseOutcome } from './parquetEditorProvider';
import type { MultiTableParseOutcome } from './tableData';

/** Public API returned from `activate()`, retrievable via `extension.exports`. */
export interface TablasApi {
  /** Fires with the parsed outcome whenever `csv-data` has been posted to a webview. */
  onDidPostCsvData: vscode.Event<CsvParseOutcome>;
  /** Fires with the parsed outcome whenever `parquet-data` has been posted to a webview. */
  onDidPostParquetData: vscode.Event<ParquetParseOutcome>;
  /** Fires with the parsed outcome whenever `sqlite-data` has been posted to a webview (initial load or table switch). */
  onDidPostSqliteData: vscode.Event<MultiTableParseOutcome>;
  /** Fires with the parsed outcome whenever `xlsx-data` has been posted to a webview (initial load or sheet switch). */
  onDidPostXlsxData: vscode.Event<MultiTableParseOutcome>;
  /**
   * Fires with the parsed outcome whenever `duckdb-data` has been posted to a webview (initial load or table switch),
   * including a DuckDB file with a SQLite extension (`.db`), which opens as DuckDB.
   */
  onDidPostDuckdbData: vscode.Event<MultiTableParseOutcome>;
}

export function activate(context: vscode.ExtensionContext): TablasApi {
  const csv = CsvEditorProvider.register(context);
  const parquet = ParquetEditorProvider.register(context);
  const xlsx = XlsxEditorProvider.register(context);
  const databases = registerDatabaseEditors(context);
  context.subscriptions.push(
    csv.disposable,
    csv.provider,
    parquet.disposable,
    parquet.provider,
    xlsx.disposable,
    xlsx.provider,
    databases.disposable
  );
  registerDbtSupport(context, databases.duckdb);
  return {
    onDidPostCsvData: csv.provider.onDidPostCsvData,
    onDidPostParquetData: parquet.provider.onDidPostParquetData,
    onDidPostSqliteData: databases.sqlite.onDidPostSqliteData,
    onDidPostXlsxData: xlsx.provider.onDidPostXlsxData,
    onDidPostDuckdbData: databases.duckdb.onDidPostDuckdbData,
  };
}

export function deactivate(): void {}
