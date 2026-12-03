import * as vscode from 'vscode';
import * as fs from 'fs';
import { DuckdbDocument, DuckdbEditorProvider } from './duckdbEditorProvider';
import { SqliteDocument, SqliteEditorProvider } from './sqliteEditorProvider';
import { databaseEngineFor, sniffFormat, SNIFF_BYTES, type DatabaseEngine } from './formatSniff';

/**
 * The first `length` bytes of a file, to sniff its format, and the whole file when
 * it had to be read anyway: a local file reads only those bytes, but another file
 * system has no partial read, so all of it is read and handed to the document for
 * its first load (see `DuckdbDocument`), not read twice. A failure gives no head (not
 * an empty one, which would mean an empty file and open with DuckDB): the fallback
 * engine then reports the read error itself when it loads the file.
 */
async function readFileHead(uri: vscode.Uri, length: number): Promise<{ head?: Uint8Array; whole?: Uint8Array }> {
  try {
    if (uri.scheme === 'file') {
      const handle = await fs.promises.open(uri.fsPath, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        return { head: buffer.subarray(0, bytesRead) };
      } finally {
        await handle.close();
      }
    }
    const whole = await vscode.workspace.fs.readFile(uri);
    return { head: whole.subarray(0, length), whole };
  } catch {
    return {};
  }
}

/**
 * One database viewType (`tablas.sqliteViewer` for `.db`/`.sqlite`/`.sqlite3`,
 * `tablas.duckdbViewer` for `.duckdb`/`.ddb`) whose files open in the engine their
 * header names, not the one their extension suggests: `.db` is common for DuckDB
 * files too (DuckDB's UI keeps its notebooks in `ui.db`; dbt-duckdb projects use
 * `dev.db`). VS Code picks a custom editor by file name only, so the choice is
 * made here: `openCustomDocument` sniffs the file and returns the document of the
 * matching provider, and `resolveCustomEditor` hands the panel to that provider.
 * An empty file goes to DuckDB (`databaseEngineFor`); one that is neither (corrupt,
 * another format, or unreadable) goes to `fallback`, which reports it as before.
 */
class DatabaseEditorRouter implements vscode.CustomReadonlyEditorProvider<SqliteDocument | DuckdbDocument> {
  constructor(
    private readonly fallback: DatabaseEngine,
    private readonly sqlite: SqliteEditorProvider,
    private readonly duckdb: DuckdbEditorProvider
  ) {}

  async openCustomDocument(uri: vscode.Uri): Promise<SqliteDocument | DuckdbDocument> {
    const { head, whole } = await readFileHead(uri, SNIFF_BYTES);
    const engine = databaseEngineFor(head && sniffFormat(head), this.fallback);
    return engine === 'duckdb' ? new DuckdbDocument(uri, whole) : new SqliteDocument(uri, whole);
  }

  resolveCustomEditor(document: SqliteDocument | DuckdbDocument, webviewPanel: vscode.WebviewPanel): Promise<void> {
    return document instanceof DuckdbDocument
      ? this.duckdb.resolveCustomEditor(document, webviewPanel)
      : this.sqlite.resolveCustomEditor(document, webviewPanel);
  }
}

/**
 * Registers both database viewTypes (each routing by content, see
 * `DatabaseEditorRouter`) and `tablas.refresh`, and returns the two providers so
 * `extension.ts`'s public API can expose their `onDidPost*Data` events:
 * integration tests subscribe to them to see the webview handshake complete,
 * since `vscode.openWith` resolving does not mean the webview got any data.
 */
export function registerDatabaseEditors(context: vscode.ExtensionContext): {
  disposable: vscode.Disposable;
  sqlite: SqliteEditorProvider;
  duckdb: DuckdbEditorProvider;
} {
  const sqlite = new SqliteEditorProvider(context);
  const duckdb = new DuckdbEditorProvider(context);
  const options = {
    supportsMultipleEditorsPerDocument: false,
    webviewOptions: { retainContextWhenHidden: true },
  };
  const disposable = vscode.Disposable.from(
    vscode.window.registerCustomEditorProvider(
      SqliteEditorProvider.viewType,
      new DatabaseEditorRouter('sqlite', sqlite, duckdb),
      options
    ),
    vscode.window.registerCustomEditorProvider(
      DuckdbEditorProvider.viewType,
      new DatabaseEditorRouter('duckdb', sqlite, duckdb),
      options
    ),
    vscode.commands.registerCommand('tablas.refresh', (resource?: unknown) => duckdb.refreshActive(resource)),
    sqlite,
    duckdb
  );
  return { disposable, sqlite, duckdb };
}
