import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteQueryEngine } from '../../src/sqliteQueryEngine';
import { sqliteQueryLimits } from '../../src/sqliteQuery';
import { QUERY_CANCELLED_MESSAGE, RESULT_GONE_REASON } from '../../src/queryMessage';
import { resolveFilters } from '../../src/filter';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');
const ENDLESS = 'with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c';

describe('SqliteQueryEngine (a real worker thread)', function () {
  // A first worker compiles the sources through ts-node.
  this.timeout(60000);

  let scratch: string;
  let workerPath: string;
  let engine: SqliteQueryEngine;
  let loads: number;

  before(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-worker-test-'));
    // The worker is TypeScript here: a one-line script that registers ts-node and loads it, in the
    // same way for the plain ts-node run and for the compiled one (no `dist/` needed).
    workerPath = path.join(scratch, 'worker.js');
    const source = path.join(process.cwd(), 'src', 'sqliteQueryWorker.ts');
    fs.writeFileSync(
      workerPath,
      `require(${JSON.stringify(require.resolve('ts-node/register'))}); require(${JSON.stringify(source)});`
    );
  });

  after(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  beforeEach(() => {
    loads = 0;
    engine = new SqliteQueryEngine({
      workerPath,
      loadBytes: async () => {
        loads++;
        return new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'filter.db')));
      },
    });
  });

  afterEach(() => {
    engine.dispose();
    sqliteQueryLimits.timeoutMs = 30_000;
  });

  it('starts nothing until a request needs it', async () => {
    await engine.dropResult();
    assert.strictEqual(loads, 0);
  });

  it('runs a query and serves its statistics, filter, sort and drop', async () => {
    const outcome = await engine.run('select id, name, city, qty from items order by id', 100, 1);
    assert.ok(outcome && !('error' in outcome), JSON.stringify(outcome));
    assert.deepStrictEqual(outcome.data.headers, ['id', 'name', 'city', 'qty']);
    assert.strictEqual(outcome.data.rowCount, 7);
    assert.strictEqual(outcome.result, 1);

    const stats = await engine.resultStats(1);
    assert.strictEqual(stats?.columns.length, 4);

    const resolved = resolveFilters([{ column: 2, text: 'rome' }]);
    assert.ok('specs' in resolved);
    const filtered = await engine.resultFilter(1, resolved.specs, 100);
    assert.ok('rows' in filtered);
    assert.deepStrictEqual(filtered.rows.map((row) => row[0]), ['1', '4']);

    const sorted = await engine.resultFilter(1, [], 100, { column: 0, dir: 'desc' });
    assert.ok('rows' in sorted);
    assert.strictEqual(sorted.rows[0][0], '7');

    await engine.dropResult(1);
    assert.strictEqual(await engine.resultStats(1), undefined);
    assert.deepStrictEqual(await engine.resultFilter(1, [], 100), { failedReason: RESULT_GONE_REASON });
  });

  it('answers the catalog', async () => {
    const catalog = await engine.catalog();
    assert.deepStrictEqual(
      catalog.tables.map((t) => t.name),
      ['dup_names', 'items']
    );
    assert.ok(catalog.functions.length > 50);
  });

  it('reports a query error as text and keeps working', async () => {
    const failed = await engine.run('select * from nope', 10, 1);
    assert.ok(failed && 'error' in failed);
    assert.match(failed.error, /no such table: nope/);
    const refused = await engine.run('delete from items', 10, 2);
    assert.ok(refused && 'error' in refused);
    assert.match(refused.error, /DELETE statement/);
    const ok = await engine.run('select 1 as one', 10, 3);
    assert.ok(ok && !('error' in ok));
  });

  it('never starts a run that a newer one overtook', async () => {
    const outcome = await engine.run('select 1', 10, 1, { shouldRun: () => false });
    assert.strictEqual(outcome, undefined);
    assert.strictEqual(loads, 0);
  });

  it('cancels a query that never ends, and works again afterwards without the old result', async () => {
    const kept = await engine.run('select id from items', 10, 1);
    assert.ok(kept && !('error' in kept));
    const controller = new AbortController();
    const running = engine.run(ENDLESS, 10, 2, { signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const cancelled = await running;
    assert.deepStrictEqual(cancelled, { error: QUERY_CANCELLED_MESSAGE, cancelled: true });

    // The worker was ended, so the file is read again by a fresh one and the earlier result is gone.
    assert.strictEqual(await engine.resultStats(1), undefined);
    const again = await engine.run('select count(*) as n from items', 10, 3);
    assert.ok(again && !('error' in again));
    assert.deepStrictEqual(again.data.rows, [['7']]);
    assert.strictEqual(loads, 1, 'the bytes are read once, not on every respawn');
  });

  it('never starts a run that was already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await engine.run('select 1', 10, 1, { signal: controller.signal });
    assert.deepStrictEqual(outcome, { error: QUERY_CANCELLED_MESSAGE, cancelled: true });
    assert.strictEqual(loads, 0);
  });

  it('stops a query that outlives the time limit', async () => {
    // Opening the file takes a moment (ts-node compiles the worker), so warm it up first.
    await engine.run('select 1', 10, 1);
    sqliteQueryLimits.timeoutMs = 400;
    const outcome = await engine.run(ENDLESS, 10, 2);
    assert.ok(outcome && 'error' in outcome);
    assert.match(outcome.error, /The query was stopped after 0\.4 s/);
    assert.strictEqual(outcome.cancelled, undefined);
    sqliteQueryLimits.timeoutMs = 30_000;
    const again = await engine.run('select 2 as two', 10, 3);
    assert.ok(again && !('error' in again));
  });

  it('answers a request that waited behind the cancelled one once the engine is back', async () => {
    await engine.run('select 1', 10, 1);
    const controller = new AbortController();
    const slow = engine.run(ENDLESS, 10, 2, { signal: controller.signal });
    const next = engine.run('select 42 as answer', 10, 3);
    setTimeout(() => controller.abort(), 200);
    assert.ok((await slow) !== undefined);
    const outcome = await next;
    assert.ok(outcome && !('error' in outcome));
    assert.deepStrictEqual(outcome.data.rows, [['42']]);
  });

  it('starts no worker for an engine disposed while the file was being read', async () => {
    let release: () => void = () => undefined;
    const slow = new SqliteQueryEngine({
      workerPath,
      loadBytes: () =>
        new Promise<Uint8Array>((resolve) => {
          release = () => resolve(new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'filter.db'))));
        }),
    });
    const running = slow.run('select 1', 10, 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    slow.dispose();
    release();
    assert.deepStrictEqual(await running, { error: QUERY_CANCELLED_MESSAGE, cancelled: true });
    assert.strictEqual((slow as unknown as { worker?: unknown }).worker, undefined);
  });

  it('keeps no worker when the file cannot be opened, and reads it again on the next request', async () => {
    let reads = 0;
    const broken = new SqliteQueryEngine({
      workerPath,
      loadBytes: async () => {
        reads++;
        return new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'corrupt.db')));
      },
    });
    try {
      for (let i = 1; i <= 2; i++) {
        const outcome = await broken.run('select 1', 10, i);
        assert.ok(outcome && 'error' in outcome);
        assert.strictEqual((broken as unknown as { worker?: unknown }).worker, undefined);
      }
      assert.strictEqual(reads, 2);
    } finally {
      broken.dispose();
    }
  });

  it('answers cancelled once disposed', async () => {
    engine.dispose();
    const outcome = await engine.run('select 1', 10, 1);
    assert.deepStrictEqual(outcome, { error: QUERY_CANCELLED_MESSAGE, cancelled: true });
  });
});
