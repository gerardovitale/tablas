import * as assert from 'assert';
import type { DbtRelation, DbtRelationship } from '../../src/dbt';
import { withDbtEdges } from '../../src/dbtErd';
import type { ErdModel, ErdTable } from '../../src/erd';

const table = (schema: string, name: string, columns: string[]): ErdTable => ({
  name: schema === 'main' ? name : `${schema}.${name}`,
  ...(schema !== 'main' && { schema }),
  table: name,
  type: 'table',
  columns: columns.map((column) => ({ name: column, type: 'INTEGER' })),
});

const relation = (schema: string, name: string, extra: Partial<DbtRelation> = {}): DbtRelation => ({
  resourceType: 'model', name, database: 'dev', schema, relation: name, originalFilePath: `models/${name}.sql`, columns: {}, ...extra,
});

const relationship = (extra: Partial<DbtRelationship> = {}): DbtRelationship => ({
  from: relation('marts', 'orders'),
  fromColumns: ['customer_id'],
  to: relation('main', 'customers'),
  toColumns: ['id'],
  origin: 'dbt-test',
  ...extra,
});

const model = (): ErdModel => ({
  schemas: ['main', 'marts'],
  tables: [table('main', 'customers', ['id']), table('marts', 'Orders', ['id', 'Customer_ID', 'parent_id'])],
  edges: [],
});

describe('withDbtEdges', () => {
  it('adds an edge between the tables, in their own spelling', () => {
    assert.deepStrictEqual(withDbtEdges(model(), [relationship()], 'DEV').edges, [
      { from: 'marts.Orders', fromColumns: ['Customer_ID'], to: 'customers', toColumns: ['id'], origin: 'dbt-test' },
    ]);
  });

  it('leaves the given model as it is', () => {
    const cached = model();
    assert.notStrictEqual(withDbtEdges(cached, [relationship()], 'dev'), cached);
    assert.strictEqual(cached.edges.length, 0);
  });

  it('adds nothing for another database, a table or column the file lacks, or an ephemeral model', () => {
    const cached = model();
    const skipped = [
      relationship({ to: relation('main', 'customers', { database: 'prod' }) }),
      relationship({ to: relation('main', 'not_built') }),
      relationship({ fromColumns: ['nope'] }),
      relationship({ toColumns: ['nope'] }),
      relationship({ from: relation('marts', 'orders', { materialized: 'ephemeral' }) }),
    ];
    assert.strictEqual(withDbtEdges(cached, skipped, 'dev'), cached);
  });

  it('keeps a self-reference, but not a column that references itself', () => {
    const self = (fromColumn: string) =>
      relationship({ from: relation('marts', 'orders'), to: relation('marts', 'orders'), fromColumns: [fromColumn] });
    assert.strictEqual(withDbtEdges(model(), [self('parent_id')], 'dev').edges.length, 1);
    assert.strictEqual(withDbtEdges(model(), [self('id')], 'dev').edges.length, 0);
  });

  it('draws one edge for a relationship stated twice: a declared key, else a constraint, else a test', () => {
    const constraint = relationship({ origin: 'dbt-constraint' });
    assert.deepStrictEqual(withDbtEdges(model(), [relationship(), constraint, relationship()], 'dev').edges.map((e) => e.origin), [
      'dbt-constraint',
    ]);
    const declared = model();
    declared.edges.push({ from: 'marts.Orders', fromColumns: ['Customer_ID'], to: 'customers', toColumns: ['id'] });
    assert.strictEqual(withDbtEdges(declared, [constraint, relationship()], 'dev'), declared);
  });
});
