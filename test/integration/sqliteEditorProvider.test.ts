import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { TablasApi } from '../../src/extension';
import type { MultiTableParseOutcome } from '../../src/tableData';
import { SqliteEditorProvider } from '../../src/sqliteEditorProvider';
import { openSqliteDatabase } from '../../src/sqliteParser';
import { resolveSqliteWal } from '../../src/sqliteWal';
import { idsOf } from '../unit/filterCases';
import { FILTER_UNKNOWN_TABLE_REASON } from '../../src/filter';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

function fixtureUri(name: string): vscode.Uri {
  return vscode.Uri.file(path.join(fixturesDir, name));
}

function getApi(): TablasApi {
  const ext = vscode.extensions.getExtension<TablasApi>('gerardovitale.tablas');
  assert.ok(ext, 'Extension should be installed in Extension Development Host');
  assert.ok(ext.isActive, 'Extension should be active');
  assert.ok(ext.exports, 'Extension should export its public API');
  return ext.exports;
}

/**
 * Opens a fixture through the real `tablas.sqliteViewer` custom editor and
 * waits for `onDidPostSqliteData` — i.e. for the extension host to
 * actually finish the ready-handshake and post `sqlite-data` to the
 * webview. Just awaiting `vscode.openWith` isn't enough:
 * `resolveCustomEditor`'s `onDidReceiveMessage` handler is async and
 * unawaited, so a broken handshake wouldn't make `openWith`'s promise
 * reject.
 */
function openSqliteAndAwaitOutcome(name: string): Promise<MultiTableParseOutcome> {
  const api = getApi();
  return new Promise<MultiTableParseOutcome>((resolve, reject) => {
    const subscription = api.onDidPostSqliteData((outcome) => {
      subscription.dispose();
      resolve(outcome);
    });
    vscode.commands
      .executeCommand('vscode.openWith', fixtureUri(name), 'tablas.sqliteViewer')
      .then(undefined, (err) => {
        subscription.dispose();
        reject(err);
      });
  });
}

describe('SqliteEditorProvider Integration', () => {
  before(async () => {
    const ext = vscode.extensions.getExtension('gerardovitale.tablas');
    assert.ok(ext, 'Extension should be installed in Extension Development Host');
    if (!ext.isActive) {
      await ext.activate();
    }
    assert.strictEqual(ext.isActive, true, 'Extension should be active');
  });

  afterEach(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('tablas.sqliteViewer opens a SQLite file', async () => {
    await openSqliteAndAwaitOutcome('simple.db');
    assert.ok(
      vscode.window.tabGroups.all.some((group) =>
        group.tabs.some((tab) => tab.label.includes('simple.db'))
      ),
      'simple.db should be open in a tab'
    );
  });

  it('posts parsed sqlite-data for simple.db, selecting its one table', async () => {
    const outcome = await openSqliteAndAwaitOutcome('simple.db');
    assert.strictEqual(outcome.success, true, 'Parsing simple.db should succeed');
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.tables, [{ name: 'people', type: 'table' }]);
      assert.strictEqual(outcome.data.selectedTable, 'people');
      assert.strictEqual(outcome.data.data.rowCount, 3);
    }
  });

  it('reads the -wal next to the file: wal.db shows what the last checkpoint does not have', async () => {
    const outcome = await openSqliteAndAwaitOutcome('wal.db');
    assert.ok(outcome.success);
    const data = outcome.data;
    assert.deepStrictEqual(data.tables.map((t) => t.name).sort(), ['extra', 'items']);
    // `extra` exists only in the log, and sorts first: the first table shown is one the file alone lacks.
    assert.strictEqual(data.selectedTable, 'extra');
    assert.deepStrictEqual(data.data.rows, [['a', '1']]);
    assert.match(data.data.sourceNote ?? '', /wal\.db-wal/);
  });

  it('keeps the -wal note when another table is picked', async () => {
    const provider = new SqliteEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
    const { bytes, note } = resolveSqliteWal(
      new Uint8Array(await vscode.workspace.fs.readFile(fixtureUri('wal.db'))),
      { wal: new Uint8Array(await vscode.workspace.fs.readFile(fixtureUri('wal.db-wal'))), name: 'wal.db-wal' }
    );
    const document = provider.openCustomDocument(fixtureUri('wal.db'));
    const opened = await openSqliteDatabase(bytes, note);
    assert.ok(!('error' in opened));
    document.handle = opened;
    const switched = provider.handleSelectTable(document, 'items');
    assert.ok(switched?.success);
    assert.strictEqual(switched.data.selectedTable, 'items');
    assert.match(switched.data.data.sourceNote ?? '', /wal\.db-wal/);
    document.dispose();
  });

  it('opens a 0-byte file next to a SQLite -wal with SQLite, not DuckDB', async () => {
    const outcome = await openSqliteAndAwaitOutcome('wal-only.db');
    assert.ok(outcome.success);
    assert.deepStrictEqual(outcome.data.tables.map((t) => t.name).sort(), ['extra', 'items']);
  });

  it('posts parsed sqlite-data for multi-table.db, listing every table and view', async () => {
    const outcome = await openSqliteAndAwaitOutcome('multi-table.db');
    assert.strictEqual(outcome.success, true, 'Parsing multi-table.db should succeed');
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.tables, [
        { name: 'customer_totals', type: 'view' },
        { name: 'customers', type: 'table' },
        { name: 'orders', type: 'table' },
      ]);
    }
  });

  it('posts parsed sqlite-data for empty.db', async () => {
    const outcome = await openSqliteAndAwaitOutcome('empty.db');
    assert.strictEqual(outcome.success, true, 'Parsing empty.db should succeed');
    if (outcome.success) {
      assert.strictEqual(outcome.data.data.rowCount, 0);
      assert.ok(outcome.data.data.columnCount > 0, 'empty.db should still expose its schema');
    }
  });

  it('posts a success outcome with no tables for no-tables.db', async () => {
    const outcome = await openSqliteAndAwaitOutcome('no-tables.db');
    assert.strictEqual(outcome.success, true, 'Opening no-tables.db should succeed');
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.tables, []);
    }
  });

  it('posts a failed outcome for a corrupt file, through the real handshake', async () => {
    const outcome = await openSqliteAndAwaitOutcome('corrupt.db');
    assert.strictEqual(outcome.success, false, 'Parsing corrupt.db should fail cleanly');
  });

  /**
   * The table-switch round trip (webview table picker choice -> `select-table`
   * message -> host response) can't be driven end-to-end from test code:
   * `vscode-test`/`@vscode/test-electron` exposes `Webview.postMessage` for
   * the *host* to send messages, and `onDidReceiveMessage` for the host to
   * *listen*, but there is no public API to inject a message as if it came
   * from the webview's own script without actually executing that script.
   * So the host-side switch logic is exercised directly here instead, via
   * `SqliteEditorProvider.handleSelectTable` -- the same method
   * `resolveCustomEditor`'s message listener calls in production -- bypassing
   * the webview entirely. The webview-side `change` -> `postMessage` wiring
   * is covered separately in test/unit/webview/render.test.ts.
   */
  describe('handleSelectTable (host-side table switch, no webview involved)', () => {
    async function openDocumentWithHandle(name: string) {
      const provider = new SqliteEditorProvider({
        extensionPath: process.cwd(),
      } as vscode.ExtensionContext);
      const uri = fixtureUri(name);
      const document = provider.openCustomDocument(uri);
      const bytes = await vscode.workspace.fs.readFile(uri);
      const opened = await openSqliteDatabase(bytes);
      assert.ok(!('error' in opened), `fixture ${name} should open cleanly`);
      if (!('error' in opened)) {
        document.handle = opened;
      }
      return { provider, document };
    }

    it('re-queries the already-open database for a different table', async () => {
      const { provider, document } = await openDocumentWithHandle('multi-table.db');
      try {
        const outcome = provider.handleSelectTable(document, 'orders');
        assert.ok(outcome, 'handleSelectTable should not no-op once the database is open');
        assert.strictEqual(outcome?.success, true);
        if (outcome?.success) {
          assert.strictEqual(outcome.data.selectedTable, 'orders');
          assert.strictEqual(outcome.data.data.rowCount, 3);
          // Stats are lazy now: rows never carry them (see handleGetStats below).
          assert.strictEqual('stats' in outcome.data.data, false);
          // The full table list is preserved regardless of which one is selected.
          assert.strictEqual(outcome.data.tables.length, 3);
        }
      } finally {
        document.dispose();
      }
    });

    it('falls back to the first table when asked for one that does not exist', async () => {
      const { provider, document } = await openDocumentWithHandle('multi-table.db');
      try {
        const outcome = provider.handleSelectTable(document, 'nope');
        assert.strictEqual(outcome?.success, true);
        if (outcome?.success) {
          assert.strictEqual(outcome.data.selectedTable, 'customer_totals');
        }
      } finally {
        document.dispose();
      }
    });

    it('is a no-op returning undefined when the database is not open yet', () => {
      const provider = new SqliteEditorProvider({
        extensionPath: process.cwd(),
      } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri('multi-table.db'));
      const outcome = provider.handleSelectTable(document, 'orders');
      assert.strictEqual(outcome, undefined);
    });

    describe('handleGetStats (lazy column statistics)', () => {
      it('computes stats for the requested table, echoing its name', async () => {
        const { provider, document } = await openDocumentWithHandle('multi-table.db');
        try {
          const payload = await provider.handleGetStats(document, 'orders');
          assert.strictEqual(payload?.table, 'orders');
          assert.strictEqual(payload?.stats?.columns.length, 3);
          assert.strictEqual(payload?.stats?.columns[2].max, '42');
        } finally {
          document.dispose();
        }
      });

      it('works for a view too', async () => {
        const { provider, document } = await openDocumentWithHandle('multi-table.db');
        try {
          const payload = await provider.handleGetStats(document, 'customer_totals');
          assert.strictEqual(payload?.stats?.columns.length, 2);
        } finally {
          document.dispose();
        }
      });

      it('answers an unknown table with a payload that has no stats, rather than throwing', async () => {
        const { provider, document } = await openDocumentWithHandle('multi-table.db');
        try {
          assert.deepStrictEqual(await provider.handleGetStats(document, 'nope'), { table: 'nope', stats: undefined });
          assert.deepStrictEqual(await provider.handleGetStats(document), { table: undefined, stats: undefined });
        } finally {
          document.dispose();
        }
      });

      it('is a no-op returning undefined when the database is not open yet', async () => {
        const provider = new SqliteEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
        const document = provider.openCustomDocument(fixtureUri('multi-table.db'));
        assert.strictEqual(await provider.handleGetStats(document, 'orders'), undefined);
      });
    });
  });

  describe('handleFilter (whole-table filtering, no webview involved)', () => {
    async function openDocumentWithHandle(name: string) {
      const provider = new SqliteEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const uri = fixtureUri(name);
      const document = provider.openCustomDocument(uri);
      const opened = await openSqliteDatabase(await vscode.workspace.fs.readFile(uri));
      assert.ok(!('error' in opened), `fixture ${name} should open cleanly`);
      if (!('error' in opened)) {
        document.handle = opened;
      }
      return { provider, document };
    }

    const request = (seq: number, table: string | undefined, ...filters: Array<{ column: number; text: string }>) => ({
      type: 'filter' as const,
      seq,
      ...(table !== undefined && { table }),
      filters,
    });

    it('filters the requested table, echoing seq and table', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        const payload = await provider.handleFilter(document, request(3, 'items', { column: 2, text: 'rome' }));
        assert.ok(payload && payload.rows);
        assert.strictEqual(payload.seq, 3);
        assert.strictEqual(payload.table, 'items');
        assert.strictEqual(payload.matchCount, 2);
        assert.deepStrictEqual(idsOf(payload.rows), [1, 4]);
      } finally {
        document.dispose();
      }
    });

    it('answers invalid filter text with errors and runs nothing', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        const payload = await provider.handleFilter(document, request(2, 'items', { column: 3, text: '<=' }));
        assert.strictEqual(payload?.errors?.[0].column, 3);
        assert.ok(!payload?.rows);
      } finally {
        document.dispose();
      }
    });

    it('sends no reply when the filters were cleared', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        assert.strictEqual(await provider.handleFilter(document, request(2, 'items')), undefined);
        assert.strictEqual(await provider.handleFilter(document, request(3, 'items', { column: 1, text: '' })), undefined);
      } finally {
        document.dispose();
      }
    });

    it('sorts the requested table when only a sort is asked for, and with a filter', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        const sorted = await provider.handleFilter(document, { ...request(1, 'items'), sort: { column: 2, dir: 'desc' } });
        assert.strictEqual(sorted?.table, 'items');
        assert.deepStrictEqual(idsOf(sorted?.rows ?? []), [4, 1, 2, 3, 7, 6, 5]);
        assert.strictEqual(sorted?.matchCount, 7);
        const both = await provider.handleFilter(document, {
          ...request(2, 'items', { column: 2, text: '!rome' }),
          sort: { column: 2, dir: 'asc' },
        });
        assert.deepStrictEqual(idsOf(both?.rows ?? []), [6, 7, 3, 2, 5]);
        assert.strictEqual(both?.matchCount, 5);
      } finally {
        document.dispose();
      }
    });

    it('fails cleanly for an unknown table, or none at all', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        const unknown = await provider.handleFilter(document, request(1, 'nope', { column: 0, text: '1' }));
        assert.deepStrictEqual(unknown, { seq: 1, table: 'nope', failedReason: FILTER_UNKNOWN_TABLE_REASON });
        const missing = await provider.handleFilter(document, request(2, undefined, { column: 0, text: '1' }));
        assert.deepStrictEqual(missing, { seq: 2, failedReason: FILTER_UNKNOWN_TABLE_REASON });
      } finally {
        document.dispose();
      }
    });

    it('drops a request that a newer one overtook while it was queued', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        const [stale, fresh] = await Promise.all([
          provider.handleFilter(document, request(1, 'items', { column: 2, text: 'rome' })),
          provider.handleFilter(document, request(2, 'items', { column: 2, text: 'oslo' })),
        ]);
        assert.strictEqual(stale, undefined);
        assert.strictEqual(fresh?.seq, 2);
        assert.deepStrictEqual(idsOf(fresh?.rows ?? []), [3]);
      } finally {
        document.dispose();
      }
    });

    it('is a no-op returning undefined when the database is not open yet', async () => {
      const provider = new SqliteEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri('filter.db'));
      assert.strictEqual(await provider.handleFilter(document, request(1, 'items', { column: 0, text: '1' })), undefined);
    });
  });

  describe('SQL box (no webview involved)', function () {
    // The first request starts the worker thread and reads the file into it.
    this.timeout(30000);

    async function openDocumentWithHandle(name: string) {
      const provider = new SqliteEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const uri = fixtureUri(name);
      const document = provider.openCustomDocument(uri);
      const opened = await openSqliteDatabase(await vscode.workspace.fs.readFile(uri));
      assert.ok(!('error' in opened), `fixture ${name} should open cleanly`);
      if (!('error' in opened)) {
        document.handle = opened;
      }
      return { provider, document };
    }

    const run = (seq: number, sql: string) => ({ type: 'run-query' as const, seq, sql });

    it('offers the SQL box on a file with tables, with the starting query of the table shown', async () => {
      const outcome = await openSqliteAndAwaitOutcome('multi-table.db');
      assert.ok(outcome.success);
      if (outcome.success) {
        assert.deepStrictEqual(outcome.data.capabilities, { refresh: true, query: true, erd: true });
        assert.strictEqual(outcome.data.querySuggestion, `select * from ${outcome.data.selectedTable} limit 5`);
        assert.match(outcome.data.queryNote ?? '', /copy of the file/);
      }
    });

    it('does not offer it on a file without tables', async () => {
      const outcome = await openSqliteAndAwaitOutcome('no-tables.db');
      assert.ok(outcome.success);
      if (outcome.success) {
        assert.deepStrictEqual(outcome.data.capabilities, { refresh: true });
      }
    });

    it('runs a query, then serves its statistics and filter, and drops it on close', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        const payload = await provider.handleRunQuery(document, run(5, 'select id, name, city from items order by id'));
        assert.ok(payload && payload.data, JSON.stringify(payload));
        assert.strictEqual(payload.seq, 5);
        assert.strictEqual(payload.result, 5);
        assert.strictEqual(payload.data.rowCount, 7);

        const stats = await provider.handleGetStats(document, undefined, 5);
        assert.strictEqual(stats?.result, 5);
        assert.strictEqual(stats?.stats?.columns.length, 3);

        const filtered = await provider.handleFilter(document, {
          type: 'filter',
          seq: 1,
          result: 5,
          filters: [{ column: 2, text: 'rome' }],
        });
        assert.strictEqual(filtered?.result, 5);
        assert.deepStrictEqual(idsOf(filtered?.rows ?? []), [1, 4]);

        await provider.handleCloseResult(document, 5);
        assert.strictEqual((await provider.handleGetStats(document, undefined, 5))?.stats, undefined);
        const gone = await provider.handleFilter(document, { type: 'filter', seq: 2, result: 5, filters: [{ column: 2, text: 'rome' }] });
        assert.match(gone?.failedReason ?? '', /no longer available/);
      } finally {
        document.dispose();
      }
    });

    it('answers a query error as text and refuses a writer', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        assert.match((await provider.handleRunQuery(document, run(1, 'select * from nope')))?.error ?? '', /no such table/);
        assert.match((await provider.handleRunQuery(document, run(2, 'delete from items')))?.error ?? '', /DELETE statement/);
        const ok = await provider.handleRunQuery(document, run(3, 'select count(*) from items'));
        assert.deepStrictEqual(ok?.data?.rows, [['7']]);
      } finally {
        document.dispose();
      }
    });

    it('stops a query that never ends when it is cancelled, and works again', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        await provider.handleRunQuery(document, run(1, 'select 1'));
        const endless = 'with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c';
        const running = provider.handleRunQuery(document, run(2, endless));
        setTimeout(() => provider.handleCancelQuery(document, 2), 300);
        const cancelled = await running;
        assert.strictEqual(cancelled?.cancelled, true);
        const again = await provider.handleRunQuery(document, run(3, 'select 7 as seven'));
        assert.deepStrictEqual(again?.data?.rows, [['7']]);
      } finally {
        document.dispose();
      }
    });

    it('a newer run stops the older one, which answers cancelled', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.db');
      try {
        await provider.handleRunQuery(document, run(1, 'select 1'));
        const endless = 'with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c';
        const older = provider.handleRunQuery(document, run(2, endless));
        await new Promise((resolve) => setTimeout(resolve, 200));
        const newer = await provider.handleRunQuery(document, run(3, 'select 3 as three'));
        assert.deepStrictEqual(newer?.data?.rows, [['3']]);
        assert.strictEqual((await older)?.cancelled, true);
      } finally {
        document.dispose();
      }
    });

    it('a table pick drops the result', async () => {
      const { provider, document } = await openDocumentWithHandle('multi-table.db');
      try {
        const payload = await provider.handleRunQuery(document, run(1, 'select * from orders'));
        assert.strictEqual(payload?.result, 1);
        provider.handleSelectTable(document, 'customers');
        // The drop is queued behind nothing: a request for the result right after sees it gone.
        const stats = await provider.handleGetStats(document, undefined, 1);
        assert.strictEqual(stats?.stats, undefined);
      } finally {
        document.dispose();
      }
    });

    it('answers the completion catalog', async () => {
      const { provider, document } = await openDocumentWithHandle('multi-table.db');
      try {
        const reply = await provider.handleGetCatalog(document, { type: 'get-catalog', seq: 4 });
        assert.strictEqual(reply.seq, 4);
        assert.deepStrictEqual(reply.catalog?.tables.map((t) => t.name), ['customer_totals', 'customers', 'orders']);
      } finally {
        document.dispose();
      }
    });

    it('answers the ER diagram, with a box for a parent table the file lacks', async () => {
      const { provider, document } = await openDocumentWithHandle('erd.db');
      try {
        const payload = provider.handleGetErd(document, { type: 'get-erd', seq: 3 });
        assert.strictEqual(payload.seq, 3);
        assert.strictEqual(payload.error, undefined);
        assert.strictEqual(payload.layout!.nodes.length, 9);
        assert.ok(payload.layout!.nodes.some((n) => n.type === 'missing' && n.label === 'coupons'));
        assert.ok(payload.relationships!.some((r) => r.text === 'orders(customer_id) → customers(id)'));
        assert.deepStrictEqual(payload.tables.map((t) => t.name).includes('?missing:coupons'), false);
      } finally {
        document.dispose();
      }
    });

    it('answers that the file is not open when there is no database', async () => {
      const provider = new SqliteEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const gone = provider.openCustomDocument(fixtureUri('erd.db'));
      assert.match(provider.handleGetErd(gone, { type: 'get-erd', seq: 1 }).error ?? '', /not open/);
      const document = provider.openCustomDocument(fixtureUri('multi-table.db'));
      assert.match((await provider.handleRunQuery(document, run(1, 'select 1')))?.error ?? '', /not open/);
      assert.match((await provider.handleGetCatalog(document, { type: 'get-catalog', seq: 1 })).error ?? '', /not open/);
    });
  });
});

describe('SqliteEditorProvider re-read (no webview involved)', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-sqlite-reload-'));
    file = path.join(dir, 'app.db');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const copy = (name: string, to = file) => fs.copyFileSync(path.join(fixturesDir, name), to);
  const touch = () => fs.utimesSync(file, new Date(), new Date(Date.now() + 60_000));

  async function open() {
    const provider = new SqliteEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
    const document = provider.openCustomDocument(vscode.Uri.file(file));
    const first = await provider.loadInitial(document);
    return { provider, document, first };
  }

  it('closes the handle it replaces when the same document is loaded again', async () => {
    copy('simple.db');
    const { provider, document } = await open();
    try {
      const first = document.handle!;
      assert.ok((await provider.loadInitial(document)).success);
      assert.notStrictEqual(document.handle, first);
      assert.throws(() => first.db.exec('SELECT 1'), /closed/i);
      assert.ok(document.handle!.db.exec('SELECT 1'));
    } finally {
      document.dispose();
    }
  });

  const rowsOf = (outcome: MultiTableParseOutcome | undefined): number => {
    assert.ok(outcome?.success && !outcome.unchanged, JSON.stringify(outcome));
    return outcome.data.data.totalRowCount ?? outcome.data.data.rowCount;
  };

  it('does not read an unchanged file again', async () => {
    copy('multi-table.db');
    const { provider, document } = await open();
    try {
      const old = document.handle;
      const outcome = await provider.handleReload(document);
      assert.ok(outcome?.success && outcome.unchanged);
      assert.strictEqual(document.handle, old);
    } finally {
      document.dispose();
    }
  });

  it('follows changes that are only in the -wal, and their checkpoint', async () => {
    copy('wal.db');
    const { provider, document, first } = await open();
    try {
      copy('wal.db-wal', `${file}-wal`);
      const logged = await provider.handleReload(document);
      assert.ok(rowsOf(logged) > rowsOf(first), 'the log holds more rows');
      if (logged?.success && first.success) {
        assert.strictEqual(logged.data.reload?.previousRowCount, rowsOf(first));
      }

      const applied = resolveSqliteWal(fs.readFileSync(file), { wal: fs.readFileSync(`${file}-wal`) }).bytes;
      fs.writeFileSync(file, applied);
      fs.rmSync(`${file}-wal`);
      assert.strictEqual(rowsOf(await provider.handleReload(document)), rowsOf(logged));
    } finally {
      document.dispose();
    }
  });

  it('keeps the selected table', async () => {
    copy('multi-table.db');
    const { provider, document, first } = await open();
    try {
      assert.ok(first.success);
      const other = first.success ? first.data.tables[1].name : '';
      provider.handleSelectTable(document, other);
      touch();
      const outcome = await provider.handleReload(document);
      assert.ok(outcome?.success && outcome.data.selectedTable === other);
    } finally {
      document.dispose();
    }
  });

  it('keeps what is on screen when the new file cannot be opened', async () => {
    copy('multi-table.db');
    const { provider, document } = await open();
    try {
      const old = document.handle;
      for (const content of ['', 'not a database, but long enough to be looked at']) {
        fs.writeFileSync(file, content);
        assert.strictEqual((await provider.handleReload(document))?.success, false);
        assert.strictEqual(document.handle, old);
      }
      copy('duckdb-content.db');
      const other = await provider.reloadWithRetry(document);
      assert.ok(other && !other.success);
      assert.match(other.errors[0].message, /Reopen/);
    } finally {
      document.dispose();
    }
  });

  it('does not take rows from a file with a rollback journal in progress', async () => {
    copy('multi-table.db');
    const { provider, document } = await open();
    try {
      const old = document.handle;
      fs.writeFileSync(`${file}-journal`, Buffer.from('d9d505f920a163d7', 'hex'));
      touch();
      assert.strictEqual((await provider.handleReload(document))?.success, false);
      assert.strictEqual(document.handle, old);
      fs.rmSync(`${file}-journal`);
      assert.strictEqual((await provider.handleReload(document))?.success, true);
    } finally {
      document.dispose();
    }
  });

  it('lets the SQL box see the new rows, and a query already running finish', async () => {
    copy('wal.db');
    const { provider, document, first } = await open();
    try {
      const table = first.success ? first.data.selectedTable : '';
      const count = (seq: number) =>
        provider.handleRunQuery(document, { type: 'run-query', seq, sql: `select count(*) from ${table}` });
      const before = Number((await count(1))?.data?.rows[0][0]);

      const running = count(2);
      copy('wal.db-wal', `${file}-wal`);
      assert.ok((await provider.handleReload(document))?.success);
      assert.strictEqual(Number((await running)?.data?.rows[0][0]), before);
      assert.ok(Number((await count(3))?.data?.rows[0][0]) > before);
    } finally {
      document.dispose();
    }
  });
});
