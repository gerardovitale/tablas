import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { DuckDBInstance } from '@duckdb/node-api';
import { DuckdbEditorProvider, walLimits } from '../../src/duckdbEditorProvider';
import type { TablasApi } from '../../src/extension';
import type { MultiTableParseOutcome } from '../../src/tableData';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

function fixtureUri(name: string): vscode.Uri {
  return vscode.Uri.file(path.join(fixturesDir, name));
}

function getApi(): TablasApi {
  const ext = vscode.extensions.getExtension<TablasApi>('gerardovitale.tablas');
  assert.ok(ext?.exports, 'Extension should export its public API');
  return ext.exports;
}

type Engine = 'sqlite' | 'duckdb';

/**
 * Waits for the first `sqlite-data` or `duckdb-data` post and says which engine
 * sent it: which one opened the file is what the routing decides. `trigger`
 * starts whatever should cause the post.
 */
function awaitFirstPost(trigger: () => Thenable<unknown>): Promise<{ engine: Engine; outcome: MultiTableParseOutcome }> {
  const api = getApi();
  return new Promise((resolve, reject) => {
    const done = (engine: Engine) => (outcome: MultiTableParseOutcome) => {
      subscriptions.forEach((s) => s.dispose());
      resolve({ engine, outcome });
    };
    const subscriptions = [api.onDidPostSqliteData(done('sqlite')), api.onDidPostDuckdbData(done('duckdb'))];
    trigger().then(undefined, (err) => {
      subscriptions.forEach((s) => s.dispose());
      reject(err);
    });
  });
}

function openWith(name: string, viewType: string): Promise<{ engine: Engine; outcome: MultiTableParseOutcome }> {
  return awaitFirstPost(() => vscode.commands.executeCommand('vscode.openWith', fixtureUri(name), viewType));
}

describe('Database files open in the engine their header names', () => {
  before(async () => {
    const ext = vscode.extensions.getExtension('gerardovitale.tablas');
    assert.ok(ext);
    if (!ext.isActive) {
      await ext.activate();
    }
  });

  afterEach(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('opens a DuckDB file named .db (the SQLite viewType) as DuckDB', async () => {
    const { engine, outcome } = await openWith('duckdb-content.db', 'tablas.sqliteViewer');
    assert.strictEqual(engine, 'duckdb');
    assert.ok(outcome.success, JSON.stringify(outcome));
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.tables.map((t) => t.name), ['notebooks']);
      assert.strictEqual(outcome.data.capabilities?.refresh, true);
    }
  });

  it('still opens a SQLite .db as SQLite', async () => {
    const { engine, outcome } = await openWith('simple.db', 'tablas.sqliteViewer');
    assert.strictEqual(engine, 'sqlite');
    assert.ok(outcome.success);
  });

  it('opens a SQLite file under the DuckDB viewType with SQLite', async () => {
    // DuckDB itself would attach it through its sqlite extension, which it may download.
    const { engine, outcome } = await openWith('simple.db', 'tablas.duckdbViewer');
    assert.strictEqual(engine, 'sqlite');
    assert.ok(outcome.success);
  });

  it('leaves a file that is neither to the engine of its extension', async () => {
    const asSqlite = await openWith('corrupt.db', 'tablas.sqliteViewer');
    assert.strictEqual(asSqlite.engine, 'sqlite');
    assert.strictEqual(asSqlite.outcome.success, false);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const asDuckdb = await openWith('corrupt.duckdb', 'tablas.duckdbViewer');
    assert.strictEqual(asDuckdb.engine, 'duckdb');
    assert.strictEqual(asDuckdb.outcome.success, false);
  });

  it('opens an empty .db with DuckDB, which can refresh into what a build writes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-empty-'));
    try {
      const file = path.join(dir, 'dev.db');
      fs.writeFileSync(file, '');
      const { engine, outcome } = await awaitFirstPost(() =>
        vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(file), 'tablas.sqliteViewer')
      );
      assert.strictEqual(engine, 'duckdb');
      assert.ok(outcome.success);
      if (outcome.success) {
        assert.strictEqual(outcome.data.capabilities?.refresh, true);
      }
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refreshes the file the title bar passes, not the active tab', async () => {
    await openWith('duckdb-content.db', 'tablas.sqliteViewer');
    await openWith('simple.db', 'tablas.sqliteViewer'); // now the active tab, a SQLite one
    const { engine, outcome } = await awaitFirstPost(() =>
      vscode.commands.executeCommand('tablas.refresh', fixtureUri('duckdb-content.db'))
    );
    assert.strictEqual(engine, 'duckdb');
    assert.ok(outcome.success && outcome.data.reload);
  });

  it('refreshes a DuckDB .db tab with tablas.refresh', async () => {
    await openWith('duckdb-content.db', 'tablas.sqliteViewer');
    const { engine, outcome } = await awaitFirstPost(() => vscode.commands.executeCommand('tablas.refresh'));
    assert.strictEqual(engine, 'duckdb');
    assert.ok(outcome.success);
    if (outcome.success) {
      assert.ok(outcome.data.reload, 'a re-read, not the first load');
    }
  });
});

describe('DuckDB files are read with their .wal', () => {
  let root: string;
  let instance: DuckDBInstance;
  let writer: Awaited<ReturnType<DuckDBInstance['connect']>>;
  let uri: vscode.Uri;
  const savedLimit = walLimits.maxBytes;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-wal-'));
    const file = path.join(root, 'ui.db');
    uri = vscode.Uri.file(file);
    // A writer that stays open with the data in its WAL, like DuckDB's UI with ui.db.
    instance = await DuckDBInstance.create(file);
    writer = await instance.connect();
    await writer.run("SET checkpoint_threshold = '1TB'");
    await writer.run('CREATE TABLE t AS SELECT range AS i FROM range(10)');
    await writer.run('CHECKPOINT');
    await writer.run('INSERT INTO t SELECT range FROM range(1000)');
    assert.ok(fs.existsSync(`${file}.wal`));
  });
  afterEach(() => {
    walLimits.maxBytes = savedLimit;
    writer.closeSync();
    instance.closeSync();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('shows what the open writer committed, and the last checkpoint above the WAL size limit', async () => {
    const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
    const document = provider.openCustomDocument(uri);
    try {
      const first = await provider.loadInitial(document);
      assert.ok(first.success, JSON.stringify(first));
      if (first.success) {
        assert.strictEqual(first.data.selectedTable, 't');
        assert.strictEqual(first.data.data.totalRowCount ?? first.data.data.rowCount, 1010);
      }
      walLimits.maxBytes = 1;
      const reloaded = await provider.handleReload(document);
      assert.ok(reloaded?.success, JSON.stringify(reloaded));
      if (reloaded?.success) {
        assert.strictEqual(reloaded.data.data.totalRowCount ?? reloaded.data.data.rowCount, 10);
      }
    } finally {
      document.dispose();
      provider.dispose();
    }
  });
});
