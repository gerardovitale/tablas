import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  duckdbTableFilter,
  duckdbTableStats,
  listDuckdbTables,
  openDuckdbDatabase,
  readSelectedTable,
  suggestQuery,
  type DuckdbHandle,
} from '../../src/duckdbParser';
import { duckdbErdPayload } from '../../src/duckdbErd';
import { resolveFilters } from '../../src/filter';
import { duckdbCatalog } from '../../src/sqlCatalog';

/** Tables whose schema and name would join to the same `schema.table` text. */
const TABLES = [
  { schema: 'main', table: 'a.b', id: '"a.b"', value: 'main dotted' },
  { schema: 'a', table: 'b', id: 'a.b', value: 'schema a' },
  { schema: 'x.y', table: 'z', id: '"x.y".z', value: 'dotted schema' },
  { schema: 'x', table: 'y.z', id: 'x."y.z"', value: 'dotted table' },
];

describe('tables whose ids would collide', () => {
  let dir: string;
  let handle: DuckdbHandle;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tablas-ids-'));
    const file = path.join(dir, 'ids.duckdb');
    const instance = await DuckDBInstance.create(file);
    const connection = await instance.connect();
    for (const { schema, table, value } of TABLES) {
      await connection.run(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await connection.run(`CREATE TABLE "${schema}"."${table}" AS SELECT '${value}' AS v`);
    }
    connection.closeSync();
    instance.closeSync();
    const opened = await openDuckdbDatabase(new Uint8Array(await fs.readFile(file)));
    assert.ok(!('error' in opened));
    handle = opened as DuckdbHandle;
  });

  after(async () => {
    handle?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('gives each its own id', async () => {
    const refs = await listDuckdbTables(handle);
    assert.deepStrictEqual(refs.map((ref) => ref.name).sort(), TABLES.map((t) => t.id).sort());
    const dotted = refs.find((ref) => ref.name === '"a.b"');
    assert.strictEqual(dotted?.table, 'a.b');
    assert.strictEqual(dotted?.schema, undefined);
  });

  for (const { schema, table, id, value } of TABLES) {
    it(`reads, filters, sorts and counts ${schema} / ${table}`, async () => {
      const refs = await listDuckdbTables(handle);
      const data = await readSelectedTable(handle, refs, id, 10);
      assert.strictEqual(data.selectedTable, id);
      assert.deepStrictEqual(data.data.rows, [[value]]);

      const resolved = resolveFilters([{ column: 0, text: `=${value}` }]);
      assert.ok('specs' in resolved);
      const filtered = await duckdbTableFilter(handle, id, resolved.specs, 10, { column: 0, dir: 'asc' });
      assert.deepStrictEqual(filtered, { rows: [[value]], matchCount: 1 });

      const stats = await duckdbTableStats(handle, id);
      assert.strictEqual(stats?.columns[0].max, value);
    });

    it(`suggests a query that reads ${schema} / ${table}`, async () => {
      await listDuckdbTables(handle);
      const reader = await handle.connection.runAndReadAll(suggestQuery(handle, id));
      assert.deepStrictEqual(reader.getRowsJson(), [[value]]);
    });
  }

  it('keeps them apart in the completion catalog and the diagram', async () => {
    const catalog = await duckdbCatalog(handle);
    assert.deepStrictEqual(
      catalog.tables.map((t) => [t.schema, t.name, t.columns.length]).sort(),
      TABLES.map((t) => [t.schema, t.table, 1]).sort()
    );
    const main = await duckdbErdPayload({ type: 'get-erd', seq: 1 }, handle);
    assert.deepStrictEqual(main.tables, [{ name: '"a.b"', type: 'table', table: 'a.b' }]);
    assert.deepStrictEqual(main.layout?.nodes.map((n) => n.label), ['a.b']);
  });
});
