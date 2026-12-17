import * as path from 'path';
import * as vscode from 'vscode';
import { openFileSqlEngine, type CsvReadOptions, type FileSqlFormat } from './fileSqlEngine';
import { QuerySession } from './querySession';
import { suggestQueryFor, viewNameForFile } from './sqlNames';
import type { SingleTableQueryInfo } from './tableData';

/**
 * The vscode half of the SQL box for a Parquet or CSV document (the logic is in `querySession.ts`,
 * `fileSqlEngine.ts` and `sqlNames.ts`): which file it queries, and what the webview is told so it
 * offers the box. Excluded from coverage like the providers.
 */

/** Said under the box for a CSV: DuckDB reads the file on its own (PapaParse draws the table). */
export const CSV_QUERY_NOTE =
  'Column types are detected by DuckDB, so a value can print differently from the table (for example 9.50 as 9.5).';

/** Added for a CSV whose rows differ in length: the table pads them with empty text, DuckDB with NULL. */
export const CSV_RAGGED_NOTE = "A row with fewer fields than the table is wide gets NULL for the missing ones, and a column the header does not name is called column2, column3, ... (empty in the table).";

function fileNameOf(uri: vscode.Uri): string {
  return path.posix.basename(uri.path);
}

/** The name of the view the engine gives `uri`'s file (`sales_2024.parquet` -> `sales_2024`). */
export function fileViewName(uri: vscode.Uri): string {
  return viewNameForFile(fileNameOf(uri));
}

/** A session that queries `uri` (opened on the first query): in place for a local file, else from a copy of its bytes. */
export function createFileQuerySession(
  uri: vscode.Uri,
  format: FileSqlFormat,
  csv?: CsvReadOptions | (() => CsvReadOptions | undefined)
): QuerySession {
  return new QuerySession(() =>
    openFileSqlEngine({
      format,
      fileName: fileNameOf(uri),
      fsPath: uri.scheme === 'file' ? uri.fsPath : undefined,
      readBytes: async () => vscode.workspace.fs.readFile(uri),
      csv: typeof csv === 'function' ? csv() : csv,
    })
  );
}

/** What the payload says about the box: it is available, starts on the file's view, and (CSV) the note. */
export function queryInfoFor(uri: vscode.Uri, format: FileSqlFormat, options: { ragged?: boolean } = {}): SingleTableQueryInfo {
  return {
    capabilities: { query: true },
    querySuggestion: suggestQueryFor(fileViewName(uri)),
    ...(format === 'csv' && { queryNote: options.ragged ? `${CSV_QUERY_NOTE} ${CSV_RAGGED_NOTE}` : CSV_QUERY_NOTE }),
  };
}
