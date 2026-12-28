import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import initSqlJs from 'sql.js';
import { duckdbErdModel } from '../../src/duckdbErd';
import { openDuckdbDatabase, type DuckdbHandle } from '../../src/duckdbParser';
import {
  clipLabel,
  displayWidth,
  erdLimits,
  erdToMermaid,
  layoutErd,
  selectSubgraph,
  type ErdEdge,
  type ErdModel,
  type ErdTable,
} from '../../src/erd';
import { buildErdPayload, ERD_OUTSIDE_NOTE, isGetErdMessage } from '../../src/erdMessage';
import { sqliteErdModel } from '../../src/sqliteErd';
import { openSqliteDatabase, type SqliteHandle } from '../../src/sqliteParser';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

async function openSqlite(name: string): Promise<SqliteHandle> {
  const opened = await openSqliteDatabase(new Uint8Array(await fs.readFile(path.join(fixturesDir, name))));
  if ('error' in opened) {
    throw new Error(`fixture ${name} failed to open: ${opened.error.message}`);
  }
  return opened;
}

async function openDuckdb(name: string): Promise<DuckdbHandle> {
  const opened = await openDuckdbDatabase(new Uint8Array(await fs.readFile(path.join(fixturesDir, name))), { fileName: name });
  if ('error' in opened) {
    throw new Error(`fixture ${name} failed to open: ${opened.error.message}`);
  }
  return opened;
}

function table(name: string, columns: string[] = ['id'], extra: Partial<ErdTable> = {}): ErdTable {
  return { name, table: name, type: 'table', columns: columns.map((c) => ({ name: c, type: 'INTEGER' })), ...extra };
}

function edge(from: string, to: string, fromColumn = `${to}_id`, toColumn = 'id'): ErdEdge {
  return { from, fromColumns: [fromColumn], to, toColumns: [toColumn] };
}

function model(tables: ErdTable[], edges: ErdEdge[]): ErdModel {
  return { tables, edges, schemas: ['main'] };
}

/** A chain a <- b <- c <- d <- e (each references the one before). */
function chain(): ErdModel {
  const names = ['a', 'b', 'c', 'd', 'e'];
  return model(
    names.map((n) => table(n, ['id', 'prev_id'])),
    [edge('b', 'a', 'prev_id'), edge('c', 'b', 'prev_id'), edge('d', 'c', 'prev_id'), edge('e', 'd', 'prev_id')]
  );
}

describe('text width', () => {
  it('counts CJK and emoji as two cells and combining marks as none', () => {
    assert.strictEqual(displayWidth('abc'), 3);
    assert.strictEqual(displayWidth('表名'), 4);
    assert.strictEqual(displayWidth('e\u0301'), 1);
    assert.strictEqual(displayWidth('😀'), 2);
  });

  it('clips with an ellipsis within the width, never splitting a wide character', () => {
    assert.strictEqual(clipLabel('short', 10), 'short');
    assert.strictEqual(clipLabel('abcdefghij', 5), 'abcd…');
    assert.strictEqual(displayWidth(clipLabel('表表表表表', 6)) <= 6, true);
    assert.strictEqual(clipLabel('a\nb\tc', 10), 'a b c');
  });
});

describe('selectSubgraph', () => {
  it('returns the whole schema without a focus', () => {
    const sub = selectSubgraph(chain(), { schema: 'main' });
    assert.strictEqual(sub.tables.length, 5);
    assert.strictEqual(sub.edges.length, 4);
    assert.strictEqual(sub.focus, undefined);
  });

  it('follows keys in both directions for the given number of hops', () => {
    assert.deepStrictEqual(selectSubgraph(chain(), { schema: 'main', focus: 'c', hops: 1 }).tables.map((t) => t.name), ['b', 'c', 'd']);
    assert.deepStrictEqual(selectSubgraph(chain(), { schema: 'main', focus: 'c', hops: 2 }).tables.map((t) => t.name), ['a', 'b', 'c', 'd', 'e']);
    assert.deepStrictEqual(selectSubgraph(chain(), { schema: 'main', focus: 'a', hops: 'all' }).tables.length, 5);
  });

  it('keeps only edges between the tables it kept', () => {
    const sub = selectSubgraph(chain(), { schema: 'main', focus: 'a', hops: 1 });
    assert.deepStrictEqual(sub.edges.map((e) => `${e.from}->${e.to}`), ['b->a']);
  });

  it('draws the schema of a focus that is in another one, and ignores an unknown focus', () => {
    const other = { ...chain(), schemas: ['main', 'x'], tables: [...chain().tables, table('x.t', ['id'], { schema: 'x', table: 't' })] };
    const elsewhere = selectSubgraph(other, { schema: 'main', focus: 'x.t' });
    assert.deepStrictEqual([elsewhere.schema, elsewhere.focus, elsewhere.tables.map((t) => t.name)], ['x', 'x.t', ['x.t']]);
    const unknown = selectSubgraph(other, { schema: 'main', focus: 'nope' });
    assert.deepStrictEqual([unknown.schema, unknown.focus, unknown.tables.length], ['main', undefined, 5]);
  });

  it('keeps a table with no relationship out of a focused view unless it is the focus', () => {
    const m = model([table('a'), table('b'), table('lonely')], [edge('b', 'a')]);
    assert.deepStrictEqual(selectSubgraph(m, { schema: 'main', focus: 'a' }).tables.map((t) => t.name), ['a', 'b']);
    assert.deepStrictEqual(selectSubgraph(m, { schema: 'main', focus: 'lonely' }).tables.map((t) => t.name), ['lonely']);
  });
});

describe('layoutErd', () => {
  function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  }

  it('places every table once, inside the reported size, with no overlaps', () => {
    const tables = Array.from({ length: 40 }, (_, i) => table(`t${i}`, ['id', 'parent_id']));
    const edges = Array.from({ length: 25 }, (_, i) => edge(`t${i + 1}`, `t${Math.floor(i / 2)}`, 'parent_id'));
    const layout = layoutErd(selectSubgraph(model(tables, edges), { schema: 'main' }));
    assert.strictEqual(layout.nodes.length, 40);
    for (const node of layout.nodes) {
      assert.ok(node.x >= 0 && node.y >= 0, `${node.name} at ${node.x},${node.y}`);
      assert.ok(node.x + node.w <= layout.width + 1 && node.y + node.h <= layout.height + 1, `${node.name} outside ${layout.width}x${layout.height}`);
    }
    for (let i = 0; i < layout.nodes.length; i++) {
      for (let j = i + 1; j < layout.nodes.length; j++) {
        assert.ok(!overlaps(layout.nodes[i], layout.nodes[j]), `${layout.nodes[i].name} overlaps ${layout.nodes[j].name}`);
      }
    }
  });

  it('does not stack tables without relationships in one tall column', () => {
    const tables = Array.from({ length: 36 }, (_, i) => table(`t${i}`));
    const layout = layoutErd(selectSubgraph(model(tables, []), { schema: 'main' }));
    assert.ok(layout.width > layout.height / 2, `${layout.width} wide, ${layout.height} tall`);
  });

  it('puts the referenced table to the left of the table that references it', () => {
    const layout = layoutErd(selectSubgraph(chain(), { schema: 'main' }));
    const x = (name: string) => layout.nodes.find((n) => n.name === name)!.x;
    assert.ok(x('a') < x('b') && x('b') < x('c') && x('c') < x('d') && x('d') < x('e'));
  });

  it('points an edge at the rows of its key columns and flags what it needs', () => {
    const m = model(
      [
        { name: 'p', table: 'p', type: 'table', columns: [{ name: 'x', type: 'INTEGER' }, { name: 'id', type: 'INTEGER', pk: 1 }] },
        { name: 'c', table: 'c', type: 'table', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'p_id', type: 'INTEGER', notNull: true }] },
      ],
      [edge('c', 'p', 'p_id')]
    );
    const layout = layoutErd(selectSubgraph(m, { schema: 'main' }));
    assert.deepStrictEqual({ fromRow: layout.edges[0].fromRow, toRow: layout.edges[0].toRow, required: layout.edges[0].required }, { fromRow: 1, toRow: 1, required: true });
    assert.strictEqual(layout.nodes.find((n) => n.name === 'p')!.rows[1].pk, true);
    assert.strictEqual(layout.nodes.find((n) => n.name === 'c')!.rows[1].fk, true);
  });

  it('marks a self-reference as a loop', () => {
    const layout = layoutErd(selectSubgraph(model([table('t', ['id', 'parent'])], [edge('t', 't', 'parent')]), { schema: 'main' }));
    assert.strictEqual(layout.edges[0].selfLoop, true);
  });

  it('draws at most maxShownColumns rows, keeps key columns, and sends hidden ones to a "more" row', () => {
    const columns = Array.from({ length: 40 }, (_, i) => `c${i}`);
    const wide = table('wide', columns);
    wide.columns[39].pk = 1;
    const m = model([wide, table('child', ['id', 'wide_c38'])], [{ from: 'child', fromColumns: ['wide_c38'], to: 'wide', toColumns: ['c38'] }]);
    const layout = layoutErd(selectSubgraph(m, { schema: 'main' }));
    const node = layout.nodes.find((n) => n.name === 'wide')!;
    assert.strictEqual(node.rows.length, erdLimits.maxShownColumns + 1);
    const last = node.rows[node.rows.length - 1];
    assert.deepStrictEqual({ more: last.more, label: last.label }, { more: true, label: `… ${40 - erdLimits.maxShownColumns} more` });
    assert.ok(node.rows.some((r) => r.label === 'c39' && r.pk), 'the primary key column is drawn');
    assert.ok(node.rows.some((r) => r.label === 'c38'), 'the referenced column is drawn');
    assert.strictEqual(layout.edges[0].toRow < node.rows.length - 1, true);
  });

  it('sizes a box for wide characters and clips a very long name', () => {
    const layout = layoutErd(selectSubgraph(model([table('表'.repeat(10), ['x']), table('n'.repeat(200), ['x'])], []), { schema: 'main' }));
    const [cjk, long] = layout.nodes;
    assert.ok(cjk.w >= 20);
    assert.ok(displayWidth(long.label) <= erdLimits.maxLabel);
    assert.strictEqual(long.title, 'n'.repeat(200));
  });
});

describe('erdToMermaid', () => {
  it('writes entities with types and keys and a relationship per foreign key', () => {
    const m = model(
      [
        { name: 'customers', table: 'customers', type: 'table', columns: [{ name: 'id', type: 'INTEGER', pk: 1 }] },
        {
          name: 'orders',
          table: 'orders',
          type: 'table',
          columns: [
            { name: 'id', type: 'INTEGER', pk: 1 },
            { name: 'customer_id', type: 'INTEGER', notNull: true },
          ],
        },
      ],
      [edge('orders', 'customers', 'customer_id')]
    );
    const text = erdToMermaid(selectSubgraph(m, { schema: 'main' }));
    assert.strictEqual(
      text,
      [
        'erDiagram',
        '  customers {',
        '    INTEGER id PK',
        '  }',
        '  orders {',
        '    INTEGER id PK',
        '    INTEGER customer_id FK',
        '  }',
        '  customers ||--o{ orders : "customer_id"',
        '',
      ].join('\n')
    );
  });

  it('uses the zero-or-one end for a key that may be NULL', () => {
    const m = model([table('p'), table('c', ['id', 'p_id'])], [edge('c', 'p', 'p_id')]);
    assert.ok(erdToMermaid(selectSubgraph(m, { schema: 'main' })).includes('p |o--o{ c : "p_id"'));
  });

  it('maps names that are not plain words to unique words and keeps the real name as an alias', () => {
    const m = model([table('my table', ['a b', 'a_b']), table('my_table', ['x']), table('2024 "q1"', ['x'])], []);
    const text = erdToMermaid(selectSubgraph(m, { schema: 'main' }));
    assert.ok(text.includes('my_table["my table"] {'), text);
    assert.ok(text.includes('my_table_2["my_table"] {'), text);
    assert.ok(text.includes('_2024_q1["2024 \'q1\'"] {'), text);
    assert.ok(text.includes('INTEGER a_b "a b"'), text);
    assert.ok(text.includes('INTEGER a_b_2 "a_b"'), text);
  });

  it('writes a type without parameters as a single word', () => {
    const m = model([{ name: 't', table: 't', type: 'table', columns: [{ name: 'c', type: 'DECIMAL(10,2)' }, { name: 'd', type: '' }] }], []);
    const text = erdToMermaid(selectSubgraph(m, { schema: 'main' }));
    assert.ok(text.includes('DECIMAL_10_2 c'), text);
    assert.ok(text.includes('unknown d'), text);
  });
});

describe('relationships the database does not declare', () => {
  /** marts.orders -> staging.customers (dbt), staging.customers -> staging.regions (declared). */
  const warehouse = (): ErdModel => ({
    schemas: ['marts', 'staging'],
    tables: [
      table('marts.orders', ['id', 'customer_id'], { schema: 'marts', table: 'orders' }),
      table('staging.customers', ['id', 'region_id'], { schema: 'staging', table: 'customers' }),
      table('staging.regions', ['id'], { schema: 'staging', table: 'regions' }),
    ],
    edges: [
      { ...edge('staging.customers', 'staging.regions', 'region_id'), origin: undefined },
      { ...edge('marts.orders', 'staging.customers', 'customer_id'), origin: 'dbt-test' },
    ],
  });

  it('brings in the table of another schema, only as far as it is directly related', () => {
    const marts = selectSubgraph(warehouse(), { schema: 'marts' });
    assert.deepStrictEqual(marts.tables.map((t) => t.name), ['marts.orders', 'staging.customers']);
    assert.strictEqual(marts.edges.length, 1);
    const staging = selectSubgraph(warehouse(), { schema: 'staging' });
    assert.deepStrictEqual(staging.tables.map((t) => t.name), ['marts.orders', 'staging.customers', 'staging.regions']);
  });

  it('follows a focus across schemas', () => {
    const near = selectSubgraph(warehouse(), { schema: 'marts', focus: 'marts.orders', hops: 2 });
    assert.deepStrictEqual(near.tables.map((t) => t.name), ['marts.orders', 'staging.customers', 'staging.regions']);
    const switched = selectSubgraph(warehouse(), { schema: 'marts', focus: 'staging.customers' });
    assert.strictEqual(switched.schema, 'staging');
  });

  it('names an outside table with its schema and marks the line, without an FK mark', () => {
    const layout = layoutErd(selectSubgraph(warehouse(), { schema: 'marts' }));
    assert.deepStrictEqual(layout.nodes.map((n) => [n.label, n.title]), [
      ['orders', 'marts.orders'],
      ['staging.customers', 'staging.customers'],
    ]);
    assert.strictEqual(layout.edges[0].undeclared, true);
    assert.strictEqual(layout.edges[0].label, 'orders(customer_id) → staging.customers(id) (dbt relationships test)');
    assert.ok(layout.nodes[0].rows.every((row) => !row.fk));
  });

  it('keeps the columns of an undeclared relationship among those shown of a wide table', () => {
    const columns = Array.from({ length: erdLimits.maxShownColumns + 5 }, (_, i) => `c${i}`);
    const wide: ErdModel = model([table('w', columns), table('p')], [{ ...edge('w', 'p', columns.at(-1)), origin: 'dbt-test' }]);
    const rows = layoutErd(selectSubgraph(wide, { schema: 'main' })).nodes[0].rows;
    assert.ok(rows.some((row) => row.label === columns.at(-1)));
  });

  it('writes a dotted Mermaid line that says where it comes from', () => {
    const text = erdToMermaid(selectSubgraph(warehouse(), { schema: 'marts' }));
    assert.ok(text.includes('staging_customers["staging.customers"] {'), text);
    assert.ok(text.includes('staging_customers |o..o{ orders : "customer_id (dbt relationships test)"'), text);
    assert.ok(!text.includes('FK'), text);
  });

  it('says what the dotted lines are, and still that no key is declared', () => {
    const marts = buildErdPayload(warehouse(), { type: 'get-erd', seq: 1, schema: 'marts' });
    assert.match(marts.undeclaredNote!, /Dotted lines come from dbt/);
    assert.strictEqual(marts.noForeignKeys, true);
    assert.deepStrictEqual(marts.relationships!.map((r) => r.text), [
      'orders(customer_id) → staging.customers(id) (dbt relationships test)',
    ]);
    assert.deepStrictEqual(marts.tables.map((t) => t.name), ['marts.orders']);
    const staging = buildErdPayload(warehouse(), { type: 'get-erd', seq: 2, schema: 'staging' });
    assert.strictEqual(staging.noForeignKeys, undefined);
    const switched = buildErdPayload(warehouse(), { type: 'get-erd', seq: 3, schema: 'marts', focus: 'staging.regions' });
    assert.deepStrictEqual([switched.schema, switched.focus], ['staging', 'staging.regions']);
    assert.strictEqual(switched.undeclaredNote, undefined);
  });
});

describe('isGetErdMessage', () => {
  it('accepts a well-formed request and rejects the rest', () => {
    assert.ok(isGetErdMessage({ type: 'get-erd', seq: 1 }));
    assert.ok(isGetErdMessage({ type: 'get-erd', seq: 1, schema: 'main', focus: 't', hops: 'all' }));
    assert.ok(!isGetErdMessage({ type: 'get-erd' }));
    assert.ok(!isGetErdMessage({ type: 'get-erd', seq: 1, hops: 3 }));
    assert.ok(!isGetErdMessage({ type: 'get-erd', seq: 1, focus: 5 }));
    assert.ok(!isGetErdMessage({ type: 'get-stats', seq: 1 }));
    assert.ok(!isGetErdMessage(null));
  });
});

describe('buildErdPayload', () => {
  it('answers with a layout, Mermaid text and the relationships, echoing the seq', () => {
    const payload = buildErdPayload(chain(), { type: 'get-erd', seq: 7 });
    assert.strictEqual(payload.seq, 7);
    assert.strictEqual(payload.schema, 'main');
    assert.strictEqual(payload.layout!.nodes.length, 5);
    assert.ok(payload.mermaid!.startsWith('erDiagram'));
    assert.deepStrictEqual(payload.relationships![0], { text: 'b(prev_id) → a(id)', from: 'b', to: 'a' });
    assert.strictEqual(payload.noForeignKeys, undefined);
    assert.deepStrictEqual(payload.tables.map((t) => t.name), ['a', 'b', 'c', 'd', 'e']);
  });

  it('says so when the schema declares no foreign key', () => {
    assert.strictEqual(buildErdPayload(model([table('a'), table('b')], []), { type: 'get-erd', seq: 1 }).noForeignKeys, true);
  });

  it('refuses a diagram of all of a large schema, but draws a focused part of it', () => {
    const tables = Array.from({ length: erdLimits.maxLayoutTables + 1 }, (_, i) => table(`t${i}`, ['id', 'p']));
    const big = model(tables, [edge('t1', 't0', 'p'), edge('t2', 't0', 'p')]);
    const whole = buildErdPayload(big, { type: 'get-erd', seq: 1 });
    assert.deepStrictEqual(whole.tooLarge, { tables: erdLimits.maxLayoutTables + 1, max: erdLimits.maxLayoutTables });
    assert.strictEqual(whole.layout, undefined);
    const part = buildErdPayload(big, { type: 'get-erd', seq: 2, focus: 't0' });
    assert.strictEqual(part.tooLarge, undefined);
    assert.deepStrictEqual(part.layout!.nodes.map((n) => n.name).sort(), ['t0', 't1', 't2']);
    assert.strictEqual(part.focus, 't0');
  });

  it('leaves outside tables out when only they put a schema over the limit', () => {
    const local = Array.from({ length: 2 }, (_, i) => table(`t${i}`, ['id', 'p']));
    const outside = Array.from({ length: erdLimits.maxLayoutTables }, (_, i) =>
      table(`x.c${i}`, ['id', 'p'], { schema: 'x', table: `c${i}` })
    );
    const m: ErdModel = {
      schemas: ['main', 'x'],
      tables: [...local, ...outside],
      edges: [edge('t1', 't0', 'p'), ...outside.map((t) => edge(t.name, 't0', 'p'))],
    };
    const whole = buildErdPayload(m, { type: 'get-erd', seq: 1 });
    assert.strictEqual(whole.tooLarge, undefined);
    assert.deepStrictEqual(whole.layout!.nodes.map((n) => n.name).sort(), ['t0', 't1']);
    assert.strictEqual(whole.relationships!.length, 1);
    assert.strictEqual(whole.outsideNote, ERD_OUTSIDE_NOTE);
    // A schema of exactly the limit loses its one outside parent rather than being refused.
    const other = buildErdPayload(m, { type: 'get-erd', seq: 2, schema: 'x' });
    assert.strictEqual(other.layout!.nodes.length, erdLimits.maxLayoutTables);
    assert.strictEqual(other.outsideNote, ERD_OUTSIDE_NOTE);
  });

  it('also refuses a focus whose neighbourhood is too large', () => {
    const tables = Array.from({ length: erdLimits.maxLayoutTables + 1 }, (_, i) => table(`t${i}`, ['id', 'p']));
    const star = model(tables, tables.slice(1).map((t) => edge(t.name, 't0', 'p')));
    assert.ok(buildErdPayload(star, { type: 'get-erd', seq: 1, focus: 't0', hops: 1 }).tooLarge);
    assert.ok(!buildErdPayload(star, { type: 'get-erd', seq: 1, focus: 't5', hops: 1 }).tooLarge);
  });

  it('falls back to the first schema for an unknown one and leaves "missing" tables out of the picker list', () => {
    const m: ErdModel = {
      schemas: ['main', 'x'],
      tables: [table('a'), { ...table('?missing:g', ['id']), type: 'missing' }, table('x.t', ['id'], { schema: 'x', table: 't' })],
      edges: [edge('a', '?missing:g', 'g')],
    };
    const payload = buildErdPayload(m, { type: 'get-erd', seq: 1, schema: 'nope' });
    assert.strictEqual(payload.schema, 'main');
    assert.deepStrictEqual(payload.tables.map((t) => t.name), ['a']);
    assert.deepStrictEqual(payload.schemas, ['main', 'x']);
    assert.strictEqual(buildErdPayload(m, { type: 'get-erd', seq: 1, schema: 'x' }).tables[0].schema, 'x');
  });
});

describe('sqliteErdModel (erd.db)', () => {
  let handle: SqliteHandle;
  let erd: ErdModel;
  before(async () => {
    handle = await openSqlite('erd.db');
    erd = sqliteErdModel(handle);
  });
  after(() => handle.close());

  const byName = (name: string) => erd.tables.find((t) => t.name === name)!;
  const edgeFrom = (from: string, to: string) => erd.edges.find((e) => e.from === from && e.to === to)!;

  it('lists tables, the view and a box for the parent that does not exist', () => {
    assert.deepStrictEqual(
      erd.tables.map((t) => `${t.name}:${t.type}`),
      ['Odd "name" 表:table', 'big_orders:view', 'customers:table', 'lonely:table', 'order_lines:table', 'orders:table', 'products:table', 'wide:table', '?missing:coupons:missing']
    );
    assert.deepStrictEqual(erd.schemas, ['main']);
  });

  it('reads types, primary key positions and NOT NULL', () => {
    assert.deepStrictEqual(byName('customers').columns, [
      { name: 'id', type: 'INTEGER', pk: 1, notNull: true },
      { name: 'name', type: 'TEXT', notNull: true },
      { name: 'referred_by', type: 'INTEGER' },
    ]);
    assert.deepStrictEqual(byName('products').columns.filter((c) => c.pk).map((c) => `${c.name}:${c.pk}`), ['sku:1', 'region:2']);
  });

  it('reads a composite key as one edge with its columns in order', () => {
    assert.deepStrictEqual(edgeFrom('order_lines', 'products'), { from: 'order_lines', fromColumns: ['sku', 'region'], to: 'products', toColumns: ['sku', 'region'] });
  });

  it('resolves a key that names no parent column to the parent primary key', () => {
    assert.deepStrictEqual(edgeFrom('orders', 'customers'), { from: 'orders', fromColumns: ['customer_id'], to: 'customers', toColumns: ['id'] });
  });

  it('matches the parent name in any case and keeps a self-reference', () => {
    assert.deepStrictEqual(edgeFrom('Odd "name" 表', 'customers').fromColumns, ['customer']);
    assert.deepStrictEqual(edgeFrom('customers', 'customers'), { from: 'customers', fromColumns: ['referred_by'], to: 'customers', toColumns: ['id'] });
  });

  it('points a key to a missing parent at a placeholder with the referenced columns', () => {
    assert.deepStrictEqual(edgeFrom('orders', '?missing:coupons').toColumns, ['id']);
    assert.deepStrictEqual(byName('?missing:coupons').columns, [{ name: 'id', type: '' }]);
  });

  it('draws as a whole: every box placed, relationships listed', () => {
    const payload = buildErdPayload(erd, { type: 'get-erd', seq: 1 });
    assert.strictEqual(payload.layout!.nodes.length, erd.tables.length);
    assert.strictEqual(payload.relationships!.length, 6);
    assert.strictEqual(byName('wide').columns.length, 31);
  });

  async function modelOf(sql: string): Promise<ErdModel> {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.exec(sql);
    const opened = await openSqliteDatabase(db.export());
    db.close();
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    try {
      return sqliteErdModel(opened);
    } finally {
      opened.close();
    }
  }

  it('points a key to a parent view at the view, with no placeholder box', async () => {
    const model = await modelOf('CREATE TABLE base (id INTEGER PRIMARY KEY); CREATE VIEW some_view AS SELECT id FROM base; CREATE TABLE t (x INTEGER REFERENCES some_view(id));');
    assert.deepStrictEqual(model.tables.map((t) => `${t.name}:${t.type}`).sort(), ['base:table', 'some_view:view', 't:table']);
    assert.deepStrictEqual(model.edges.map((e) => `${e.from}>${e.to}`), ['t>some_view']);
  });

  it('marks a primary key NOT NULL only where SQLite enforces it', async () => {
    const model = await modelOf(
      'CREATE TABLE a (code TEXT PRIMARY KEY, n INTEGER); CREATE TABLE b (id INTEGER PRIMARY KEY); CREATE TABLE c (k TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TABLE d (k TEXT PRIMARY KEY NOT NULL); CREATE TABLE e (x INTEGER, y INTEGER, PRIMARY KEY (x, y));'
    );
    const notNull = (table: string) => model.tables.find((t) => t.name === table)!.columns.map((c) => c.notNull === true);
    assert.deepStrictEqual(notNull('a'), [false, false]);
    assert.deepStrictEqual(notNull('b'), [true]);
    assert.deepStrictEqual(notNull('c'), [true]);
    assert.deepStrictEqual(notNull('d'), [true]);
    assert.deepStrictEqual(notNull('e'), [false, false], 'a member of a composite key is not the rowid');
  });

  it('an empty database has an empty model', async () => {
    const empty = await openSqlite('no-tables.db');
    try {
      assert.deepStrictEqual(sqliteErdModel(empty), { tables: [], edges: [], schemas: [] });
    } finally {
      empty.close();
    }
  });
});

describe('duckdbErdModel (erd.duckdb)', () => {
  let handle: DuckdbHandle;
  let erd: ErdModel;
  before(async () => {
    handle = await openDuckdb('erd.duckdb');
    erd = await duckdbErdModel(handle);
  });
  after(() => handle.close());

  const byName = (name: string) => erd.tables.find((t) => t.name === name)!;

  it('lists main first, then the other schema, with the picker\'s own names', () => {
    assert.deepStrictEqual(erd.schemas, ['main', 'hr']);
    assert.deepStrictEqual(
      erd.tables.map((t) => `${t.name}:${t.type}`),
      ['big_orders:view', 'customers:table', 'lonely:table', 'order_lines:table', 'orders:table', 'products:table', 'wide:table', 'hr.departments:table', 'hr.staff:table']
    );
  });

  it('reads primary keys, NOT NULL and types', () => {
    assert.deepStrictEqual(byName('customers').columns[0], { name: 'id', type: 'INTEGER', pk: 1, notNull: true });
    assert.deepStrictEqual(byName('products').columns.filter((c) => c.pk).map((c) => `${c.name}:${c.pk}`), ['sku:1', 'region:2']);
    assert.strictEqual(byName('customers').columns[1].notNull, true);
    assert.strictEqual(byName('customers').columns[2].notNull, undefined);
  });

  it('reads single, composite and self-referencing foreign keys', () => {
    const find = (from: string, to: string) => erd.edges.find((e) => e.from === from && e.to === to)!;
    assert.deepStrictEqual([find('orders', 'customers').fromColumns, find('orders', 'customers').toColumns], [['customer_id'], ['id']]);
    assert.deepStrictEqual([find('order_lines', 'products').fromColumns, find('order_lines', 'products').toColumns], [['sku', 'region'], ['sku', 'region']]);
    assert.deepStrictEqual(find('customers', 'customers').fromColumns, ['referred_by']);
    assert.deepStrictEqual(find('hr.staff', 'hr.departments').fromColumns, ['department_id']);
  });

  it('draws one schema at a time', () => {
    const hr = buildErdPayload(erd, { type: 'get-erd', seq: 1, schema: 'hr' });
    assert.deepStrictEqual(hr.layout!.nodes.map((n) => n.name).sort(), ['hr.departments', 'hr.staff']);
    assert.strictEqual(hr.relationships!.length, 1);
    assert.deepStrictEqual(hr.tables.map((t) => `${t.schema}.${t.table}`), ['hr.departments', 'hr.staff']);
    const main = buildErdPayload(erd, { type: 'get-erd', seq: 2 });
    assert.strictEqual(main.layout!.nodes.length, 7);
  });

  it('keeps one model per handle', async () => {
    assert.strictEqual(await duckdbErdModel(handle), erd);
  });

  it('leaves out a key to a table cut off by the table cap instead of drawing a "missing" box', async () => {
    const capped = await openDuckdb('erd.duckdb');
    const saved = erdLimits.maxTables;
    erdLimits.maxTables = 4; // order_lines is kept, its parents orders and products are cut off
    try {
      const model = await duckdbErdModel(capped);
      assert.strictEqual(model.truncated, true);
      assert.deepStrictEqual(model.tables.filter((t) => t.type === 'missing'), []);
      const names = new Set(model.tables.map((t) => t.name));
      assert.ok(model.edges.every((e) => names.has(e.from) && names.has(e.to)));
      assert.ok(names.has('order_lines'));
    } finally {
      erdLimits.maxTables = saved;
      capped.close();
    }
  });

  it('a schema without foreign keys is reported as such', async () => {
    const plain = await openDuckdb('schemas.duckdb');
    try {
      const payload = buildErdPayload(await duckdbErdModel(plain), { type: 'get-erd', seq: 1 });
      assert.strictEqual(payload.noForeignKeys, true);
      assert.ok(payload.layout!.nodes.length > 0);
    } finally {
      plain.close();
    }
  });
});
