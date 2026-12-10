import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { duckdbRunQuery, openDuckdbDatabase, type DuckdbHandle } from '../../src/duckdbParser';
import { isFileSqlError, openFileSqlEngine } from '../../src/fileSqlEngine';
import { catalogLimits, catalogPayload, duckdbCatalog } from '../../src/sqlCatalog';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

async function openDatabase(name: string): Promise<DuckdbHandle> {
  const opened = await openDuckdbDatabase(new Uint8Array(await fs.readFile(path.join(fixturesDir, name))), { fileName: name });
  if ('error' in opened) {
    throw new Error(`fixture ${name} failed to open: ${opened.error.message}`);
  }
  return opened;
}

describe('duckdbCatalog', () => {
  describe('of a database file (schemas.duckdb)', () => {
    let handle: DuckdbHandle;
    before(async () => { handle = await openDatabase('schemas.duckdb'); });
    after(() => handle.close());

    it('lists every table and view with its columns, main first, as the picker does', async () => {
      const { tables } = await duckdbCatalog(handle);
      assert.deepStrictEqual(
        tables.map((t) => `${t.schema}.${t.name}:${t.type}:${t.columns.map((c) => c.name).join(',')}`),
        [
          'main.raw_events:table:id,kind',
          'main_marts.orders:table:id,total',
          'main_staging.orders:table:id,status',
          'main_staging.stg_events:view:id,kind',
          'my schema.odd "name":table:v',
        ]
      );
    });

    it('carries the type of each column', async () => {
      const { tables } = await duckdbCatalog(handle);
      assert.deepStrictEqual(tables[1].columns.map((c) => c.type), ['INTEGER', 'DOUBLE']);
    });

    it('writes each name as SQL needs it: bare when plain, double-quoted (quotes doubled) when not', async () => {
      const { tables } = await duckdbCatalog(handle);
      const odd = tables[4];
      assert.strictEqual(odd.schemaSql, '"my schema"');
      assert.strictEqual(odd.sql, '"odd ""name"""');
      assert.strictEqual(tables[0].schemaSql, 'main');
      assert.strictEqual(tables[0].sql, 'raw_events');
    });

    it('has the engine\'s keywords', async () => {
      const { keywords } = await duckdbCatalog(handle);
      assert.ok(keywords.length > 100);
      for (const word of ['select', 'from', 'where', 'join', 'group', 'order']) {
        assert.ok(keywords.includes(word), word);
      }
    });

    it('has the functions callable by name, without operators, internal helpers or pragmas', async () => {
      const { functions, tableFunctions } = await duckdbCatalog(handle);
      for (const name of ['sum', 'count', 'lower', 'date_trunc', 'regexp_matches']) {
        assert.ok(functions.includes(name), name);
      }
      for (const name of [...functions, ...tableFunctions]) {
        assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/);
        assert.ok(!name.startsWith('__'), name);
      }
      assert.ok(!functions.includes('table_info'), 'a pragma is not a function you call');
    });

    it('marks table functions apart, and a name that is both appears in both lists', async () => {
      const { functions, tableFunctions } = await duckdbCatalog(handle);
      assert.ok(tableFunctions.includes('read_csv'));
      assert.ok(!functions.includes('read_csv'));
      assert.ok(tableFunctions.includes('range') && functions.includes('range'));
      assert.ok(!tableFunctions.includes('sum'));
    });

    it('is JSON-safe, since it crosses postMessage', async () => {
      const catalog = await duckdbCatalog(handle);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(catalog)), catalog);
    });

    it('is built once per handle: a second request gets the same answer', async () => {
      const first = duckdbCatalog(handle);
      assert.strictEqual(duckdbCatalog(handle), first);
      await first;
    });
  });

  it('leaves a query result\'s temp table out', async () => {
    const handle = await openDatabase('schemas.duckdb');
    try {
      const outcome = await duckdbRunQuery(handle, 'select * from raw_events', 100, { resultSeq: 4 });
      assert.ok(outcome && 'data' in outcome && outcome.result === 4);
      const { tables } = await duckdbCatalog(handle);
      assert.ok(tables.every((t) => !t.name.includes('__tablas_result')), JSON.stringify(tables.map((t) => t.name)));
      assert.strictEqual(tables.length, 5);
    } finally {
      handle.close();
    }
  });

  it('is a different one for a new handle, so a reload sees the rebuilt file', async () => {
    const a = await openDatabase('simple.duckdb');
    const b = await openDatabase('schemas.duckdb');
    try {
      assert.notStrictEqual(await duckdbCatalog(a), await duckdbCatalog(b));
      assert.notDeepStrictEqual(
        (await duckdbCatalog(a)).tables.map((t) => t.name),
        (await duckdbCatalog(b)).tables.map((t) => t.name)
      );
    } finally {
      a.close();
      b.close();
    }
  });

  it('has no tables for a database that has none', async () => {
    const handle = await openDatabase('no-tables.duckdb');
    try {
      assert.deepStrictEqual((await duckdbCatalog(handle)).tables, []);
    } finally {
      handle.close();
    }
  });

  describe('a failure', () => {
    it('is not cached: the next request tries again', async () => {
      const real = await openDatabase('simple.duckdb');
      let failing = true;
      const flaky = {
        connection: {
          runAndReadAll: (...args: unknown[]) =>
            failing
              ? Promise.reject(new Error('boom'))
              : (real.connection.runAndReadAll as (...a: unknown[]) => Promise<unknown>)(...args),
        },
        close: () => real.close(),
      } as unknown as DuckdbHandle;
      try {
        await assert.rejects(duckdbCatalog(flaky), /boom/);
        failing = false;
        const catalog = await duckdbCatalog(flaky);
        assert.ok(catalog.tables.length > 0);
      } finally {
        real.close();
      }
    });
  });

  describe('the column cap', () => {
    const original = catalogLimits.maxColumns;
    afterEach(() => { catalogLimits.maxColumns = original; });

    it('leaves the columns past it out and says so', async () => {
      catalogLimits.maxColumns = 3;
      const handle = await openDatabase('schemas.duckdb');
      try {
        const catalog = await duckdbCatalog(handle);
        assert.strictEqual(catalog.truncated, true);
        assert.strictEqual(catalog.tables.reduce((n, t) => n + t.columns.length, 0), 3);
        assert.strictEqual(catalog.tables.length, 5, 'every table is still listed');
      } finally {
        handle.close();
      }
    });

    it('does not flag a catalog that fits exactly', async () => {
      catalogLimits.maxColumns = 9;
      const handle = await openDatabase('schemas.duckdb');
      try {
        const catalog = await duckdbCatalog(handle);
        assert.strictEqual(catalog.truncated, undefined);
        assert.strictEqual(catalog.tables.reduce((n, t) => n + t.columns.length, 0), 9);
      } finally {
        handle.close();
      }
    });
  });

  describe('of a Parquet or CSV file (the in-memory engine)', () => {
    it('quotes a column that is a keyword or has odd characters', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tablas-catalog-'));
      const file = path.join(dir, 'odd.csv');
      await fs.writeFile(file, 'select,my col,"say ""hi""",plain\n1,2,3,4\n');
      const opened = await openFileSqlEngine({ format: 'csv', fileName: 'odd.csv', fsPath: file });
      assert.ok(!isFileSqlError(opened));
      const handle = opened as DuckdbHandle;
      try {
        const { tables } = await duckdbCatalog(handle);
        assert.deepStrictEqual(
          tables[0].columns.map((c) => c.sql),
          ['"select"', '"my col"', '"say ""hi"""', 'plain']
        );
      } finally {
        handle.close();
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('is the file\'s view with its columns and their types', async () => {
      const opened = await openFileSqlEngine({ format: 'parquet', fileName: 'filter.parquet', fsPath: path.join(fixturesDir, 'filter.parquet') });
      assert.ok(!isFileSqlError(opened));
      const handle = opened as DuckdbHandle;
      try {
        const { tables } = await duckdbCatalog(handle);
        assert.strictEqual(tables.length, 1);
        assert.deepStrictEqual([tables[0].schema, tables[0].name, tables[0].type], ['main', 'filter', 'view']);
        assert.deepStrictEqual(
          tables[0].columns.map((c) => `${c.name}:${c.type}`),
          ['id:BIGINT', 'name:VARCHAR', 'city:VARCHAR', 'qty:BIGINT', 'price:DOUBLE', 'day:VARCHAR', 'd:DATE', 'ts:TIMESTAMP']
        );
      } finally {
        handle.close();
      }
    });

    it('quotes a view name that is not a plain identifier', async () => {
      const opened = await openFileSqlEngine({ format: 'csv', fileName: 'sales-2024.csv', fsPath: path.join(fixturesDir, 'simple.csv') });
      assert.ok(!isFileSqlError(opened));
      const handle = opened as DuckdbHandle;
      try {
        const { tables } = await duckdbCatalog(handle);
        assert.strictEqual(tables[0].name, 'sales-2024');
        assert.strictEqual(tables[0].sql, '"sales-2024"');
      } finally {
        handle.close();
      }
    });
  });
});

describe('catalogPayload', () => {
  const message = { type: 'get-catalog' as const, seq: 8 };

  it('answers the error text when there is no handle', async () => {
    assert.deepStrictEqual(await catalogPayload(message, undefined, 'not open'), { seq: 8, error: 'not open' });
  });

  it('echoes seq with the catalog', async () => {
    const handle = await openDatabase('simple.duckdb');
    try {
      const payload = await catalogPayload(message, handle, 'not open');
      assert.strictEqual(payload.seq, 8);
      assert.ok(payload.catalog && payload.catalog.tables.length > 0);
      assert.strictEqual(payload.error, undefined);
    } finally {
      handle.close();
    }
  });

  it('turns a failure into its text, never a throw', async () => {
    const broken = { connection: { runAndReadAll: () => Promise.reject(new Error('kaput')) }, close: () => undefined } as unknown as DuckdbHandle;
    assert.deepStrictEqual(await catalogPayload(message, broken, 'not open'), { seq: 8, error: 'kaput' });
  });
});
