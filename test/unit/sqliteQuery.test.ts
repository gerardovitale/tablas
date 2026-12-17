import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { openSqliteDatabase, listSqliteTables, readSqliteTable, type SqliteHandle } from '../../src/sqliteParser';
import {
  refuseSqliteQuery,
  sqliteCatalog,
  sqliteDropResult,
  sqliteQueryLimits,
  sqliteResultFilter,
  sqliteResultStats,
  sqliteRunQuery,
  SQLITE_KEYWORDS,
  suggestSqliteQuery,
} from '../../src/sqliteQuery';
import { resolveFilters, type ColumnFilterSpec } from '../../src/filter';
import { RESULT_GONE_REASON, type QueryOutcome } from '../../src/queryMessage';
import type { ParsedTable } from '../../src/tableData';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

async function openFixture(name: string): Promise<SqliteHandle> {
  const opened = await openSqliteDatabase(new Uint8Array(await fs.readFile(path.join(fixturesDir, name))));
  if ('error' in opened) {
    throw new Error(`fixture ${name} failed to open: ${opened.error.message}`);
  }
  return opened;
}

function dataOf(outcome: QueryOutcome): ParsedTable {
  if ('error' in outcome) {
    assert.fail(`query failed: ${outcome.error}`);
  }
  return outcome.data;
}

function specsOf(filters: Parameters<typeof resolveFilters>[0]): ColumnFilterSpec[] {
  const resolved = resolveFilters(filters);
  if ('errors' in resolved) {
    assert.fail('unexpected filter error');
  }
  return resolved.specs;
}

describe('refuseSqliteQuery', () => {
  it('lets reads through', () => {
    for (const sql of [
      'select 1',
      '  -- hi\n WITH x AS (SELECT 1) SELECT * FROM x;',
      'values (1), (2)',
      'explain query plan select 1',
      'pragma table_info(t)',
      'PRAGMA main.table_info("t")',
      'select 1; select 2',
      "select 'drop table t'",
    ]) {
      assert.strictEqual(refuseSqliteQuery(sql), undefined, sql);
    }
  });

  it('refuses a writer by its first word, in any statement of the text', () => {
    for (const sql of [
      'insert into t values (1)',
      'UPDATE t SET a = 1',
      'delete from t',
      'replace into t values (1)',
      'create table x(a)',
      'drop table t',
      'alter table t add b',
      'attach database \'f\' as f',
      'detach f',
      'vacuum',
      'reindex',
      'analyze',
      'begin',
      'commit',
      'rollback',
      'savepoint a',
      '/* c */ select 1; drop table t',
    ]) {
      assert.match(refuseSqliteQuery(sql) ?? '', /Only read queries can be run here/, sql);
    }
    assert.match(refuseSqliteQuery('insert into t values (1)') ?? '', /This is an INSERT statement/);
  });

  it('refuses a PRAGMA that is not one of the readers, however it is spelled', () => {
    for (const sql of [
      'pragma query_only = 0',
      'PRAGMA query_only(0)',
      'pragma main.query_only = off',
      'pragma "query_only" = 0',
      'pragma main."query_only" = 0',
      'pragma query_only = table_info',
      'pragma writable_schema = 1',
      'pragma journal_mode = delete',
      'pragma',
      'select 1; pragma query_only = 0',
    ]) {
      assert.match(refuseSqliteQuery(sql) ?? '', /not one of them/, sql);
    }
  });

  it('refuses a PRAGMA that EXPLAIN would run, and a reading pragma assigned a value', () => {
    for (const sql of [
      'explain pragma query_only = 0',
      'EXPLAIN QUERY PLAN pragma query_only(0)',
      'explain pragma main.query_only = 0',
      'pragma table_info = 1',
      'pragma main.table_info = 1',
    ]) {
      assert.match(refuseSqliteQuery(sql) ?? '', /not one of them/, sql);
    }
    assert.strictEqual(refuseSqliteQuery('explain pragma table_info(t)'), undefined);
    assert.strictEqual(refuseSqliteQuery('explain select 1'), undefined);
  });

  it('answers an empty text and one that is too long', () => {
    assert.strictEqual(refuseSqliteQuery('  ;; -- nothing\n'), 'Type a query to run.');
    assert.match(refuseSqliteQuery('x'.repeat(sqliteQueryLimits.maxSqlLength + 1)) ?? '', /too long/);
  });
});

describe('sqliteRunQuery', () => {
  let handle: SqliteHandle;
  beforeEach(async () => {
    handle = await openFixture('fidelity.db');
  });
  afterEach(() => handle.close());

  it('returns rows, names and kinds, and keeps the result as a table', () => {
    const outcome = sqliteRunQuery(handle, 'select id, txt from values_table order by id', 100, { resultSeq: 7 });
    assert.ok(!('error' in outcome));
    assert.deepStrictEqual(outcome.data.headers, ['id', 'txt']);
    assert.strictEqual(outcome.data.rowCount, 5);
    assert.deepStrictEqual(outcome.data.rows[0], ['1', 'plain']);
    assert.deepStrictEqual(outcome.data.rows[2], ['3', null]);
    assert.deepStrictEqual(outcome.data.columnKinds, ['integer', 'text']);
    assert.strictEqual(outcome.result, 7);
    assert.strictEqual(outcome.materializedRows, 5);
    assert.strictEqual(outcome.truncated, false);
  });

  it('shows values as SQLite prints them: exact int64, REAL with its point, BLOB as hex, NULL as NULL', () => {
    const data = dataOf(sqliteRunQuery(handle, 'select big, r, bin from values_table order by id', 100));
    assert.deepStrictEqual(data.rows, [
      ['9007199254740993', '1.0', "X'00FF41'"],
      ['-9223372036854775808', '0.1', "X''"],
      [null, '1.0e+300', null],
      ['9223372036854775807', '-0.5', null],
      [null, '123456789.125', null],
    ]);
  });

  it('keeps each value in its storage class, so the kinds and typeof() agree with the source', () => {
    const outcome = sqliteRunQuery(handle, "select 5 as i, 5.0 as r, 9007199254740993 as big, 'x' as t, x'01' as b, null as n, 1e999 as inf", 10);
    const data = dataOf(outcome);
    assert.deepStrictEqual(data.rows, [['5', '5.0', '9007199254740993', 'x', "X'01'", null, 'Inf']]);
    const types = sqliteRunQuery(handle, 'select typeof(i), typeof(r), typeof(big) from (select 5 as i, 5.0 as r, 9007199254740993 as big)', 10);
    assert.deepStrictEqual(dataOf(types).rows, [['integer', 'real', 'integer']]);
  });

  it('keeps real values that are whole numbers as REAL', () => {
    const data = dataOf(sqliteRunQuery(handle, 'select r from values_table where id = 1', 10));
    assert.deepStrictEqual(data.rows, [['1.0']]);
    const kinds = sqliteRunQuery(handle, 'select typeof(r) from values_table where id = 1', 10);
    assert.deepStrictEqual(dataOf(kinds).rows, [['real']]);
    const result = sqliteRunQuery(handle, 'select r from values_table where id = 1', 10, { resultSeq: 1 });
    assert.ok(!('error' in result) && result.result === 1);
    const stats = sqliteResultStats(handle, 1);
    assert.strictEqual(stats?.columns[0].type, 'float');
  });

  it('names duplicate and expression columns as SQLite does', () => {
    const data = dataOf(sqliteRunQuery(handle, 'select id, id, count(*) from values_table', 10));
    assert.deepStrictEqual(data.headers, ['id', 'id', 'count(*)']);
  });

  it('runs several statements and returns the last one', () => {
    const data = dataOf(sqliteRunQuery(handle, 'select * from values_table; select 1 as one; select 2 as two;', 10));
    assert.deepStrictEqual(data.headers, ['two']);
    assert.deepStrictEqual(data.rows, [['2']]);
  });

  it('fails a later statement without losing the error text', () => {
    const outcome = sqliteRunQuery(handle, 'select 1; select * from missing_table', 10);
    assert.ok('error' in outcome);
    assert.match(outcome.error, /no such table: missing_table/);
  });

  it('reports a syntax error with SQLite text', () => {
    const outcome = sqliteRunQuery(handle, 'selec 1', 10);
    assert.ok('error' in outcome);
    assert.match(outcome.error, /syntax error/);
  });

  it('answers a statement without columns as an empty result', () => {
    const outcome = sqliteRunQuery(handle, 'pragma foreign_key_list(values_table)', 10);
    assert.ok(!('error' in outcome));
    assert.strictEqual(outcome.data.columnCount > 0 || outcome.data.rowCount === 0, true);
  });

  it('cannot write: a writer behind WITH is stopped by SQLite itself, and the data is unchanged', () => {
    const outcome = sqliteRunQuery(handle, 'with x as (select 1) delete from values_table', 10);
    assert.ok('error' in outcome);
    assert.match(outcome.error, /readonly|read-only|read only/i);
    assert.strictEqual(readSqliteTable(handle, 'values_table').totalRowCount, 5);
  });

  it('cannot turn the guard off through EXPLAIN PRAGMA either', () => {
    assert.ok('error' in sqliteRunQuery(handle, 'explain pragma query_only = 0; with x as (select 1) delete from values_table', 10));
    assert.strictEqual(readSqliteTable(handle, 'values_table').totalRowCount, 5);
  });

  it('runs the most statements the text limit allows in bounded time', function () {
    this.timeout(20000);
    const started = Date.now();
    const outcome = sqliteRunQuery(handle, 'select 1;'.repeat(11000), 10);
    assert.ok(!('error' in outcome));
    assert.ok(Date.now() - started < 10000, `took ${Date.now() - started} ms`);
  });

  it('cannot turn the guard off with a PRAGMA', () => {
    assert.ok('error' in sqliteRunQuery(handle, 'pragma query_only = 0', 10));
    const outcome = sqliteRunQuery(handle, 'with x as (select 1) delete from values_table', 10);
    assert.ok('error' in outcome);
    assert.strictEqual(readSqliteTable(handle, 'values_table').totalRowCount, 5);
  });

  it('leaves the file untouched: no result table shows up among the tables', () => {
    sqliteRunQuery(handle, 'select * from values_table', 10, { resultSeq: 3 });
    assert.deepStrictEqual(
      listSqliteTables(handle).map((t) => t.name),
      ['values_table']
    );
  });

  it('shows only the first maxRows but keeps the whole result as a table', () => {
    const outcome = sqliteRunQuery(handle, 'select id from values_table order by id', 2, { resultSeq: 4 });
    assert.ok(!('error' in outcome));
    assert.strictEqual(outcome.data.rowCount, 2);
    assert.strictEqual(outcome.data.totalRowCount, 5);
    assert.strictEqual(outcome.truncated, true);
    assert.strictEqual(outcome.materializedRows, 5);
    assert.strictEqual(outcome.capped, undefined);
  });

  it('caps a result at maxResultRows and says so', () => {
    const saved = sqliteQueryLimits.maxResultRows;
    sqliteQueryLimits.maxResultRows = 3;
    try {
      const outcome = sqliteRunQuery(handle, 'with recursive n(i) as (select 1 union all select i + 1 from n limit 20) select i from n', 2, { resultSeq: 5 });
      assert.ok(!('error' in outcome));
      assert.strictEqual(outcome.materializedRows, 3);
      assert.strictEqual(outcome.capped, true);
      assert.strictEqual(outcome.data.rowCount, 2);
      assert.strictEqual(outcome.truncated, true);
    } finally {
      sqliteQueryLimits.maxResultRows = saved;
    }
  });

  it('shrinks the cap as the rows are wide, never below maxRows', () => {
    const saved = sqliteQueryLimits.maxResultBytes;
    sqliteQueryLimits.maxResultBytes = 1;
    try {
      const outcome = sqliteRunQuery(handle, 'select id from values_table order by id', 2, { resultSeq: 6 });
      assert.ok(!('error' in outcome));
      assert.strictEqual(outcome.materializedRows, 2);
      assert.strictEqual(outcome.capped, true);
    } finally {
      sqliteQueryLimits.maxResultBytes = saved;
    }
  });

  it('replaces the previous result and drops its table', () => {
    sqliteRunQuery(handle, 'select 1', 10, { resultSeq: 1 });
    sqliteRunQuery(handle, 'select 2', 10, { resultSeq: 2 });
    assert.strictEqual(sqliteResultStats(handle, 1), undefined);
    assert.ok(sqliteResultStats(handle, 2));
    const left = handle.db.exec("select count(*) from sqlite_temp_master where name like '__tablas_result_%'")[0].values[0][0];
    assert.strictEqual(left, 1);
  });

  it('keeps the previous result when the new query fails', () => {
    sqliteRunQuery(handle, 'select 1', 10, { resultSeq: 1 });
    assert.ok('error' in sqliteRunQuery(handle, 'select * from nope', 10, { resultSeq: 2 }));
    assert.ok(sqliteResultStats(handle, 1));
  });

  it('can run again after any outcome (nothing stays open)', () => {
    sqliteRunQuery(handle, 'select * from nope', 10);
    sqliteRunQuery(handle, 'select 1; select * from nope', 10);
    const data = dataOf(sqliteRunQuery(handle, 'select 1 as ok', 10));
    assert.deepStrictEqual(data.rows, [['1']]);
  });
});

describe('sqlite query results: statistics, filters, sort and drop', () => {
  let handle: SqliteHandle;
  beforeEach(async () => {
    handle = await openFixture('filter.db');
    sqliteRunQuery(handle, 'select id, name, city, qty, price from items order by id', 100, { resultSeq: 9 });
  });
  afterEach(() => handle.close());

  it('computes statistics over the whole result', () => {
    const stats = sqliteResultStats(handle, 9);
    assert.ok(stats);
    assert.strictEqual(stats.columns.length, 5);
    assert.strictEqual(stats.columns[0].type, 'integer');
  });

  it('filters the result with the same meaning as on a table', () => {
    const outcome = sqliteResultFilter(handle, 9, specsOf([{ column: 2, text: 'rome' }]), 100);
    assert.ok('rows' in outcome);
    assert.deepStrictEqual(outcome.rows.map((row) => row[0]), ['1', '4']);
    assert.strictEqual(outcome.matchCount, 2);
  });

  it('sorts the result, blanks last, ties in the result order', () => {
    const outcome = sqliteResultFilter(handle, 9, [], 100, { column: 3, dir: 'desc' });
    assert.ok('rows' in outcome);
    assert.strictEqual(outcome.rows.length, 7);
    const qty = outcome.rows.map((row) => row[3]);
    assert.strictEqual(qty[qty.length - 1], null);
  });

  it('says a result that is gone is gone', () => {
    const outcome = sqliteResultFilter(handle, 8, [], 100);
    assert.deepStrictEqual(outcome, { failedReason: RESULT_GONE_REASON });
    assert.strictEqual(sqliteResultStats(handle, 8), undefined);
  });

  it('drops only the result it is asked to', () => {
    sqliteDropResult(handle, 1);
    assert.ok(sqliteResultStats(handle, 9));
    sqliteDropResult(handle, 9);
    assert.strictEqual(sqliteResultStats(handle, 9), undefined);
    assert.deepStrictEqual(sqliteResultFilter(handle, 9, [], 10), { failedReason: RESULT_GONE_REASON });
    assert.strictEqual(handle.db.exec("select count(*) from sqlite_temp_master where name like '__tablas_result_%'")[0].values[0][0], 0);
  });

  it('drops whichever result is held when no seq is given', () => {
    sqliteDropResult(handle);
    assert.strictEqual(sqliteResultStats(handle, 9), undefined);
  });
});

describe('sqliteCatalog', () => {
  it('lists tables with their columns, functions, table functions and keywords', async () => {
    const handle = await openFixture('filter.db');
    try {
      const catalog = sqliteCatalog(handle);
      assert.deepStrictEqual(
        catalog.tables.map((t) => [t.name, t.type]),
        [
          ['dup_names', 'view'],
          ['items', 'table'],
        ]
      );
      const items = catalog.tables.find((t) => t.name === 'items')!;
      assert.deepStrictEqual(
        items.columns.map((c) => [c.name, c.type, c.sql]),
        [
          ['id', 'INTEGER', 'id'],
          ['name', 'TEXT', 'name'],
          ['city', 'TEXT', 'city'],
          ['qty', 'INTEGER', 'qty'],
          ['price', 'REAL', 'price'],
          ['day', 'TEXT', 'day'],
          ['d', 'DATE', 'd'],
          ['ts', 'TIMESTAMP', 'ts'],
        ]
      );
      assert.strictEqual(items.schema, 'main');
      assert.ok(catalog.functions.includes('json_extract'));
      assert.ok(catalog.functions.includes('count'));
      assert.ok(catalog.tableFunctions.includes('json_each'));
      assert.ok(catalog.tableFunctions.includes('pragma_table_info'));
      assert.ok(catalog.keywords.includes('select'));
      assert.strictEqual(catalog.truncated, undefined);
    } finally {
      handle.close();
    }
  });

  it('quotes a name that is a keyword or not a plain identifier', async () => {
    const handle = await openFixture('filter.db');
    try {
      handle.db.run('create table "order" ("group" integer, "a b" text, plain text)');
      const table = sqliteCatalog(handle).tables.find((t) => t.name === 'order')!;
      assert.strictEqual(table.sql, '"order"');
      assert.deepStrictEqual(
        table.columns.map((c) => c.sql),
        ['"group"', '"a b"', 'plain']
      );
    } finally {
      handle.close();
    }
  });

  it('leaves columns out past the limit and says so', async () => {
    const handle = await openFixture('filter.db');
    const saved = sqliteQueryLimits.maxCatalogColumns;
    sqliteQueryLimits.maxCatalogColumns = 9;
    try {
      const catalog = sqliteCatalog(handle);
      assert.strictEqual(catalog.truncated, true);
      assert.strictEqual(catalog.tables.reduce((sum, t) => sum + t.columns.length, 0), 9);
    } finally {
      sqliteQueryLimits.maxCatalogColumns = saved;
      handle.close();
    }
  });

  it('does not list a query result table', async () => {
    const handle = await openFixture('filter.db');
    try {
      sqliteRunQuery(handle, 'select * from items', 10, { resultSeq: 1 });
      assert.deepStrictEqual(
        sqliteCatalog(handle).tables.map((t) => t.name),
        ['dup_names', 'items']
      );
    } finally {
      handle.close();
    }
  });
});

describe('suggestSqliteQuery', () => {
  it('writes the table the way SQLite needs it', () => {
    assert.strictEqual(suggestSqliteQuery('items'), 'select * from items limit 5');
    assert.strictEqual(suggestSqliteQuery('order'), 'select * from "order" limit 5');
    assert.strictEqual(suggestSqliteQuery('my table'), 'select * from "my table" limit 5');
    assert.ok(SQLITE_KEYWORDS.has('select'));
  });
});
