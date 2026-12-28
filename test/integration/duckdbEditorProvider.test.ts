import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { TablasApi } from '../../src/extension';
import type { MultiTableParseOutcome } from '../../src/tableData';
import { DuckdbDocument, DuckdbEditorProvider, revealLimits } from '../../src/duckdbEditorProvider';
import { DuckDBInstance } from '@duckdb/node-api';
import { openDuckdbDatabase, queryLimits, runExclusive } from '../../src/duckdbParser';
import { idsOf } from '../unit/filterCases';
import { FILTER_UNKNOWN_TABLE_REASON } from '../../src/filter';
import { QUERY_CANCELLED_MESSAGE, QUERY_UNAVAILABLE_MESSAGE } from '../../src/queryMessage';
import { reloadRetry } from '../../src/reloadScheduler';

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
 * Opens a fixture through the real `tablas.duckdbViewer` custom editor and
 * waits for `onDidPostDuckdbData` — i.e. for the extension host to
 * actually finish the ready-handshake and post `duckdb-data` to the
 * webview. Just awaiting `vscode.openWith` isn't enough:
 * `resolveCustomEditor`'s `onDidReceiveMessage` handler is async and
 * unawaited, so a broken handshake wouldn't make `openWith`'s promise
 * reject.
 */
function openDuckdbAndAwaitOutcome(name: string): Promise<MultiTableParseOutcome> {
  const api = getApi();
  return new Promise<MultiTableParseOutcome>((resolve, reject) => {
    const subscription = api.onDidPostDuckdbData((outcome) => {
      subscription.dispose();
      resolve(outcome);
    });
    vscode.commands
      .executeCommand('vscode.openWith', fixtureUri(name), 'tablas.duckdbViewer')
      .then(undefined, (err) => {
        subscription.dispose();
        reject(err);
      });
  });
}

describe('DuckdbEditorProvider Integration', () => {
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

  it('tablas.duckdbViewer opens a DuckDB file', async () => {
    await openDuckdbAndAwaitOutcome('simple.duckdb');
    assert.ok(
      vscode.window.tabGroups.all.some((group) =>
        group.tabs.some((tab) => tab.label.includes('simple.duckdb'))
      ),
      'simple.duckdb should be open in a tab'
    );
  });

  it('posts parsed duckdb-data for simple.duckdb, selecting its one table', async () => {
    const outcome = await openDuckdbAndAwaitOutcome('simple.duckdb');
    assert.strictEqual(outcome.success, true, 'Parsing simple.duckdb should succeed');
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.tables, [{ name: 'people', type: 'table', approxRows: 3 }]);
      assert.strictEqual(outcome.data.selectedTable, 'people');
      assert.strictEqual(outcome.data.data.rowCount, 3);
    }
  });

  it('posts parsed duckdb-data for multi-table.duckdb, listing every table and view', async () => {
    const outcome = await openDuckdbAndAwaitOutcome('multi-table.duckdb');
    assert.strictEqual(outcome.success, true, 'Parsing multi-table.duckdb should succeed');
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.tables, [
        { name: 'customer_totals', type: 'view' },
        { name: 'customers', type: 'table', approxRows: 2 },
        { name: 'orders', type: 'table', approxRows: 3 },
      ]);
    }
  });

  it('posts parsed duckdb-data for empty.duckdb', async () => {
    const outcome = await openDuckdbAndAwaitOutcome('empty.duckdb');
    assert.strictEqual(outcome.success, true, 'Parsing empty.duckdb should succeed');
    if (outcome.success) {
      assert.strictEqual(outcome.data.data.rowCount, 0);
      assert.ok(outcome.data.data.columnCount > 0, 'empty.duckdb should still expose its schema');
    }
  });

  it('posts a success outcome with no tables for no-tables.duckdb', async () => {
    const outcome = await openDuckdbAndAwaitOutcome('no-tables.duckdb');
    assert.strictEqual(outcome.success, true, 'Opening no-tables.duckdb should succeed');
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.tables, []);
    }
  });

  it('posts a failed outcome for a corrupt file, through the real handshake', async () => {
    const outcome = await openDuckdbAndAwaitOutcome('corrupt.duckdb');
    assert.strictEqual(outcome.success, false, 'Parsing corrupt.duckdb should fail cleanly');
  });

  /**
   * The table-switch round trip (webview table picker choice -> `select-table`
   * message -> host response) can't be driven end-to-end from test code --
   * see sqliteEditorProvider.test.ts's identical comment. The host-side
   * switch logic is exercised directly here instead, via
   * `DuckdbEditorProvider.handleSelectTable` -- the same method
   * `resolveCustomEditor`'s message listener calls in production -- bypassing
   * the webview entirely.
   */
  describe('handleSelectTable (host-side table switch, no webview involved)', () => {
    async function openDocumentWithHandle(name: string) {
      const provider = new DuckdbEditorProvider({
        extensionPath: process.cwd(),
      } as vscode.ExtensionContext);
      const uri = fixtureUri(name);
      const document = provider.openCustomDocument(uri);
      const bytes = await vscode.workspace.fs.readFile(uri);
      const opened = await openDuckdbDatabase(bytes);
      assert.ok(!('error' in opened), `fixture ${name} should open cleanly`);
      if (!('error' in opened)) {
        document.handle = opened;
      }
      return { provider, document };
    }

    it('re-queries the already-open database for a different table', async () => {
      const { provider, document } = await openDocumentWithHandle('multi-table.duckdb');
      try {
        const outcome = await provider.handleSelectTable(document, 'orders');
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

    it('publishes only the newest of two quick switches, so the host and the webview end on the same table', async () => {
      const { provider, document } = await openDocumentWithHandle('multi-table.duckdb');
      try {
        const older = provider.handleSelectTable(document, 'customers');
        const newer = provider.handleSelectTable(document, 'orders');
        assert.strictEqual(await older, undefined, 'a switch that a newer one overtook publishes nothing');
        const outcome = await newer;
        assert.ok(outcome?.success && outcome.data.selectedTable === 'orders');
        assert.strictEqual(document.selectedTable, 'orders');
      } finally {
        document.dispose();
      }
    });

    it('falls back to the first table when asked for one that does not exist', async () => {
      const { provider, document } = await openDocumentWithHandle('multi-table.duckdb');
      try {
        const outcome = await provider.handleSelectTable(document, 'nope');
        assert.strictEqual(outcome?.success, true);
        if (outcome?.success) {
          assert.strictEqual(outcome.data.selectedTable, 'customer_totals');
        }
      } finally {
        document.dispose();
      }
    });

    it('is a no-op returning undefined when the database is not open yet', async () => {
      const provider = new DuckdbEditorProvider({
        extensionPath: process.cwd(),
      } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      const outcome = await provider.handleSelectTable(document, 'orders');
      assert.strictEqual(outcome, undefined);
    });

    describe('handleGetStats (lazy column statistics)', () => {
      it('computes stats for the requested table, echoing its name', async () => {
        const { provider, document } = await openDocumentWithHandle('multi-table.duckdb');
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
        const { provider, document } = await openDocumentWithHandle('multi-table.duckdb');
        try {
          const payload = await provider.handleGetStats(document, 'customer_totals');
          assert.strictEqual(payload?.stats?.columns.length, 2);
        } finally {
          document.dispose();
        }
      });

      it('answers a table switch and a stats request issued together without either failing', async () => {
        const { provider, document } = await openDocumentWithHandle('multi-table.duckdb');
        try {
          const [outcome, payload] = await Promise.all([
            provider.handleSelectTable(document, 'customers'),
            provider.handleGetStats(document, 'orders'),
          ]);
          assert.strictEqual(outcome?.success, true);
          assert.strictEqual(payload?.stats?.columns.length, 3);
        } finally {
          document.dispose();
        }
      });

      it('answers an unknown table with a payload that has no stats, rather than throwing', async () => {
        const { provider, document } = await openDocumentWithHandle('multi-table.duckdb');
        try {
          assert.deepStrictEqual(await provider.handleGetStats(document, 'nope'), { table: 'nope', stats: undefined });
          assert.deepStrictEqual(await provider.handleGetStats(document), { table: undefined, stats: undefined });
        } finally {
          document.dispose();
        }
      });

      it('is a no-op returning undefined when the database is not open yet', async () => {
        const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
        const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
        assert.strictEqual(await provider.handleGetStats(document, 'orders'), undefined);
      });
    });
  });

  describe('handleFilter (whole-table filtering, no webview involved)', () => {
    async function openDocumentWithHandle(name: string) {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const uri = fixtureUri(name);
      const document = provider.openCustomDocument(uri);
      const opened = await openDuckdbDatabase(await vscode.workspace.fs.readFile(uri));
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
      const { provider, document } = await openDocumentWithHandle('filter.duckdb');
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
      const { provider, document } = await openDocumentWithHandle('filter.duckdb');
      try {
        const payload = await provider.handleFilter(document, request(2, 'items', { column: 3, text: '<=' }));
        assert.strictEqual(payload?.errors?.[0].column, 3);
        assert.ok(!payload?.rows);
      } finally {
        document.dispose();
      }
    });

    it('sends no reply when the filters were cleared', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.duckdb');
      try {
        assert.strictEqual(await provider.handleFilter(document, request(2, 'items')), undefined);
        assert.strictEqual(await provider.handleFilter(document, request(3, 'items', { column: 1, text: '' })), undefined);
      } finally {
        document.dispose();
      }
    });

    it('sorts the requested table when only a sort is asked for, and with a filter', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.duckdb');
      try {
        const sorted = await provider.handleFilter(document, { ...request(1, 'items'), sort: { column: 7, dir: 'desc' } });
        assert.strictEqual(sorted?.table, 'items');
        assert.deepStrictEqual(idsOf(sorted?.rows ?? []), [7, 3, 1, 4, 2, 6, 5]);
        assert.strictEqual(sorted?.matchCount, 7);
        const both = await provider.handleFilter(document, {
          ...request(2, 'items', { column: 2, text: 'rome' }),
          sort: { column: 4, dir: 'desc' },
        });
        assert.deepStrictEqual(idsOf(both?.rows ?? []), [4, 1]);
        const unknown = await provider.handleFilter(document, { ...request(3, 'nope'), sort: { column: 0, dir: 'asc' } });
        assert.deepStrictEqual(unknown, { seq: 3, table: 'nope', failedReason: 'This table is not available to sort.' });
      } finally {
        document.dispose();
      }
    });

    it('fails cleanly for an unknown table, or none at all', async () => {
      const { provider, document } = await openDocumentWithHandle('filter.duckdb');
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
      const { provider, document } = await openDocumentWithHandle('filter.duckdb');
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
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri('filter.duckdb'));
      assert.strictEqual(await provider.handleFilter(document, request(1, 'items', { column: 0, text: '1' })), undefined);
    });
  });
  /**
   * The last table shown per file is kept in `workspaceState`. The provider is
   * built with a stub memento here; `loadInitial` is what the ready-handshake
   * calls on first open.
   */
  describe('remembering the last table', () => {
    function stubContext(initial: Record<string, string> = {}) {
      const store = new Map<string, string>(Object.entries(initial));
      const context = {
        extensionPath: process.cwd(),
        workspaceState: {
          get: <T>(key: string) => store.get(key) as T | undefined,
          update: async (key: string, value: string) => {
            store.set(key, value);
          },
        },
      } as unknown as vscode.ExtensionContext;
      return { store, context };
    }
    const keyFor = (name: string) => `tablas.lastTable:${fixtureUri(name).toString()}`;

    it('stores the table after a successful switch', async () => {
      const { store, context } = stubContext();
      const provider = new DuckdbEditorProvider(context);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      try {
        await provider.loadInitial(document);
        assert.strictEqual(store.size, 0, 'the default first table is not a choice, so nothing is stored');
        await provider.handleSelectTable(document, 'orders');
        assert.strictEqual(store.get(keyFor('multi-table.duckdb')), 'orders');
      } finally {
        document.dispose();
      }
    });

    it('closes the database when the tab closes at the very end of the load', async () => {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      (provider as unknown as { unchangedStamp: () => Promise<undefined> }).unchangedStamp = async () => {
        document.dispose();
        return undefined;
      };
      const outcome = await provider.loadInitial(document);
      assert.strictEqual(outcome.success, false);
      assert.strictEqual(document.handle, undefined, 'a handle nobody can close must not be kept');
    });

    it('closes the handle it replaces when the same document is loaded again', async () => {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      try {
        await provider.loadInitial(document);
        const first = document.handle!;
        await provider.loadInitial(document);
        assert.notStrictEqual(document.handle, first);
        // Closed behind whatever was queued on it.
        await runExclusive(first, async () => undefined);
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(fs.existsSync(first.tempFilePath!), false, 'its temp copy is gone');
        assert.strictEqual((await provider.handleSelectTable(document, 'orders'))?.success, true);
      } finally {
        document.dispose();
      }
    });

    it('closes the handle when the panel was disposed while the file was loading', async () => {
      const { context } = stubContext({});
      const provider = new DuckdbEditorProvider(context);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      const loading = provider.loadInitial(document);
      document.dispose(); // the tab closes before the read finishes
      const outcome = await loading;
      assert.strictEqual(outcome.success, false);
      assert.strictEqual(document.handle, undefined, 'a handle nobody can close must not be kept');
    });

    it('opens on the remembered table', async () => {
      const { context } = stubContext({ [keyFor('multi-table.duckdb')]: 'orders' });
      const provider = new DuckdbEditorProvider(context);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      try {
        const outcome = await provider.loadInitial(document);
        assert.strictEqual(outcome.success && outcome.data.selectedTable, 'orders');
      } finally {
        document.dispose();
      }
    });

    it('falls back to the first table when the remembered one no longer exists', async () => {
      const { context } = stubContext({ [keyFor('multi-table.duckdb')]: 'dropped_by_a_rebuild' });
      const provider = new DuckdbEditorProvider(context);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      try {
        const outcome = await provider.loadInitial(document);
        assert.strictEqual(outcome.success && outcome.data.selectedTable, 'customer_totals');
      } finally {
        document.dispose();
      }
    });

    it('remembers a table in another schema by its qualified name, and never stores an unreadable one', async () => {
      const { store, context } = stubContext();
      const provider = new DuckdbEditorProvider(context);
      const document = provider.openCustomDocument(fixtureUri('schemas.duckdb'));
      try {
        await provider.loadInitial(document);
        await provider.handleSelectTable(document, 'main_staging.orders');
        assert.strictEqual(store.get(keyFor('schemas.duckdb')), 'main_staging.orders');
        // A name that is not listed falls back to the first table; that is not the user's choice either way,
        // but what was actually shown (raw_events) is what gets remembered.
        await provider.handleSelectTable(document, 'nope');
        assert.strictEqual(store.get(keyFor('schemas.duckdb')), 'raw_events');
      } finally {
        document.dispose();
      }
    });

    it('works without a workspace state (a provider built with a bare context)', async () => {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      try {
        await provider.loadInitial(document);
        assert.strictEqual((await provider.handleSelectTable(document, 'orders'))?.success, true);
      } finally {
        document.dispose();
      }
    });
  });

  /** The SQL box: `handleRunQuery` is what the webview's `run-query` message ends up calling. */
  describe('handleRunQuery (read-only SQL, no webview involved)', () => {
    function stubContext() {
      const store = new Map<string, string | undefined>();
      const context = {
        extensionPath: process.cwd(),
        workspaceState: {
          get: <T>(key: string) => store.get(key) as T | undefined,
          update: async (key: string, value: string | undefined) => {
            store.set(key, value);
          },
        },
      } as unknown as vscode.ExtensionContext;
      return { store, context };
    }
    const queryKey = (name: string) => `tablas.lastQuery:${fixtureUri(name).toString()}`;

    async function open(name: string, context?: vscode.ExtensionContext) {
      const provider = new DuckdbEditorProvider(context ?? ({ extensionPath: process.cwd() } as vscode.ExtensionContext));
      const document = provider.openCustomDocument(fixtureUri(name));
      const outcome = await provider.loadInitial(document);
      return { provider, document, outcome };
    }

    it('answers with the rows, echoing seq', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        const payload = await provider.handleRunQuery(document, {
          type: 'run-query',
          seq: 7,
          sql: 'SELECT name FROM customers ORDER BY id',
        });
        assert.strictEqual(payload?.seq, 7);
        assert.deepStrictEqual(payload?.data?.rows, [['Acme'], ['Globex']]);
        assert.strictEqual(payload?.truncated, false);
        assert.strictEqual(payload?.error, undefined);
      } finally {
        document.dispose();
      }
    });

    it('answers a refused or invalid query with the error text', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        const copy = await provider.handleRunQuery(document, { type: 'run-query', seq: 1, sql: "COPY (SELECT 1) TO '/tmp/tablas-never.csv'" });
        assert.match(copy?.error ?? '', /^Only read queries can be run here/);
        assert.strictEqual(copy?.data, undefined);
        const bad = await provider.handleRunQuery(document, { type: 'run-query', seq: 2, sql: 'SELEC 1' });
        assert.match(bad?.error ?? '', /syntax error/);
        // and the connection is still good for the next table read
        assert.strictEqual((await provider.handleSelectTable(document, 'orders'))?.success, true);
      } finally {
        document.dispose();
      }
    });

    it('caps the rows at tablas.maxRows', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      const config = vscode.workspace.getConfiguration('tablas');
      try {
        await config.update('maxRows', 2, vscode.ConfigurationTarget.Global);
        const payload = await provider.handleRunQuery(document, { type: 'run-query', seq: 1, sql: 'SELECT range FROM range(50)' });
        assert.strictEqual(payload?.data?.rowCount, 2);
        assert.strictEqual(payload?.truncated, true);
      } finally {
        await config.update('maxRows', undefined, vscode.ConfigurationTarget.Global);
        document.dispose();
      }
    });

    it('keeps the result as a table that stats and filters answer for, by result seq', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        const payload = await provider.handleRunQuery(document, {
          type: 'run-query',
          seq: 11,
          sql: 'SELECT id, name FROM customers ORDER BY id',
        });
        assert.strictEqual(payload?.result, 11);
        assert.strictEqual(payload?.materializedRows, 2);
        assert.strictEqual(payload?.capped, undefined);

        const stats = await provider.handleGetStats(document, undefined, 11);
        assert.strictEqual(stats?.result, 11);
        assert.strictEqual(stats?.table, undefined);
        assert.deepStrictEqual(stats?.stats?.columns.map((c) => c.nativeType), ['INTEGER', 'VARCHAR']);

        const filtered = await provider.handleFilter(document, {
          type: 'filter',
          seq: 1,
          result: 11,
          filters: [{ column: 1, text: 'glob' }],
        });
        assert.strictEqual(filtered?.result, 11);
        assert.deepStrictEqual(filtered?.rows, [['2', 'Globex']]);
        assert.strictEqual(filtered?.matchCount, 1);
      } finally {
        document.dispose();
      }
    });

    it('drops the result when it is closed, replaced or a table is picked; asks to run again', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        const run = (seq: number) => provider.handleRunQuery(document, { type: 'run-query', seq, sql: 'SELECT id FROM customers' });
        const filter = (seq: number, result: number) =>
          provider.handleFilter(document, { type: 'filter', seq, result, filters: [{ column: 0, text: '1' }] });

        await run(1);
        await provider.handleCloseResult(document, 1);
        assert.match((await filter(1, 1))?.failedReason ?? '', /no longer available/);
        assert.strictEqual((await provider.handleGetStats(document, undefined, 1))?.stats, undefined);

        await run(2);
        await run(3);
        assert.match((await filter(2, 2))?.failedReason ?? '', /no longer available/, 'a newer run replaced it');
        assert.strictEqual((await filter(3, 3))?.matchCount, 1);

        await provider.handleCloseResult(document, 2); // an older close must not drop the newer result
        assert.strictEqual((await filter(4, 3))?.matchCount, 1);

        await provider.handleSelectTable(document, 'orders');
        assert.match((await filter(5, 3))?.failedReason ?? '', /no longer available/, 'picking a table leaves the result');
      } finally {
        document.dispose();
      }
    });

    it('does not keep a result across a reload: the new handle starts without one', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        await provider.handleRunQuery(document, { type: 'run-query', seq: 5, sql: 'SELECT id FROM customers' });
        const old = document.handle;
        document.loadedStamp = undefined; // as for a file that changed
        const reloaded = await provider.handleReload(document);
        assert.strictEqual(reloaded?.success, true);
        assert.notStrictEqual(document.handle, old);
        const gone = await provider.handleFilter(document, {
          type: 'filter',
          seq: 1,
          result: 5,
          filters: [{ column: 0, text: '1' }],
        });
        assert.match(gone?.failedReason ?? '', /no longer available/);
      } finally {
        document.dispose();
      }
    });

    it('drops a request that a newer one overtook, and answers an error before the database is open', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        const first = provider.handleRunQuery(document, { type: 'run-query', seq: 1, sql: 'SELECT 1' });
        const second = provider.handleRunQuery(document, { type: 'run-query', seq: 2, sql: 'SELECT 2 AS two' });
        assert.strictEqual(await first, undefined, 'the older request must not run');
        assert.deepStrictEqual((await second)?.data?.rows, [['2']]);
      } finally {
        document.dispose();
      }
      // Not silence: the box would say "Running…" for ever.
      const closed = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const unopened = closed.openCustomDocument(fixtureUri('multi-table.duckdb'));
      assert.deepStrictEqual(await closed.handleRunQuery(unopened, { type: 'run-query', seq: 1, sql: 'SELECT 1' }), {
        seq: 1,
        error: QUERY_UNAVAILABLE_MESSAGE,
      });
    });

    describe('cancelling', () => {
      const SLOW = 'SELECT count(*) FROM range(100000000000) a, range(1000) b';
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      it('stops the run named by the cancel, and leaves another run alone', async () => {
        const { provider, document } = await open('multi-table.duckdb');
        try {
          const running = provider.handleRunQuery(document, { type: 'run-query', seq: 3, sql: SLOW });
          await sleep(50);
          provider.handleCancelQuery(document, 2); // not this run
          provider.handleCancelQuery(document, 3);
          assert.deepStrictEqual(await running, { seq: 3, error: QUERY_CANCELLED_MESSAGE, cancelled: true });
          assert.strictEqual(document.queryRun, undefined);
          const next = await provider.handleRunQuery(document, { type: 'run-query', seq: 4, sql: 'SELECT 4 AS x' });
          assert.deepStrictEqual(next?.data?.rows, [['4']]);
        } finally {
          document.dispose();
        }
      });

      it('a table pick stops a running query instead of waiting behind it', async () => {
        const { provider, document } = await open('multi-table.duckdb');
        try {
          const running = provider.handleRunQuery(document, { type: 'run-query', seq: 1, sql: SLOW });
          await sleep(50);
          const started = Date.now();
          const picked = await provider.handleSelectTable(document, 'orders');
          assert.ok(Date.now() - started < 5000, 'well before the query\'s 30 s limit');
          assert.strictEqual(picked?.success && picked.data.selectedTable, 'orders');
          assert.strictEqual((await running)?.cancelled, true);
        } finally {
          document.dispose();
        }
      });

      it('a newer run stops the one still running', async () => {
        const { provider, document } = await open('multi-table.duckdb');
        try {
          const slow = provider.handleRunQuery(document, { type: 'run-query', seq: 1, sql: SLOW });
          await sleep(50);
          const started = Date.now();
          const next = await provider.handleRunQuery(document, { type: 'run-query', seq: 2, sql: 'SELECT 2 AS two' });
          assert.ok(Date.now() - started < 5000);
          assert.deepStrictEqual(next?.data?.rows, [['2']]);
          assert.strictEqual((await slow)?.cancelled, true);
        } finally {
          document.dispose();
        }
      });
    });

    it('offers a suggestion for the shown table and stores no query text', async () => {
      const { store, context } = stubContext();
      const first = await open('multi-table.duckdb', context);
      try {
        assert.ok(first.outcome.success);
        if (first.outcome.success) {
          assert.deepStrictEqual(first.outcome.data.capabilities, { refresh: true, query: true, erd: true });
          assert.strictEqual(first.outcome.data.querySuggestion, 'select * from customer_totals limit 5');
          assert.ok(!('lastQuery' in first.outcome.data), 'no remembered query is sent');
        }
        await first.provider.handleRunQuery(first.document, { type: 'run-query', seq: 1, sql: 'SELECT count(*) FROM orders' });
        assert.strictEqual(store.get(queryKey('multi-table.duckdb')), undefined, 'a run is not written to the workspace state');
      } finally {
        first.document.dispose();
      }
      const second = await open('multi-table.duckdb', context);
      try {
        assert.ok(second.outcome.success && !('lastQuery' in second.outcome.data));
        assert.ok(second.outcome.success && second.outcome.data.querySuggestion === 'select * from customer_totals limit 5');
      } finally {
        second.document.dispose();
      }
    });

    it('still refuses a text that is too long to run', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      const original = queryLimits.maxSqlLength;
      try {
        queryLimits.maxSqlLength = 20;
        const payload = await provider.handleRunQuery(document, {
          type: 'run-query',
          seq: 1,
          sql: 'SELECT * FROM orders WHERE 1 = 1',
        });
        assert.match(payload?.error ?? '', /too long/);
      } finally {
        queryLimits.maxSqlLength = original;
        document.dispose();
      }
    });

    it('refuses EXPLAIN ANALYZE of a write through the whole handler, and writes nothing', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-explain-'));
      const out = path.join(dir, 'out.csv');
      try {
        const payload = await provider.handleRunQuery(document, {
          type: 'run-query',
          seq: 1,
          sql: `EXPLAIN ANALYZE COPY (SELECT 1 AS a) TO '${out}'`,
        });
        assert.match(payload?.error ?? '', /^EXPLAIN ANALYZE runs the statement it explains/);
        assert.strictEqual(fs.existsSync(out), false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        document.dispose();
      }
    });

    it('suggests the schema-qualified name for a table outside main', async () => {
      const { provider, document } = await open('schemas.duckdb');
      try {
        const outcome = await provider.handleSelectTable(document, 'main_marts.orders');
        assert.ok(outcome?.success);
        if (outcome?.success) {
          assert.strictEqual(outcome.data.querySuggestion, 'select * from main_marts.orders limit 5');
        }
      } finally {
        document.dispose();
      }
    });

    it('does not offer queries before there is a database (a file still being created)', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-query-'));
      const target = path.join(dir, 'empty-so-far.duckdb');
      fs.writeFileSync(target, new Uint8Array(0));
      try {
        const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
        const document = provider.openCustomDocument(vscode.Uri.file(target));
        const outcome = await provider.loadInitial(document);
        assert.ok(outcome.success);
        if (outcome.success) {
          assert.deepStrictEqual(outcome.data.capabilities, { refresh: true, query: false, erd: false });
          assert.strictEqual(outcome.data.querySuggestion, undefined);
        }
        document.dispose();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('reads a view that names the file\'s own catalog, because the temp copy keeps the file name', async () => {
    // qualified-views.duckdb stores `warehouse.main.stg_invoice` in a view, like a dbt-duckdb file called warehouse.duckdb.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-catalog-'));
    const file = path.join(dir, 'warehouse.duckdb');
    fs.copyFileSync(path.join(fixturesDir, 'qualified-views.duckdb'), file);
    try {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(file));
      try {
        await provider.loadInitial(document);
        const switched = await provider.handleSelectTable(document, 'stg_invoice_line');
        assert.ok(switched?.success);
        if (switched?.success) {
          assert.strictEqual(switched.data.tableError, undefined);
          assert.strictEqual(switched.data.data.rowCount, 2);
        }
        // A refresh opens a new copy, which must keep the name too.
        const reloaded = await provider.handleReload(document);
        assert.ok(reloaded?.success && reloaded.data.tableError === undefined && reloaded.data.data.rowCount === 2);
      } finally {
        document.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists tables in every schema through the real handshake', async () => {
    const outcome = await openDuckdbAndAwaitOutcome('schemas.duckdb');
    assert.strictEqual(outcome.success, true);
    if (outcome.success) {
      assert.deepStrictEqual(
        outcome.data.tables.map((t) => t.name),
        ['raw_events', 'main_marts.orders', 'main_staging.orders', 'main_staging.stg_events', 'my schema.odd "name"']
      );
    }
  });

  /** The ER diagram: `handleGetErd` is what the webview's `get-erd` message ends up calling. */
  describe('handleGetErd (the diagram, no webview involved)', () => {
    async function open(name: string) {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri(name));
      await provider.loadInitial(document);
      return { provider, document };
    }

    it('lays out the first schema with its foreign keys, echoing seq', async () => {
      const { provider, document } = await open('erd.duckdb');
      try {
        const payload = await provider.handleGetErd(document, { type: 'get-erd', seq: 8 });
        assert.strictEqual(payload.seq, 8);
        assert.strictEqual(payload.error, undefined);
        assert.deepStrictEqual(payload.schemas, ['main', 'hr']);
        assert.strictEqual(payload.layout!.nodes.length, 7);
        assert.deepStrictEqual(payload.relationships!.map((r) => r.text).sort(), [
          'customers(referred_by) → customers(id)',
          'order_lines(order_id) → orders(id)',
          'order_lines(sku, region) → products(sku, region)',
          'orders(customer_id) → customers(id)',
        ]);
      } finally {
        document.dispose();
      }
    });

    it('draws another schema, or one table and its neighbours', async () => {
      const { provider, document } = await open('erd.duckdb');
      try {
        const hr = await provider.handleGetErd(document, { type: 'get-erd', seq: 1, schema: 'hr' });
        assert.deepStrictEqual(hr.layout!.nodes.map((n) => n.name).sort(), ['hr.departments', 'hr.staff']);
        const around = await provider.handleGetErd(document, { type: 'get-erd', seq: 2, focus: 'orders', hops: 1 });
        assert.deepStrictEqual(around.layout!.nodes.map((n) => n.name).sort(), ['customers', 'order_lines', 'orders']);
      } finally {
        document.dispose();
      }
    });

    it('adds what the dbt project states about a file it built, as dotted relationships', async () => {
      // A project of its own, so the result does not depend on the workspace's dbt projects.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-dbterd-'));
      const fixtures = path.join(process.cwd(), 'test', 'fixtures');
      fs.cpSync(path.join(fixtures, 'dbt'), dir, { recursive: true });
      fs.copyFileSync(path.join(fixtures, 'schemas.duckdb'), path.join(dir, 'schemas.duckdb'));
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(path.join(dir, 'schemas.duckdb')));
      try {
        await provider.loadInitial(document);
        const payload = await provider.handleGetErd(document, { type: 'get-erd', seq: 1, schema: 'main_marts' });
        assert.deepStrictEqual(payload.relationships!.map((r) => r.text), [
          'orders(id) → main_staging.orders(id) (dbt relationships test)',
        ]);
        assert.ok(payload.mermaid!.includes('..o{'), payload.mermaid);
        assert.ok(payload.undeclaredNote);
      } finally {
        document.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('answers the error text when the file is not open', async () => {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const unopened = provider.openCustomDocument(fixtureUri('erd.duckdb'));
      assert.match((await provider.handleGetErd(unopened, { type: 'get-erd', seq: 1 })).error ?? '', /not open/);
    });
  });

  /** The SQL box's completion: `handleGetCatalog` is what the webview's `get-catalog` message ends up calling. */
  describe('handleGetCatalog (names for completion, no webview involved)', () => {
    async function open(name: string) {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(fixtureUri(name));
      await provider.loadInitial(document);
      return { provider, document };
    }
    const request = (seq: number) => ({ type: 'get-catalog' as const, seq });

    it('answers with the tables, views and their columns, echoing seq', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        const payload = await provider.handleGetCatalog(document, request(6));
        assert.strictEqual(payload.seq, 6);
        assert.strictEqual(payload.error, undefined);
        const tables = payload.catalog!.tables;
        assert.deepStrictEqual(
          tables.map((t) => `${t.name}:${t.type}:${t.columns.map((c) => c.name).join(',')}`),
          ['customer_totals:view:name,total', 'customers:table:id,name', 'orders:table:id,customer_id,total']
        );
        assert.ok(payload.catalog!.functions.includes('count'));
        assert.ok(payload.catalog!.tableFunctions.includes('read_csv'));
        assert.ok(payload.catalog!.keywords.includes('select'));
      } finally {
        document.dispose();
      }
    });

    it('qualifies what is outside main and quotes what needs it', async () => {
      const { provider, document } = await open('schemas.duckdb');
      try {
        const { catalog } = await provider.handleGetCatalog(document, request(1));
        const odd = catalog!.tables.find((t) => t.schema === 'my schema')!;
        assert.strictEqual(odd.schemaSql, '"my schema"');
        assert.strictEqual(odd.sql, '"odd ""name"""');
        assert.deepStrictEqual(catalog!.tables.map((t) => t.schema), ['main', 'main_marts', 'main_staging', 'main_staging', 'my schema']);
      } finally {
        document.dispose();
      }
    });

    it('does not list the table a query result is kept in', async () => {
      const { provider, document } = await open('multi-table.duckdb');
      try {
        await provider.handleRunQuery(document, { type: 'run-query', seq: 2, sql: 'SELECT * FROM customers' });
        const { catalog } = await provider.handleGetCatalog(document, request(3));
        assert.deepStrictEqual(catalog!.tables.map((t) => t.name), ['customer_totals', 'customers', 'orders']);
      } finally {
        document.dispose();
      }
    });

    it('answers the error text when the file is not open, so the popup never waits for ever', async () => {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const unopened = provider.openCustomDocument(fixtureUri('multi-table.duckdb'));
      assert.deepStrictEqual(await provider.handleGetCatalog(unopened, request(1)), { seq: 1, error: QUERY_UNAVAILABLE_MESSAGE });
    });
  });

  /**
   * Live refresh: `handleReload` is what the file watcher, the toolbar button and
   * `tablas.refresh` all end up calling. Tested directly for the same reason as
   * `handleSelectTable`: a webview can't be driven from test code.
   */
  describe('handleReload (re-read the file from disk, no webview involved)', () => {
    let workDir: string;
    let target: string;

    beforeEach(() => {
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-reload-'));
      target = path.join(workDir, 'warehouse.duckdb');
    });

    afterEach(() => {
      fs.rmSync(workDir, { recursive: true, force: true });
    });

    const copyFixture = (name: string) => fs.copyFileSync(path.join(fixturesDir, name), target);

    async function openTarget() {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(target));
      const opened = await openDuckdbDatabase(await vscode.workspace.fs.readFile(document.uri));
      assert.ok(!('error' in opened), 'the copied fixture should open cleanly');
      if (!('error' in opened)) {
        document.handle = opened;
      }
      return { provider, document };
    }

    async function waitUntil(condition: () => boolean, what: string): Promise<void> {
      for (let i = 0; i < 100 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(condition(), what);
    }

    it('does not read an unchanged file again when asked automatically', async () => {
      copyFixture('multi-table.duckdb');
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(target));
      try {
        await provider.loadInitial(document);
        const old = document.handle;
        const outcome = await provider.handleReload(document, { manual: false });
        assert.ok(outcome?.success && outcome.unchanged);
        assert.strictEqual(document.handle, old);

        fs.utimesSync(target, new Date(), new Date(Date.now() + 60_000));
        const changed = await provider.handleReload(document, { manual: false });
        assert.ok(changed?.success && !changed.unchanged && changed.data.reload);
        assert.notStrictEqual(document.handle, old);
      } finally {
        document.dispose();
      }
    });

    it('queries an unchanged file again when the user asks, so a view over outside files is current', async () => {
      const csv = path.join(workDir, 'outside.csv');
      fs.writeFileSync(csv, 'n\n1\n2\n');
      const instance = await DuckDBInstance.create(target);
      const connection = await instance.connect();
      await connection.run(`CREATE VIEW v AS SELECT * FROM read_csv('${csv.replace(/'/g, "''")}')`);
      connection.closeSync();
      instance.closeSync();
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(target));
      try {
        await provider.loadInitial(document);
        const old = document.handle;
        const before = await provider.handleGetStats(document, 'v');
        assert.strictEqual(before?.stats?.columns[0].max, '2');

        fs.writeFileSync(csv, 'n\n1\n2\n9\n');
        const outcome = await provider.handleReload(document);
        assert.ok(outcome?.success && outcome.data.reload, JSON.stringify(outcome));
        if (outcome?.success) {
          assert.strictEqual(outcome.data.data.rowCount, 3);
          assert.strictEqual(outcome.data.reload?.previousRowCount, 2);
        }
        assert.strictEqual(document.handle, old, 'the file was not opened again');
        assert.strictEqual((await provider.handleGetStats(document, 'v'))?.stats?.columns[0].max, '9');
      } finally {
        document.dispose();
      }
    });

    it('keeps the selected table, swaps the handle and closes the old one', async () => {
      copyFixture('multi-table.duckdb');
      const { provider, document } = await openTarget();
      try {
        await provider.handleSelectTable(document, 'orders');
        const old = document.handle!;
        const outcome = await provider.handleReload(document);
        assert.strictEqual(outcome?.success, true);
        if (outcome?.success) {
          assert.strictEqual(outcome.data.selectedTable, 'orders');
          assert.strictEqual(outcome.data.data.rowCount, 3);
          assert.strictEqual(outcome.data.reload?.previousRowCount, 3);
          assert.ok(!Number.isNaN(Date.parse(outcome.data.reload?.at ?? '')), 'reload.at is an ISO timestamp');
          assert.deepStrictEqual(outcome.data.capabilities, { refresh: true, query: true, erd: true });
        }
        assert.notStrictEqual(document.handle, old, 'a fresh handle replaces the old one');
        await waitUntil(() => !fs.existsSync(old.tempFilePath!), 'the old handle should be closed');
        assert.ok(fs.existsSync(document.handle!.tempFilePath!), 'the new handle stays open');
      } finally {
        document.dispose();
      }
    });

    it('gives the reloaded database its own catalog, so a rebuilt table shows up in completion', async () => {
      copyFixture('simple.duckdb');
      const { provider, document } = await openTarget();
      try {
        const before = await provider.handleGetCatalog(document, { type: 'get-catalog', seq: 1 });
        assert.deepStrictEqual(before.catalog!.tables.map((t) => t.name), ['people']);
        copyFixture('multi-table.duckdb');
        const outcome = await provider.handleReload(document);
        assert.strictEqual(outcome?.success, true);
        const after = await provider.handleGetCatalog(document, { type: 'get-catalog', seq: 2 });
        assert.deepStrictEqual(after.catalog!.tables.map((t) => t.name), ['customer_totals', 'customers', 'orders']);
      } finally {
        document.dispose();
      }
    });

    it('a table pick that waited behind a busy handle survives a reload swapping it meanwhile', async () => {
      copyFixture('multi-table.duckdb');
      const { provider, document } = await openTarget();
      try {
        const old = document.handle!;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const busy = runExclusive(old, () => gate); // a long stats scan or query on the old handle
        const pick = provider.handleSelectTable(document, 'orders'); // its list waits behind the scan
        const reloaded = await provider.handleReload(document); // swaps the handle, queues the old one's close
        assert.strictEqual(reloaded?.success, true);
        assert.notStrictEqual(document.handle, old);
        release();
        await busy;
        const outcome = await pick;
        assert.strictEqual(outcome?.success, true);
        if (outcome?.success) {
          assert.strictEqual(outcome.data.tableError, undefined, 'no "connection disconnected" on a healthy table');
          assert.strictEqual(outcome.data.selectedTable, 'orders');
          assert.strictEqual(outcome.data.data.rowCount, 3);
        }
      } finally {
        document.dispose();
      }
    });

    it('shows the new contents when the file changed, and falls back if the table vanished', async () => {
      copyFixture('multi-table.duckdb');
      const { provider, document } = await openTarget();
      try {
        await provider.handleSelectTable(document, 'orders');
        copyFixture('simple.duckdb'); // a different warehouse: only `people`
        const outcome = await provider.handleReload(document);
        assert.strictEqual(outcome?.success, true);
        if (outcome?.success) {
          assert.deepStrictEqual(outcome.data.tables, [{ name: 'people', type: 'table', approxRows: 3 }]);
          assert.strictEqual(outcome.data.selectedTable, 'people');
          assert.strictEqual(outcome.data.reload?.previousRowCount, undefined, 'a different table has no previous count');
        }
      } finally {
        document.dispose();
      }
    });

    it('keeps the old handle and view when the file is unreadable right now', async () => {
      copyFixture('multi-table.duckdb');
      const { provider, document } = await openTarget();
      try {
        const old = document.handle!;
        fs.copyFileSync(path.join(fixturesDir, 'corrupt.duckdb'), target);
        const corrupt = await provider.handleReload(document);
        assert.strictEqual(corrupt?.success, false);
        fs.writeFileSync(target, new Uint8Array(0));
        const empty = await provider.handleReload(document);
        assert.strictEqual(empty?.success, false);
        assert.match(empty?.success === false ? empty.errors[0].message : '', /empty/);
        assert.strictEqual(document.handle, old, 'the working handle must survive a failed reload');
        assert.ok(fs.existsSync(old.tempFilePath!));
        // ...and it still answers queries.
        const stillWorks = await provider.handleSelectTable(document, 'orders');
        assert.strictEqual(stillWorks?.success, true);
      } finally {
        document.dispose();
      }
    });

    it('is a no-op when the database is not open yet', async () => {
      copyFixture('multi-table.duckdb');
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(target));
      assert.strictEqual(await provider.handleReload(document), undefined);
    });

    describe('reloadWithRetry (a read that caught the file mid-write is tried again)', () => {
      let originalDelays: readonly number[];
      beforeEach(() => {
        originalDelays = reloadRetry.delaysMs;
        reloadRetry.delaysMs = [10, 10];
      });
      afterEach(() => {
        reloadRetry.delaysMs = originalDelays;
      });

      /** Counts `handleReload` calls and runs `after` once each one has read the file. */
      function countAttempts(provider: DuckdbEditorProvider, after: (attempt: number) => void = () => undefined) {
        const original = provider.handleReload.bind(provider);
        let attempts = 0;
        provider.handleReload = async (doc) => {
          const outcome = await original(doc);
          after(++attempts);
          return outcome;
        };
        return () => attempts;
      }

      it('tries again when the file changed while it was read, and shows the success', async () => {
        copyFixture('multi-table.duckdb');
        const { provider, document } = await openTarget();
        try {
          fs.copyFileSync(path.join(fixturesDir, 'corrupt.duckdb'), target); // the writer is mid-way
          const attempts = countAttempts(provider, (n) => {
            if (n === 1) {
              copyFixture('simple.duckdb'); // ...and finishes
            }
          });
          const outcome = await provider.reloadWithRetry(document);
          assert.strictEqual(outcome?.success, true);
          assert.strictEqual(attempts(), 2);
        } finally {
          document.dispose();
        }
      });

      it('does not read again a file that did not change: the failure is final', async () => {
        copyFixture('multi-table.duckdb');
        const { provider, document } = await openTarget();
        try {
          fs.copyFileSync(path.join(fixturesDir, 'corrupt.duckdb'), target);
          const attempts = countAttempts(provider);
          const outcome = await provider.reloadWithRetry(document);
          assert.strictEqual(outcome?.success, false);
          assert.strictEqual(attempts(), 1, 'no second full read and copy of an unchanged file');
        } finally {
          document.dispose();
        }
      });

      it('gives up at once, without a failure, when a newer refresh aborts the wait', async () => {
        reloadRetry.delaysMs = [60_000];
        copyFixture('multi-table.duckdb');
        const { provider, document } = await openTarget();
        try {
          fs.copyFileSync(path.join(fixturesDir, 'corrupt.duckdb'), target);
          countAttempts(provider, () => fs.appendFileSync(target, 'x')); // still being written
          const controller = new AbortController();
          const started = Date.now();
          const running = provider.reloadWithRetry(document, controller.signal);
          setTimeout(() => controller.abort(), 200);
          assert.strictEqual(await running, undefined);
          assert.ok(Date.now() - started < 10_000, 'not the full minute');
        } finally {
          document.dispose();
        }
      });
    });

    it('offers a refresh when the first load cannot open the file, or finds it empty', async () => {
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      fs.copyFileSync(path.join(fixturesDir, 'corrupt.duckdb'), target);
      const corruptDoc = provider.openCustomDocument(vscode.Uri.file(target));
      const corrupt = await provider.loadInitial(corruptDoc);
      assert.strictEqual(corrupt.success, false);
      assert.deepStrictEqual(corrupt.success === false && corrupt.capabilities, { refresh: true });

      fs.writeFileSync(target, new Uint8Array(0));
      const emptyDoc = provider.openCustomDocument(vscode.Uri.file(target));
      const empty = await provider.loadInitial(emptyDoc);
      assert.strictEqual(empty.success, true);
      assert.deepStrictEqual(empty.success && empty.data.capabilities, { refresh: true, query: false, erd: false });
    });

    it('does the first load when it had failed, e.g. a warehouse opened while dbt was still creating it', async () => {
      fs.writeFileSync(target, new Uint8Array(0));
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(target));
      document.initialLoadDone = true; // the first load ran and found nothing usable
      try {
        const stillEmpty = await provider.handleReload(document);
        assert.strictEqual(stillEmpty?.success, false);
        assert.strictEqual(document.handle, undefined);

        copyFixture('multi-table.duckdb'); // dbt finished
        const outcome = await provider.handleReload(document);
        assert.strictEqual(outcome?.success, true);
        assert.ok(document.handle, 'the reload becomes the first load');
        if (outcome?.success) {
          assert.strictEqual(outcome.data.tables.length, 3);
          assert.strictEqual(outcome.data.reload?.previousRowCount, undefined);
          assert.deepStrictEqual(outcome.data.capabilities, { refresh: true, query: true, erd: true });
        }
      } finally {
        document.dispose();
      }
    });

    it('keeps the old handle and view when the shown table cannot be read from the new file', async () => {
      // A view over a parquet file that disappears, as a rebuild can leave it for a moment.
      const parquetDir = path.join(workDir, 'sub');
      fs.mkdirSync(parquetDir);
      const instance = await DuckDBInstance.create(target);
      const connection = await instance.connect();
      try {
        await connection.run(`COPY (SELECT 1 AS id) TO '${path.join(parquetDir, 'x.parquet')}' (FORMAT parquet)`);
        await connection.run(`SET file_search_path = '${workDir}'`);
        await connection.run("CREATE VIEW v AS SELECT * FROM read_parquet('sub/*.parquet')");
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
      const provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
      const document = provider.openCustomDocument(vscode.Uri.file(target));
      const opened = await openDuckdbDatabase(await vscode.workspace.fs.readFile(document.uri), { searchDir: workDir });
      assert.ok(!('error' in opened));
      if ('error' in opened) {
        return;
      }
      document.handle = opened;
      document.initialLoadDone = true;
      try {
        const shown = await provider.handleSelectTable(document, 'v');
        assert.strictEqual(shown?.success, true);
        fs.rmSync(parquetDir, { recursive: true });

        const outcome = await provider.handleReload(document);
        assert.strictEqual(outcome?.success, false, 'a table that cannot be read is a failed reload, not a new view');
        assert.match(outcome?.success === false ? outcome.errors[0].message : '', /Could not read "v"/);
        assert.strictEqual(document.handle, opened, 'the working handle must survive');
        assert.ok(fs.existsSync(opened.tempFilePath!));
        assert.strictEqual(document.selectedTable, 'v');
      } finally {
        document.dispose();
      }
    });

    it('does not undo a table pick that lands while the reload is running', async () => {
      copyFixture('multi-table.duckdb');
      const { provider, document } = await openTarget();
      try {
        await provider.handleSelectTable(document, 'customers');
        const reload = provider.handleReload(document);
        await provider.handleSelectTable(document, 'orders');
        const outcome = await reload;
        assert.strictEqual(outcome?.success, true);
        assert.strictEqual(document.selectedTable, 'orders', 'the host must not go back to the table the user left');
        // A reload payload that arrives after the pick shows the picked table's rows.
        if (outcome?.success && outcome.data.selectedTable === 'orders') {
          assert.strictEqual(outcome.data.data.rowCount, 3);
        }
      } finally {
        document.dispose();
      }
    });

    it('opens the remembered table, not the first one, when the reload is the first load', async () => {
      fs.writeFileSync(target, new Uint8Array(0)); // dbt still creating the file
      const remembered = `tablas.lastTable:${vscode.Uri.file(target).toString()}`;
      const context = {
        extensionPath: process.cwd(),
        workspaceState: {
          get: <T>(key: string) => (key === remembered ? ('orders' as unknown as T) : undefined),
          update: async () => undefined,
        },
      } as unknown as vscode.ExtensionContext;
      const provider = new DuckdbEditorProvider(context);
      const document = provider.openCustomDocument(vscode.Uri.file(target));
      document.initialLoadDone = true;
      try {
        copyFixture('multi-table.duckdb');
        const outcome = await provider.handleReload(document);
        assert.strictEqual(outcome?.success && outcome.data.selectedTable, 'orders');
        assert.strictEqual(document.selectedTable, 'orders');
      } finally {
        document.dispose();
      }
    });

    it('does not leak a handle when the document is disposed while reloading', async () => {
      copyFixture('multi-table.duckdb');
      const { provider, document } = await openTarget();
      // Only copies of this test's file: the copy keeps the source's name, and a real panel in this
      // window (another test's) can open a temp copy of its own file at any moment.
      const tempCopies = () =>
        new Set(
          fs
            .readdirSync(os.tmpdir())
            .filter((f) => f.startsWith('tablas-db-') && fs.existsSync(path.join(os.tmpdir(), f, path.basename(target))))
        );
      const before = tempCopies();
      const pending = provider.handleReload(document);
      document.dispose();
      assert.strictEqual(await pending, undefined);
      const created = [...tempCopies()].filter((f) => !before.has(f));
      assert.deepStrictEqual(created, [], 'the reload must close the handle it opened for a disposed document');
    });
  });
});

/** A "Preview dbt model" request for a file whose panel has not loaded it yet. */
describe('DuckdbEditorProvider reveal before the first load', () => {
  const target = { schema: 'main', table: 'orders' };
  const uri = fixtureUri('multi-table.duckdb');
  const handshakeMs = revealLimits.handshakeMs;
  let disposePanel: () => void;
  let provider: DuckdbEditorProvider;
  let document: DuckdbDocument;

  beforeEach(async () => {
    provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
    document = provider.openCustomDocument(uri);
    const onDispose: (() => void)[] = [];
    disposePanel = () => onDispose.splice(0).forEach((listener) => listener());
    const panel = {
      webview: {
        cspSource: 'test',
        asWebviewUri: (file: vscode.Uri) => file,
        postMessage: async () => true,
        onDidReceiveMessage: () => ({ dispose: () => undefined }),
      },
      visible: true,
      reveal: () => undefined,
      onDidDispose: (listener: () => void) => onDispose.push(listener),
    } as unknown as vscode.WebviewPanel;
    await provider.resolveCustomEditor(document, panel);
  });

  afterEach(() => {
    revealLimits.handshakeMs = handshakeMs;
    disposePanel();
    document.dispose();
  });

  it('cancels a request that a newer one replaces', async () => {
    const first = provider.revealTable(uri, { schema: 'main', table: 'customer_totals' });
    const second = provider.revealTable(uri, target);
    assert.strictEqual(await first, 'cancelled');
    await provider.loadInitial(document);
    assert.strictEqual(await second, 'shown');
    assert.strictEqual(document.selectedTable, 'orders');
  });

  it('forgets the request when its panel is closed', async () => {
    const reveal = provider.revealTable(uri, target);
    disposePanel();
    assert.strictEqual(await reveal, 'cancelled');
    await provider.loadInitial(document);
    assert.strictEqual(document.selectedTable, 'customer_totals', 'a later open is not moved by it');
  });

  it('waits for a load that takes longer than the handshake limit', async () => {
    revealLimits.handshakeMs = 1;
    const reveal = provider.revealTable(uri, target);
    await provider.loadInitial(document);
    assert.strictEqual(await reveal, 'shown');
  });

  it('gives up on a panel that never starts loading', async () => {
    revealLimits.handshakeMs = 10;
    assert.strictEqual(await provider.revealTable(uri, target), 'unavailable');
  });
});

/** "Preview dbt model" requests for a panel that has loaded its file. */
describe('DuckdbEditorProvider reveal on a loaded panel', () => {
  const uri = fixtureUri('schemas.duckdb');
  const marts = { schema: 'main_marts', table: 'orders' };
  const staging = { schema: 'main_staging', table: 'orders' };
  let disposePanel: () => void;
  let provider: DuckdbEditorProvider;
  let document: DuckdbDocument;
  let shown: string[];

  beforeEach(async () => {
    provider = new DuckdbEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
    document = provider.openCustomDocument(uri);
    const onDispose: (() => void)[] = [];
    disposePanel = () => onDispose.splice(0).forEach((listener) => listener());
    let receive!: (message: unknown) => Promise<void>;
    shown = [];
    const panel = {
      webview: {
        cspSource: 'test',
        asWebviewUri: (file: vscode.Uri) => file,
        postMessage: async (message: { type: string; payload?: MultiTableParseOutcome }) => {
          if (message.type === 'duckdb-data' && message.payload?.success) {
            shown.push(message.payload.data.selectedTable);
          }
          return true;
        },
        onDidReceiveMessage: (listener: (message: unknown) => Promise<void>) => {
          receive = listener;
          return { dispose: () => undefined };
        },
      },
      visible: true,
      reveal: () => undefined,
      onDidDispose: (listener: () => void) => onDispose.push(listener),
    } as unknown as vscode.WebviewPanel;
    await provider.resolveCustomEditor(document, panel);
    await receive({ type: 'ready' });
  });

  afterEach(() => {
    disposePanel();
    document.dispose();
  });

  it('cancels, without an error, a request that a newer one overtook', async () => {
    const older = provider.revealTable(uri, marts);
    const newer = provider.revealTable(uri, staging);
    assert.deepStrictEqual(await Promise.all([older, newer]), ['cancelled', 'shown']);
    assert.strictEqual(shown.at(-1), 'main_staging.orders');
  });

  it('ends on the newer request when that one is the table already on screen', async () => {
    const older = provider.revealTable(uri, marts);
    const newer = provider.revealTable(uri, { schema: 'main', table: 'raw_events' });
    assert.deepStrictEqual(await Promise.all([older, newer]), ['cancelled', 'shown']);
    assert.strictEqual(document.selectedTable, 'raw_events');
    assert.strictEqual(shown.at(-1), 'raw_events');
  });

  it('cancels a request whose panel is closed while it loads', async () => {
    const reveal = provider.revealTable(uri, marts);
    disposePanel();
    assert.strictEqual(await reveal, 'cancelled');
  });
});
