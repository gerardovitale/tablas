import * as vscode from 'vscode';
import { DuckdbDocument, DuckdbEditorProvider } from './duckdbEditorProvider';
import { SqliteDocument, SqliteEditorProvider } from './sqliteEditorProvider';
import { RefreshablePanels } from './liveRefresh';
import { isSqliteWalHeader, sqliteWalLimits } from './sqliteWal';
import { databaseEngineFor, readFileHeadAt, sniffFormat, SNIFF_BYTES, type DatabaseEngine } from './formatSniff';
import { CUSTOM_EDITOR_OPTIONS } from './webviewHtml';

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
      return { head: await readFileHeadAt(uri.fsPath, length) };
    }
    const whole = await vscode.workspace.fs.readFile(uri);
    return { head: whole.subarray(0, length), whole };
  } catch {
    return {};
  }
}

/**
 * Whether `<file>-wal` exists and starts like a SQLite write-ahead log (see `applySqliteWal`).
 * Another file system has no partial read, so a log over the size the load accepts is not read.
 */
async function hasSqliteWalFile(uri: vscode.Uri): Promise<boolean> {
  try {
    const walUri = uri.with({ path: `${uri.path}-wal` });
    if (uri.scheme !== 'file' && (await vscode.workspace.fs.stat(walUri)).size > sqliteWalLimits.maxBytes) {
      return false;
    }
    const { head } = await readFileHead(walUri, 4);
    return head !== undefined && isSqliteWalHeader(head);
  } catch {
    return false;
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
    const format = head && sniffFormat(head);
    // A SQLite database whose first transactions are still only in `<file>-wal` has a 0-byte file.
    const engine =
      format === 'empty' && (await hasSqliteWalFile(uri)) ? 'sqlite' : databaseEngineFor(format, this.fallback);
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
  const refreshables = new RefreshablePanels();
  const sqlite = new SqliteEditorProvider(context, refreshables);
  const duckdb = new DuckdbEditorProvider(context, refreshables);
  const options = CUSTOM_EDITOR_OPTIONS;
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
    vscode.commands.registerCommand('tablas.refresh', (resource?: unknown) => refreshables.refreshActive(resource)),
    sqlite,
    duckdb
  );
  return { disposable, sqlite, duckdb };
}
