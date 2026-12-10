import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import type { TablasApi } from '../../src/extension';
import { ParquetEditorProvider, type ParquetParseOutcome } from '../../src/parquetEditorProvider';
import { statsHooks } from '../../src/columnStats';
import { FILTER_FAILED_REASON } from '../../src/filter';
import { idsOf } from '../unit/filterCases';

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
 * Opens a fixture through the real `tablas.parquetViewer` custom editor and
 * waits for `onDidPostParquetData` — i.e. for the extension host to
 * actually finish the ready-handshake and post `parquet-data` to the
 * webview. Just awaiting `vscode.openWith` isn't enough:
 * `resolveCustomEditor`'s `onDidReceiveMessage` handler is async and
 * unawaited, so a broken handshake wouldn't make `openWith`'s promise
 * reject.
 */
/** Documents a test opened by hand (their DuckDB engine stays open until disposed). */
const openedDocuments: Array<{ dispose(): void }> = [];

function providerAndDocument(name: string) {
  const provider = new ParquetEditorProvider({ extensionPath: process.cwd() } as vscode.ExtensionContext);
  const document = provider.openCustomDocument(fixtureUri(name));
  openedDocuments.push(document);
  return { provider, document };
}

function openParquetAndAwaitOutcome(name: string): Promise<ParquetParseOutcome> {
  const api = getApi();
  return new Promise<ParquetParseOutcome>((resolve, reject) => {
    const subscription = api.onDidPostParquetData((outcome) => {
      subscription.dispose();
      resolve(outcome);
    });
    vscode.commands
      .executeCommand('vscode.openWith', fixtureUri(name), 'tablas.parquetViewer')
      .then(undefined, (err) => {
        subscription.dispose();
        reject(err);
      });
  });
}

describe('ParquetEditorProvider Integration', () => {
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
    for (const document of openedDocuments.splice(0)) {
      document.dispose();
    }
  });

  it('tablas.parquetViewer opens a Parquet file', async () => {
    await openParquetAndAwaitOutcome('simple.parquet');
    assert.ok(
      vscode.window.tabGroups.all.some((group) =>
        group.tabs.some((tab) => tab.label.includes('simple.parquet'))
      ),
      'simple.parquet should be open in a tab'
    );
  });

  it('posts parsed parquet-data for simple.parquet', async () => {
    const outcome = await openParquetAndAwaitOutcome('simple.parquet');
    assert.strictEqual(outcome.success, true, 'Parsing simple.parquet should succeed');
    if (outcome.success) {
      assert.strictEqual(outcome.data.rowCount, 3);
      assert.strictEqual(outcome.data.columnCount, 4);
    }
  });

  it('posts parsed parquet-data for empty.parquet', async () => {
    const outcome = await openParquetAndAwaitOutcome('empty.parquet');
    assert.strictEqual(outcome.success, true, 'Parsing empty.parquet should succeed');
    if (outcome.success) {
      assert.strictEqual(outcome.data.rowCount, 0);
      assert.ok(outcome.data.columnCount > 0, 'empty.parquet should still expose its schema');
    }
  });

  it('posts parsed parquet-data for nulls.parquet', async () => {
    const outcome = await openParquetAndAwaitOutcome('nulls.parquet');
    assert.strictEqual(outcome.success, true, 'Parsing nulls.parquet should succeed');
    if (outcome.success) {
      assert.ok(outcome.data.rowCount > 0, 'nulls.parquet should parse at least one row');
    }
  });

  it('posts a failed outcome for a corrupt file, through the real handshake', async () => {
    const outcome = await openParquetAndAwaitOutcome('corrupt.parquet');
    assert.strictEqual(outcome.success, false, 'Parsing corrupt.parquet should fail cleanly');
  });

  it('opens a gzip-compressed file (DuckDB reads every Parquet codec)', async () => {
    const outcome = await openParquetAndAwaitOutcome('unsupported-codec.parquet');
    assert.ok(outcome.success, 'a gzip-compressed file opens');
    if (outcome.success) {
      assert.strictEqual(outcome.data.rowCount, 3);
    }
  });

  it('shows each value as DuckDB prints it: exact decimals, nanoseconds, NULL apart from empty', async () => {
    const outcome = await openParquetAndAwaitOutcome('fidelity.parquet');
    assert.ok(outcome.success);
    if (outcome.success) {
      assert.deepStrictEqual(outcome.data.rows[0].slice(2, 4), ['0.3', '1234567890.0123456789']);
      assert.strictEqual(outcome.data.rows[0][9], '2024-01-02 03:04:05.123456789');
      assert.deepStrictEqual(outcome.data.rows[1].slice(1, 4), ['', '0.0', null]);
    }
  });

  describe('handleGetStats (lazy column statistics, no webview involved)', () => {
    /** These cases fail on purpose; keep the expected warning out of the test output. */
    async function quietly<T>(fn: () => Promise<T>): Promise<T> {
      const original = statsHooks.log;
      statsHooks.log = () => undefined;
      try {
        return await fn();
      } finally {
        statsHooks.log = original;
      }
    }

    it('computes whole-file stats through the engine', async () => {
      const { provider, document } = providerAndDocument('stats.parquet');
      const payload = await provider.handleGetStats(document);
      assert.strictEqual(payload.table, undefined);
      assert.strictEqual(payload.stats?.columns.length, 10);
      assert.strictEqual(payload.stats?.columns[0].max, '5');
    });

    it('answers a corrupt file with no stats instead of throwing', async () => {
      const { provider, document } = providerAndDocument('corrupt.parquet');
      assert.deepStrictEqual(await quietly(() => provider.handleGetStats(document)), { stats: undefined });
    });

    it('answers an unreadable file with no stats instead of throwing', async () => {
      const { provider, document } = providerAndDocument('does-not-exist.parquet');
      assert.deepStrictEqual(await quietly(() => provider.handleGetStats(document)), { stats: undefined });
    });
  });

  describe('handleFilter (whole-file filtering, no webview involved)', () => {
    const request = (seq: number, ...filters: Array<{ column: number; text: string }>) => ({
      type: 'filter' as const,
      seq,
      filters,
    });

    /** These cases fail on purpose; keep the expected warning out of the test output. */
    async function quietly<T>(fn: () => Promise<T>): Promise<T> {
      const original = statsHooks.log;
      statsHooks.log = () => undefined;
      try {
        return await fn();
      } finally {
        statsHooks.log = original;
      }
    }

    it('filters the whole file, echoing seq and no table', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      const payload = await provider.handleFilter(document, request(4, { column: 2, text: 'rome' }));
      assert.ok(payload && payload.rows);
      assert.strictEqual(payload.seq, 4);
      assert.ok(!('table' in payload));
      assert.strictEqual(payload.matchCount, 2);
      assert.deepStrictEqual(idsOf(payload.rows), [1, 4]);
    });

    it('ANDs filters across columns', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      const payload = await provider.handleFilter(
        document,
        request(1, { column: 2, text: 'rome' }, { column: 3, text: '>9' })
      );
      assert.deepStrictEqual(idsOf(payload?.rows ?? []), [1]);
    });

    it('answers invalid filter text with errors and runs nothing', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      const payload = await provider.handleFilter(document, request(2, { column: 3, text: '>' }));
      assert.strictEqual(payload?.seq, 2);
      assert.strictEqual(payload?.errors?.[0].column, 3);
      assert.ok(!payload?.rows);
    });

    it('treats blank filter boxes as cleared', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      await provider.handleFilter(document, request(1, { column: 2, text: 'rome' }));
      assert.strictEqual(await provider.handleFilter(document, request(2, { column: 2, text: '  ' })), undefined);
    });

    it('drops a request that a newer one overtook while it waited on the file', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      const [stale, fresh] = await Promise.all([
        provider.handleFilter(document, request(1, { column: 2, text: 'rome' })),
        provider.handleFilter(document, request(2, { column: 2, text: 'oslo' })),
      ]);
      assert.strictEqual(stale, undefined);
      assert.strictEqual(fresh?.seq, 2);
      assert.deepStrictEqual(idsOf(fresh?.rows ?? []), [3]);
    });

    it('refuses a filter on a column the file does not have', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      const payload = await provider.handleFilter(document, request(1, { column: 99, text: 'x' }));
      assert.ok(payload?.failedReason);
      assert.ok(!payload?.rows);
    });

    it('answers an unreadable file with a failed filter instead of throwing', async () => {
      const { provider, document } = providerAndDocument('does-not-exist.parquet');
      const payload = await quietly(() => provider.handleFilter(document, request(1, { column: 0, text: 'x' })));
      assert.deepStrictEqual(payload, { seq: 1, failedReason: FILTER_FAILED_REASON });
    });

    it('sorts the whole file through its engine, alone or with a filter', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      const sorted = await provider.handleFilter(document, { ...request(1), sort: { column: 6, dir: 'asc' } });
      assert.deepStrictEqual(idsOf(sorted?.rows ?? []), [6, 2, 1, 4, 3, 7, 5]);
      assert.strictEqual(sorted?.matchCount, 7);
      const both = await provider.handleFilter(document, { ...request(2, { column: 3, text: '>=10' }), sort: { column: 1, dir: 'desc' } });
      assert.deepStrictEqual(idsOf(both?.rows ?? []), [3, 6, 1]);
      assert.strictEqual(both?.matchCount, 3);
    });

    it('says a sort-only failure is a sort failure', async () => {
      const { provider, document } = providerAndDocument('does-not-exist.parquet');
      const payload = await quietly(() => provider.handleFilter(document, { ...request(1), sort: { column: 0, dir: 'asc' } }));
      assert.deepStrictEqual(payload, { seq: 1, failedReason: 'Sorting failed for this table.' });
    });
  });

  describe('SQL over the file (DuckDB, no webview involved)', () => {
    it('tells the webview the box is available and starts on the file\'s view', async () => {
      const outcome = await openParquetAndAwaitOutcome('filter.parquet');
      assert.ok(outcome.success);
      if (outcome.success) {
        assert.deepStrictEqual(outcome.capabilities, { query: true });
        assert.strictEqual(outcome.querySuggestion, 'select * from filter limit 5');
        assert.strictEqual(outcome.queryNote, undefined);
      }
    });

    it('lists the file\'s view and its columns for completion, and leaves a result\'s table out', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      try {
        await provider.handleRunQuery(document, { type: 'run-query', seq: 2, sql: 'select * from filter' });
        const payload = await provider.handleGetCatalog(document, { type: 'get-catalog', seq: 9 });
        assert.strictEqual(payload.seq, 9);
        assert.strictEqual(payload.error, undefined);
        const tables = payload.catalog!.tables;
        assert.deepStrictEqual(tables.map((t) => [t.schema, t.name, t.type]), [['main', 'filter', 'view']]);
        assert.deepStrictEqual(tables[0].columns.map((c) => c.name).slice(0, 3), ['id', 'name', 'city']);
        assert.ok(payload.catalog!.functions.includes('sum'));
      } finally {
        document.dispose();
      }
    });

    it('runs a query, and serves statistics and filters of its result by result seq', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      try {
        const payload = await provider.handleRunQuery(document, {
          type: 'run-query',
          seq: 4,
          sql: 'select * from filter order by id',
        });
        assert.strictEqual(payload?.seq, 4);
        assert.strictEqual(payload?.result, 4);
        assert.strictEqual(payload?.data?.rowCount, 7);

        const stats = await provider.handleGetStats(document, 4);
        assert.strictEqual(stats.result, 4);
        assert.strictEqual(stats.table, undefined);
        assert.strictEqual(stats.stats?.columns[0].type, 'integer');

        const filtered = await provider.handleFilter(document, {
          type: 'filter',
          seq: 1,
          result: 4,
          filters: [{ column: 2, text: 'rome' }],
        });
        assert.strictEqual(filtered?.result, 4);
        assert.deepStrictEqual(idsOf(filtered?.rows ?? []), [1, 4]);

        await provider.handleCloseResult(document, 4);
        const gone = await provider.handleFilter(document, {
          type: 'filter',
          seq: 2,
          result: 4,
          filters: [{ column: 2, text: 'rome' }],
        });
        assert.match(gone?.failedReason ?? '', /no longer available/);
      } finally {
        document.dispose();
      }
    });

    it('leaves the file\'s own statistics and filters on their usual path', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      try {
        await provider.handleRunQuery(document, { type: 'run-query', seq: 1, sql: 'select 1' });
        const stats = await provider.handleGetStats(document);
        assert.strictEqual(stats.result, undefined);
        assert.strictEqual(stats.stats?.columns.length, 8);
        const filtered = await provider.handleFilter(document, {
          type: 'filter',
          seq: 3,
          filters: [{ column: 2, text: 'rome' }],
        });
        assert.strictEqual(filtered?.result, undefined);
        assert.deepStrictEqual(idsOf(filtered?.rows ?? []), [1, 4]);
      } finally {
        document.dispose();
      }
    });

    it('refuses a statement that writes', async () => {
      const { provider, document } = providerAndDocument('filter.parquet');
      try {
        const payload = await provider.handleRunQuery(document, {
          type: 'run-query',
          seq: 1,
          sql: "COPY (SELECT 1) TO '/tmp/tablas-never.csv'",
        });
        assert.match(payload?.error ?? '', /^Only read queries can be run here/);
      } finally {
        document.dispose();
      }
    });

    it('answers with an error, not a crash, for a file DuckDB cannot read', async () => {
      const { provider, document } = providerAndDocument('corrupt.parquet');
      try {
        const payload = await provider.handleRunQuery(document, { type: 'run-query', seq: 1, sql: 'select 1' });
        assert.match(payload?.error ?? '', /Could not read the file with DuckDB/);
      } finally {
        document.dispose();
      }
    });
  });
});
