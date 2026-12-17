import * as assert from 'assert';
import initSqlJs from 'sql.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { statsHooks, statsLimits, STATS_TOO_LARGE_REASON } from '../../src/columnStats';
import {
  listSqliteTables,
  openSqliteDatabase,
  parseSqlite,
  readSqliteTable,
  sqliteTableFilter,
  sqliteTableStats,
  type SqliteHandle,
} from '../../src/sqliteParser';
import {
  filterLimits,
  FILTER_FAILED_REASON,
  FILTER_TOO_LARGE_REASON,
  FILTER_UNKNOWN_COLUMN_REASON,
  resolveFilters,
  SORT_TOO_LARGE_REASON,
  type ColumnFilterSpec,
} from '../../src/filter';
import { FILTER_CASES, idsOf } from './filterCases';
import { SORT_CASES } from './sortCases';

// Use process.cwd() (always the project root) to locate fixtures regardless
// of whether we're running via ts-node or compiled JS in out/.
const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

async function fixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await fs.readFile(path.join(fixturesDir, name)));
}

async function openFixture(name: string): Promise<SqliteHandle> {
  const opened = await openSqliteDatabase(await fixtureBytes(name));
  if ('error' in opened) {
    throw new Error(`fixture ${name} failed to open: ${opened.error.message}`);
  }
  return opened;
}

describe('parseSqlite', () => {
  describe('empty content', () => {
    it('returns success with empty data for 0-byte content', async () => {
      const result = await parseSqlite(new Uint8Array());
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables, []);
        assert.strictEqual(result.data.selectedTable, '');
        assert.deepStrictEqual(result.data.data.headers, []);
        assert.strictEqual(result.data.data.rowCount, 0);
        assert.strictEqual(result.data.data.columnCount, 0);
      }
    });
  });

  describe('simple.db', () => {
    it('lists the one table and selects it by default', async () => {
      const result = await parseSqlite(await fixtureBytes('simple.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables, [{ name: 'people', type: 'table' }]);
        assert.strictEqual(result.data.selectedTable, 'people');
      }
    });

    it('parses correct headers, row and column count', async () => {
      const result = await parseSqlite(await fixtureBytes('simple.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.headers, ['id', 'name', 'score', 'active']);
        assert.strictEqual(result.data.data.rowCount, 3);
        assert.strictEqual(result.data.data.columnCount, 4);
        assert.strictEqual(result.data.data.totalRowCount, 3);
      }
    });

    it('shows INTEGER/TEXT/REAL columns as SQLite prints them (a whole REAL keeps its .0)', async () => {
      const result = await parseSqlite(await fixtureBytes('simple.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.rows[0], ['1', 'Alice', '9.5', '1']);
        assert.deepStrictEqual(result.data.data.rows[1], ['2', 'Bob', '4.0', '0']);
      }
    });
  });

  describe('maxRows', () => {
    it('truncates rows and reports the true total via totalRowCount', async () => {
      const result = await parseSqlite(await fixtureBytes('simple.db'), 2);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rows.length, 2);
        assert.strictEqual(result.data.data.rowCount, 2);
        assert.strictEqual(result.data.data.totalRowCount, 3);
      }
    });

    it('is a no-op when maxRows exceeds the actual row count', async () => {
      const result = await parseSqlite(await fixtureBytes('simple.db'), 100);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rowCount, 3);
        assert.strictEqual(result.data.data.totalRowCount, 3);
      }
    });

    it('clamps a negative maxRows to 1 row instead of an invalid LIMIT', async () => {
      const result = await parseSqlite(await fixtureBytes('simple.db'), -1);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rowCount, 1);
        assert.deepStrictEqual(result.data.data.rows[0], ['1', 'Alice', '9.5', '1']);
      }
    });

    it('floors a fractional maxRows', async () => {
      const result = await parseSqlite(await fixtureBytes('simple.db'), 1.9);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rowCount, 1);
      }
    });
  });

  describe('empty.db', () => {
    it('returns headers from the prepared statement with zero rows', async () => {
      const result = await parseSqlite(await fixtureBytes('empty.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.headers, ['id', 'label']);
        assert.strictEqual(result.data.data.rowCount, 0);
        assert.strictEqual(result.data.data.columnCount, 2);
      }
    });
  });

  describe('multi-table.db', () => {
    it('lists tables and the view, ordered by name, distinguishing type', async () => {
      const result = await parseSqlite(await fixtureBytes('multi-table.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables, [
          { name: 'customer_totals', type: 'view' },
          { name: 'customers', type: 'table' },
          { name: 'orders', type: 'table' },
        ]);
      }
    });

    it('defaults to the first table alphabetically', async () => {
      const result = await parseSqlite(await fixtureBytes('multi-table.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.selectedTable, 'customer_totals');
      }
    });

    it('reads an explicitly selected table', async () => {
      const result = await parseSqlite(await fixtureBytes('multi-table.db'), undefined, 'orders');
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.selectedTable, 'orders');
        assert.strictEqual(result.data.data.rowCount, 3);
      }
    });

    it('reads a view like any other table', async () => {
      const result = await parseSqlite(await fixtureBytes('multi-table.db'), undefined, 'customer_totals');
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.headers, ['name', 'total']);
        assert.strictEqual(result.data.data.rowCount, 2);
      }
    });

    it('falls back to the first table when an unknown table name is requested', async () => {
      const result = await parseSqlite(await fixtureBytes('multi-table.db'), undefined, 'nonexistent');
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.selectedTable, 'customer_totals');
      }
    });
  });

  describe('nulls.db', () => {
    it('renders NULL cells as null, not the empty string', async () => {
      const result = await parseSqlite(await fixtureBytes('nulls.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rows[0][1], null);
        assert.strictEqual(result.data.data.rows[1][0], null);
        assert.strictEqual(result.data.data.rows[1][1], null);
        assert.strictEqual(result.data.data.rows[2][1], 'x');
      }
    });
  });

  describe('no-tables.db', () => {
    it('returns success with an empty table list for a valid but empty database', async () => {
      const result = await parseSqlite(await fixtureBytes('no-tables.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables, []);
        assert.strictEqual(result.data.selectedTable, '');
        assert.strictEqual(result.data.data.columnCount, 0);
      }
    });
  });

  describe('corrupt.db', () => {
    it('returns a clean failure for a non-sqlite file, not a throw', async () => {
      const result = await parseSqlite(await fixtureBytes('corrupt.db'));
      assert.strictEqual(result.success, false);
      if (!result.success) {
        assert.strictEqual(result.errors[0].type, 'SqliteError');
        assert.strictEqual(result.errors[0].code, 'NotASqliteFile');
        assert.match(result.errors[0].message, /It looks like a text file\.$/);
      }
    });
  });

  describe('a DuckDB database under a .db name', () => {
    it('says it looks like DuckDB, not just that the header is missing', async () => {
      const result = await parseSqlite(await fixtureBytes('duckdb-content.db'));
      assert.strictEqual(result.success, false);
      if (!result.success) {
        assert.strictEqual(result.errors[0].code, 'NotASqliteFile');
        assert.match(result.errors[0].message, /It looks like a DuckDB database\.$/);
      }
    });
  });
});

describe('openSqliteDatabase / listSqliteTables / readSqliteTable', () => {
  it('keeps the handle open across multiple readSqliteTable calls', async () => {
    const handle = await openFixture('multi-table.db');
    try {
      const tables = listSqliteTables(handle);
      assert.strictEqual(tables.length, 3);

      const customers = readSqliteTable(handle, 'customers');
      assert.strictEqual(customers.rowCount, 2);

      const orders = readSqliteTable(handle, 'orders');
      assert.strictEqual(orders.rowCount, 3);
    } finally {
      handle.close();
    }
  });

  it('quotes table names safely, even ones containing a double quote', async () => {
    // Not exercised via any committed fixture (sqlite_master names never
    // contain a raw quote there) -- proves quoteIdentifier's escaping
    // doesn't produce broken SQL for a table name SQLite itself allows.
    const handle = await openFixture('empty.db');
    try {
      handle.db.run('CREATE TABLE "wei""rd" (x INTEGER)');
      handle.db.run('INSERT INTO "wei""rd" VALUES (1)');
      const result = readSqliteTable(handle, 'wei"rd');
      assert.strictEqual(result.rowCount, 1);
      assert.deepStrictEqual(result.rows[0], ['1']);
    } finally {
      handle.close();
    }
  });
});

describe('cell text: what SQLite itself prints', () => {
  async function tableWith(column: string, values: string[]) {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run(`CREATE TABLE t (v ${column})`);
    for (const value of values) {
      db.run(`INSERT INTO t VALUES (${value})`);
    }
    const bytes = db.export();
    db.close();
    return bytes;
  }

  it('prints REALs and INTEGERs exactly as CAST(.. AS TEXT) does, past 2^53 too', async () => {
    const values = [
      '0.1', '1.0', '-0.5', '1e300', '1e-7', '123456789.125', '0.30000000000000004', '1e15', '-0.0', '2.5e-308',
      '9007199254740993', '-9223372036854775808', '9223372036854775807', '0',
    ];
    const bytes = await tableWith('', values);
    const result = await parseSqlite(bytes);
    assert.ok(result.success);
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const expected = db.exec('SELECT CAST(v AS TEXT) FROM t')[0].values.map((row) => [row[0]]);
    db.close();
    assert.deepStrictEqual(result.data.data.rows, expected);
    assert.strictEqual(result.data.data.rows[1][0], '1.0');
    assert.strictEqual(result.data.data.rows[10][0], '9007199254740993');
  });

  it('shows a BLOB as X\'..\' and keeps NULL and text apart', async () => {
    const result = await parseSqlite(await tableWith('', ["x'00ff10'", "x''", 'NULL', "''", "'00ff10'"]));
    assert.ok(result.success);
    assert.deepStrictEqual(result.data.data.rows, [["X'00FF10'"], ["X''"], [null], [''], ['00ff10']]);
  });
});

describe('sqliteTableStats', () => {
  async function withHandle<T>(name: string, fn: (handle: SqliteHandle) => T | Promise<T>): Promise<T> {
    const opened = await openSqliteDatabase(await fixtureBytes(name));
    assert.ok(!('error' in opened));
    const handle = opened as SqliteHandle;
    try {
      return await fn(handle);
    } finally {
      handle.close();
    }
  }

  async function silenced<T>(fn: (reported: unknown[]) => T | Promise<T>): Promise<T> {
    const original = statsHooks.onError;
    const reported: unknown[] = [];
    statsHooks.onError = (err) => {
      reported.push(err);
    };
    try {
      return await fn(reported);
    } finally {
      statsHooks.onError = original;
    }
  }

  function statsFor(name: string, table: string) {
    return withHandle(name, (handle) => sqliteTableStats(handle, table));
  }

  it('computes column stats for simple.db', async () => {
    const stats = (await statsFor('simple.db', 'people'))!;
    assert.deepStrictEqual(
      stats.columns.map((c) => c.type),
      ['integer', 'text', 'float', 'integer']
    );
    assert.strictEqual(stats.columns[0].min, '1');
    assert.strictEqual(stats.columns[0].max, '3');
    assert.strictEqual(stats.columns[0].mean, 2);
    assert.deepStrictEqual(stats.columns[0].histogram, { lo: 1, hi: 3, counts: [1, 1, 1] });
    assert.strictEqual(stats.columns[2].min, '4');
    assert.strictEqual(stats.columns[2].max, '9.5');
    // 0/1 flag: one bin per value.
    assert.deepStrictEqual(stats.columns[3].histogram, { lo: 0, hi: 1, counts: [1, 2] });
  });

  it('counts NULLs (nulls.db)', async () => {
    const stats = (await statsFor('nulls.db', 'readings'))!;
    assert.strictEqual(stats.columns[0].nullCount, 1);
    assert.strictEqual(stats.columns[1].nullCount, 2);
    assert.strictEqual(stats.columns[1].distinctCount, 1);
  });

  it('gives zero-row stats with empty-typed columns (empty.db)', async () => {
    const stats = (await statsFor('empty.db', 'items'))!;
    assert.deepStrictEqual(stats.columns, [
      { type: 'empty', nullCount: 0, distinctCount: 0, nativeType: 'INTEGER' },
      { type: 'empty', nullCount: 0, distinctCount: 0, nativeType: 'TEXT' },
    ]);
  });

  it('reports declared types, and none for a view column that is an expression (multi-table.db)', async () => {
    const orders = (await statsFor('multi-table.db', 'orders'))!;
    assert.deepStrictEqual(orders.columns.map((c) => c.nativeType), ['INTEGER', 'INTEGER', 'REAL']);
    const view = (await statsFor('multi-table.db', 'customer_totals'))!;
    // The view's second column is SUM(..): SQLite declares no type for it.
    assert.strictEqual(view.columns[1].nativeType, undefined);
  });

  it('computes stats for a view as well as tables (multi-table.db)', async () => {
    const view = (await statsFor('multi-table.db', 'customer_totals'))!;
    assert.strictEqual(view.columns.length, 2);
    assert.strictEqual(view.columns[1].type, 'float');
    const orders = (await statsFor('multi-table.db', 'orders'))!;
    assert.strictEqual(orders.columns[2].max, '42');
  });

  describe('stats.db', () => {
    let columns: NonNullable<Awaited<ReturnType<typeof statsFor>>>['columns'];
    before(async () => {
      columns = (await statsFor('stats.db', 'mixed'))!.columns;
    });

    it('keeps exact text for INTEGERs beyond 2^53', () => {
      assert.strictEqual(columns[1].type, 'integer');
      assert.strictEqual(columns[1].min, '1');
      assert.strictEqual(columns[1].max, '9007199254740993');
    });

    it('types by storage class, not declared type', () => {
      assert.strictEqual(columns[2].type, 'float');
      assert.strictEqual(columns[3].type, 'text');
      // declared with no type, holds integer + text + real
      assert.deepStrictEqual(columns[4], { type: 'mixed', nullCount: 1, distinctCount: 3 });
    });

    it('reports BLOB columns as unsummarised with only a null count', () => {
      assert.deepStrictEqual(columns[5], { type: 'other', nullCount: 2, nativeType: 'BLOB' });
    });

    it('reports an all-NULL column as empty', () => {
      assert.deepStrictEqual(columns[6], { type: 'empty', nullCount: 5, distinctCount: 0, nativeType: 'TEXT' });
    });

    it('handles identifiers containing double quotes', () => {
      assert.strictEqual(columns[7].type, 'integer');
      assert.strictEqual(columns[7].max, '50');
    });

    it('buckets float histograms with the max value in the last bin', () => {
      const hist = columns[2].histogram!;
      assert.strictEqual(hist.counts.length, 10);
      assert.strictEqual(hist.counts[9], 1); // ratio 10.0
      assert.strictEqual(
        hist.counts.reduce((a, b) => a + b, 0),
        4
      );
    });

    it('is JSON-safe', () => {
      assert.deepStrictEqual(JSON.parse(JSON.stringify(columns)), columns);
    });

    it('covers a view over the table', async () => {
      const view = (await statsFor('stats.db', 'label_counts'))!;
      assert.strictEqual(view.columns[0].nullCount, 1);
      assert.strictEqual(view.columns[1].max, '2');
    });
  });

  it('covers the whole table, however many rows readSqliteTable returns', async () => {
    await withHandle('stats.db', (handle) => {
      const shown = readSqliteTable(handle, 'mixed', 1);
      assert.strictEqual(shown.rowCount, 1);
      assert.strictEqual('stats' in shown, false, 'stats are no longer attached to the rows');
      assert.strictEqual(sqliteTableStats(handle, 'mixed')!.columns[0].max, '5');
    });
  });

  it('reuses the cached result when a table is asked about again on the same handle', async () => {
    await withHandle('stats.db', (handle) => {
      const first = sqliteTableStats(handle, 'mixed');
      assert.ok(first);
      assert.strictEqual(sqliteTableStats(handle, 'mixed'), first);
    });
  });

  it('skips stats with a reason when the table exceeds the cell cap', async () => {
    const original = statsLimits.sqliteMaxCells;
    try {
      statsLimits.sqliteMaxCells = 4;
      assert.deepStrictEqual(await statsFor('simple.db', 'people'), {
        columns: [],
        skippedReason: STATS_TOO_LARGE_REASON,
      });
    } finally {
      statsLimits.sqliteMaxCells = original;
    }
  });

  describe('when the stats query fails', () => {
    /** A handle whose aggregate queries throw, counting how often they were attempted. */
    function failingHandle(handle: SqliteHandle): { failing: SqliteHandle; attempts: () => number } {
      const realExec = handle.db.exec.bind(handle.db);
      let attempts = 0;
      const failing: SqliteHandle = {
        close: handle.close,
        db: new Proxy(handle.db, {
          get(target, prop) {
            if (prop === 'exec') {
              return (sql: string, params?: never) => {
                if (sql.includes('typeof(')) {
                  attempts++;
                  throw new Error('boom');
                }
                return realExec(sql, params);
              };
            }
            const value = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
      };
      return { failing, attempts: () => attempts };
    }

    it('reports through statsHooks and returns undefined instead of throwing', async () => {
      await silenced((reported) =>
        withHandle('simple.db', (handle) => {
          const { failing } = failingHandle(handle);
          assert.strictEqual(sqliteTableStats(failing, 'people'), undefined);
          assert.strictEqual(reported.length, 1);
          assert.strictEqual((reported[0] as Error).message, 'boom');
          // ...and the table itself still reads fine.
          assert.strictEqual(readSqliteTable(failing, 'people').rowCount, 3);
        })
      );
    });

    it('remembers the failure instead of re-running the aggregates on every ask', async () => {
      await silenced((reported) =>
        withHandle('simple.db', (handle) => {
          const { failing, attempts } = failingHandle(handle);
          sqliteTableStats(failing, 'people');
          sqliteTableStats(failing, 'people');
          sqliteTableStats(failing, 'people');
          assert.strictEqual(attempts(), 1);
          assert.strictEqual(reported.length, 1);
        })
      );
    });
  });

  it('remembers a skipped (too large) result too', async () => {
    const original = statsLimits.sqliteMaxCells;
    try {
      statsLimits.sqliteMaxCells = 4;
      await withHandle('simple.db', (handle) => {
        const first = sqliteTableStats(handle, 'people');
        statsLimits.sqliteMaxCells = 1_000_000; // would now succeed if recomputed
        assert.strictEqual(sqliteTableStats(handle, 'people'), first);
        assert.strictEqual(first?.skippedReason, STATS_TOO_LARGE_REASON);
      });
    } finally {
      statsLimits.sqliteMaxCells = original;
    }
  });

  it('gives an unknown table no stats, reported rather than thrown', async () => {
    await silenced(async (reported) => {
      await withHandle('simple.db', (handle) => {
        assert.strictEqual(sqliteTableStats(handle, 'no_such_table'), undefined);
        assert.strictEqual(reported.length, 1);
      });
    });
  });
});

describe('sqliteTableFilter', () => {
  async function withHandle<T>(name: string, fn: (handle: SqliteHandle) => T | Promise<T>): Promise<T> {
    const handle = await openFixture(name);
    try {
      return await fn(handle);
    } finally {
      handle.close();
    }
  }

  function specsOf(filters: Parameters<typeof resolveFilters>[0]): ColumnFilterSpec[] {
    const resolved = resolveFilters(filters);
    if ('errors' in resolved) {
      assert.fail('unexpected filter error');
    }
    return resolved.specs;
  }

  async function silenced<T>(fn: () => T | Promise<T>): Promise<T> {
    const original = statsHooks.log;
    statsHooks.log = () => undefined;
    try {
      return await fn();
    } finally {
      statsHooks.log = original;
    }
  }

  for (const c of FILTER_CASES) {
    it(c.name, () =>
      withHandle('filter.db', (handle) => {
        const outcome = sqliteTableFilter(handle, 'items', specsOf(c.filters), 100);
        assert.ok(!('failedReason' in outcome), 'failedReason' in outcome ? outcome.failedReason : '');
        assert.deepStrictEqual(idsOf(outcome.rows), c.ids);
        assert.strictEqual(outcome.matchCount, c.ids.length);
      }));
  }

  it('caps the returned rows at maxRows but counts every match', () =>
    withHandle('filter.db', (handle) => {
      const outcome = sqliteTableFilter(handle, 'items', specsOf([{ column: 3, text: '>=1' }]), 2);
      assert.ok(!('failedReason' in outcome));
      assert.strictEqual(outcome.rows.length, 2);
      assert.strictEqual(outcome.matchCount, 6);
    }));

  it('returns the same cell text as readSqliteTable', () =>
    withHandle('filter.db', (handle) => {
      const outcome = sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: 'e' }]), 100);
      assert.ok(!('failedReason' in outcome));
      const all = readSqliteTable(handle, 'items').rows;
      assert.deepStrictEqual(outcome.rows, all.filter((row) => (row[1] ?? '').toLowerCase().includes('e')));
    }));

  it('can be run repeatedly on one handle with different filters', () =>
    withHandle('filter.db', (handle) => {
      const first = sqliteTableFilter(handle, 'items', specsOf([{ column: 2, text: 'rome' }]), 100);
      const second = sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: '=bob' }]), 100);
      const third = sqliteTableFilter(handle, 'items', specsOf([{ column: 2, text: 'rome' }]), 100);
      assert.ok(!('failedReason' in first) && !('failedReason' in second) && !('failedReason' in third));
      assert.deepStrictEqual(idsOf(first.rows), [1, 4]);
      assert.deepStrictEqual(idsOf(second.rows), [2]);
      assert.deepStrictEqual(idsOf(third.rows), [1, 4]);
    }));

  it('handles a view whose columns share a name', () =>
    withHandle('filter.db', (handle) => {
      const outcome = sqliteTableFilter(handle, 'dup_names', specsOf([{ column: 1, text: '=bob' }]), 100);
      assert.ok(!('failedReason' in outcome));
      assert.deepStrictEqual(outcome.rows, [['2', 'bob']]);
    }));

  it('treats SQL metacharacters in a filter as plain text', () =>
    withHandle('filter.db', (handle) => {
      const evil = `'; DROP TABLE items; --`;
      const outcome = sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: evil }]), 100);
      assert.ok(!('failedReason' in outcome));
      assert.strictEqual(outcome.matchCount, 0);
      assert.strictEqual(readSqliteTable(handle, 'items').rowCount, 7);
    }));

  it('refuses a filter on a column the table does not have', () =>
    withHandle('filter.db', (handle) => {
      const outcome = sqliteTableFilter(handle, 'items', specsOf([{ column: 99, text: 'x' }]), 100);
      assert.deepStrictEqual(outcome, { failedReason: FILTER_UNKNOWN_COLUMN_REASON });
    }));

  it('reports an unknown table as a failed filter, without throwing', () =>
    silenced(() =>
      withHandle('filter.db', (handle) => {
        const outcome = sqliteTableFilter(handle, 'no_such_table', specsOf([{ column: 0, text: '1' }]), 100);
        assert.deepStrictEqual(outcome, { failedReason: FILTER_FAILED_REASON });
      })));

  it('reports a failure to register its SQL function as a failed filter, without throwing', () =>
    withHandle('filter.db', async (real) => {
      // A fresh handle object, so the per-handle registration really runs (and fails).
      const broken: SqliteHandle = {
        close: () => undefined,
        db: new Proxy(real.db, {
          get(target, prop) {
            if (prop === 'create_function') {
              return () => {
                throw new Error('create_function failed');
              };
            }
            const value = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
      };
      const outcome = await silenced(() => sqliteTableFilter(broken, 'items', specsOf([{ column: 1, text: 'a' }]), 100));
      assert.deepStrictEqual(outcome, { failedReason: FILTER_FAILED_REASON });
    }));

  it('reports a closed database as a failed filter, without throwing', async () => {
    const handle = await openFixture('filter.db');
    handle.close();
    const outcome = await silenced(() => sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: 'a' }]), 100));
    assert.deepStrictEqual(outcome, { failedReason: FILTER_FAILED_REASON });
  });

  it('refuses a table over the cell cap, before running the query', () =>
    withHandle('filter.db', (handle) => {
      const original = filterLimits.sqliteMaxCells;
      filterLimits.sqliteMaxCells = 5; // 7 rows x 1 filtered column
      try {
        const outcome = sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: 'a' }]), 100);
        assert.deepStrictEqual(outcome, { failedReason: FILTER_TOO_LARGE_REASON });
      } finally {
        filterLimits.sqliteMaxCells = original;
      }
    }));

  it('counts the cap per filtered column', () =>
    withHandle('filter.db', (handle) => {
      const original = filterLimits.sqliteMaxCells;
      filterLimits.sqliteMaxCells = 10; // 7 x 1 fits, 7 x 2 does not
      try {
        const one = sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: 'a' }]), 100);
        const two = sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: 'a' }, { column: 2, text: 'o' }]), 100);
        assert.ok(!('failedReason' in one));
        assert.deepStrictEqual(two, { failedReason: FILTER_TOO_LARGE_REASON });
      } finally {
        filterLimits.sqliteMaxCells = original;
      }
    }));

  it('filters a view and a table with a zero-row result', () =>
    withHandle('stats.db', (handle) => {
      assert.deepStrictEqual(sqliteTableFilter(handle, 'empty_table', specsOf([{ column: 0, text: '1' }]), 10), { rows: [], matchCount: 0 });
      const view = sqliteTableFilter(handle, 'label_counts', specsOf([{ column: 0, text: '=a' }]), 10);
      assert.ok(!('failedReason' in view));
      assert.deepStrictEqual(view.rows, [['a', '2']]);
    }));

  describe('with a sort', () => {
    /** A one-off database: table `t` (id INTEGER, v untyped) holding `values` (SQL literals) in order. */
    async function sortTable(values: string[]): Promise<SqliteHandle> {
      const SQL = await initSqlJs();
      const db = new SQL.Database();
      db.run('CREATE TABLE t (id INTEGER, v)');
      values.forEach((value, i) => db.run(`INSERT INTO t VALUES (${i + 1}, ${value})`));
      db.run('CREATE VIEW t_view AS SELECT v, id FROM t');
      const bytes = db.export();
      db.close();
      const opened = await openSqliteDatabase(bytes);
      assert.ok(!('error' in opened));
      return opened;
    }

    for (const c of SORT_CASES) {
      it(c.name, () =>
        withHandle('filter.db', (handle) => {
          const outcome = sqliteTableFilter(handle, 'items', specsOf(c.filters ?? []), 100, c.sort);
          assert.ok(!('failedReason' in outcome), 'failedReason' in outcome ? outcome.failedReason : '');
          assert.deepStrictEqual(idsOf(outcome.rows), c.ids);
          assert.strictEqual(outcome.matchCount, c.ids.length);
        }));
    }

    it('orders mixed storage classes the SQLite way: numbers, text, BLOBs, then NULL and empty', async () => {
      const handle = await sortTable(["'b'", '10', 'NULL', "''", '9', "'B'", '2.5', "x'00'", "'10'"]);
      try {
        const asc = sqliteTableFilter(handle, 't', [], 100, { column: 1, dir: 'asc' });
        assert.ok(!('failedReason' in asc));
        assert.deepStrictEqual(idsOf(asc.rows), [7, 5, 2, 9, 6, 1, 8, 3, 4]);
        const desc = sqliteTableFilter(handle, 't', [], 100, { column: 1, dir: 'desc' });
        assert.ok(!('failedReason' in desc));
        // NULL and '' are the same blank: they tie, so they keep their row order here too.
        assert.deepStrictEqual(idsOf(desc.rows), [8, 1, 6, 9, 2, 5, 7, 3, 4]);
      } finally {
        handle.close();
      }
    });

    it('orders text by code point, characters above U+FFFF last', async () => {
      const handle = await sortTable(["'😀'", "'～'", "'z'"]);
      try {
        const outcome = sqliteTableFilter(handle, 't', [], 100, { column: 1, dir: 'asc' });
        assert.ok(!('failedReason' in outcome));
        assert.deepStrictEqual(outcome.rows.map((row) => row[1]), ['z', '～', '😀']);
      } finally {
        handle.close();
      }
    });

    it('keeps ties in the row order of a view, with and without a filter', async () => {
      const handle = await sortTable(Array.from({ length: 300 }, (_, i) => String(i % 3)));
      try {
        const all = sqliteTableFilter(handle, 't_view', [], 1000, { column: 0, dir: 'desc' });
        assert.ok(!('failedReason' in all));
        const expected = [2, 1, 0].flatMap((v) => Array.from({ length: 100 }, (_, k) => String(k * 3 + v + 1)));
        assert.deepStrictEqual(all.rows.map((row) => row[1]), expected);
        const some = sqliteTableFilter(handle, 't_view', specsOf([{ column: 1, text: '>150' }]), 1000, { column: 0, dir: 'asc' });
        assert.ok(!('failedReason' in some));
        assert.strictEqual(some.matchCount, 150);
        assert.deepStrictEqual(some.rows.slice(0, 3).map((row) => row[1]), ['151', '154', '157']);
        // The table itself breaks ties by its rowid, which is the same order.
        const table = sqliteTableFilter(handle, 't', [], 1000, { column: 1, dir: 'desc' });
        assert.ok(!('failedReason' in table));
        assert.deepStrictEqual(table.rows.map((row) => row[0]), expected);
      } finally {
        handle.close();
      }
    });

    it('keeps ties in row order in a table without a rowid, or whose columns take its names', async () => {
      const SQL = await initSqlJs();
      const db = new SQL.Database();
      db.run('CREATE TABLE no_rowid (k INTEGER PRIMARY KEY, v) WITHOUT ROWID');
      db.run('CREATE TABLE shadowed (rowid TEXT, _rowid_ TEXT, v)');
      for (let i = 1; i <= 60; i++) {
        db.run(`INSERT INTO no_rowid VALUES (${i}, ${i % 2})`);
        // The columns named like the rowid hold values in the opposite order: a tie-break on them would show.
        db.run(`INSERT INTO shadowed VALUES ('${String(100 - i).padStart(3, '0')}', '${String(100 - i).padStart(3, '0')}', ${i % 2})`);
      }
      const bytes = db.export();
      db.close();
      const opened = await openSqliteDatabase(bytes);
      assert.ok(!('error' in opened));
      try {
        const noRowid = sqliteTableFilter(opened, 'no_rowid', [], 100, { column: 1, dir: 'asc' });
        assert.ok(!('failedReason' in noRowid));
        assert.deepStrictEqual(idsOf(noRowid.rows).slice(0, 4), [2, 4, 6, 8]);
        const shadowed = sqliteTableFilter(opened, 'shadowed', [], 100, { column: 2, dir: 'asc' });
        assert.ok(!('failedReason' in shadowed));
        assert.deepStrictEqual(shadowed.rows.slice(0, 3).map((row) => row[0]), ['098', '096', '094']);
      } finally {
        opened.close();
      }
    });

    it('takes the first maxRows of the sorted rows and counts every match', () =>
      withHandle('filter.db', (handle) => {
        const sorted = sqliteTableFilter(handle, 'items', [], 2, { column: 4, dir: 'desc' });
        assert.ok(!('failedReason' in sorted));
        assert.deepStrictEqual(idsOf(sorted.rows), [4, 2]);
        assert.strictEqual(sorted.matchCount, 7);
        const filtered = sqliteTableFilter(handle, 'items', specsOf([{ column: 3, text: '>=1' }]), 2, { column: 3, dir: 'asc' });
        assert.ok(!('failedReason' in filtered));
        assert.deepStrictEqual(idsOf(filtered.rows), [7, 5]);
        assert.strictEqual(filtered.matchCount, 6);
      }));

    it('refuses to sort a table over the sort cap', () =>
      withHandle('filter.db', (handle) => {
        const original = filterLimits.sqliteMaxSortRows;
        filterLimits.sqliteMaxSortRows = 6; // 7 rows
        try {
          const outcome = sqliteTableFilter(handle, 'items', [], 100, { column: 1, dir: 'asc' });
          assert.deepStrictEqual(outcome, { failedReason: SORT_TOO_LARGE_REASON });
          // A filter alone is still fine.
          assert.ok(!('failedReason' in sqliteTableFilter(handle, 'items', specsOf([{ column: 1, text: 'a' }]), 100)));
        } finally {
          filterLimits.sqliteMaxSortRows = original;
        }
      }));

    it('counts the matches against the sort cap for a table, every row for a view', () =>
      withHandle('filter.db', (handle) => {
        const original = filterLimits.sqliteMaxSortRows;
        filterLimits.sqliteMaxSortRows = 2; // 7 rows; `rome` matches 2, `o` matches more
        try {
          const few = sqliteTableFilter(handle, 'items', specsOf([{ column: 2, text: 'rome' }]), 100, { column: 0, dir: 'desc' });
          assert.ok(!('failedReason' in few), 'the table sorts only its 2 matches');
          assert.deepStrictEqual(idsOf(few.rows), [4, 1]);
          assert.strictEqual(few.matchCount, 2);
          const many = sqliteTableFilter(handle, 'items', specsOf([{ column: 2, text: 'o' }]), 100, { column: 0, dir: 'desc' });
          assert.deepStrictEqual(many, { failedReason: SORT_TOO_LARGE_REASON });
          // A view numbers all 7 rows before filtering, so the same filter does not help it.
          const view = sqliteTableFilter(handle, 'dup_names', specsOf([{ column: 1, text: 'rome' }]), 100, { column: 0, dir: 'asc' });
          assert.deepStrictEqual(view, { failedReason: SORT_TOO_LARGE_REASON });
        } finally {
          filterLimits.sqliteMaxSortRows = original;
        }
      }));

    it('refuses a sort on a column the table does not have', () =>
      withHandle('filter.db', (handle) => {
        const outcome = sqliteTableFilter(handle, 'items', [], 100, { column: 8, dir: 'asc' });
        assert.deepStrictEqual(outcome, { failedReason: FILTER_UNKNOWN_COLUMN_REASON });
      }));

    it('sorts a view whose columns share a name', () =>
      withHandle('filter.db', (handle) => {
        const outcome = sqliteTableFilter(handle, 'dup_names', [], 100, { column: 1, dir: 'asc' });
        assert.ok(!('failedReason' in outcome));
        assert.deepStrictEqual(outcome.rows.slice(0, 2), [['1', 'Alice'], ['4', 'CAROL']]);
      }));
  });
});

describe('readSqliteTable column kinds', () => {
  async function withTable(sql: string[], read: (handle: SqliteHandle) => void): Promise<void> {
    const handle = await openFixture('empty.db');
    try {
      for (const statement of sql) {
        handle.db.run(statement);
      }
      read(handle);
    } finally {
      handle.close();
    }
  }

  it('reads the kind from the stored values, not from the declared type', async () => {
    await withTable(
      [
        'CREATE TABLE t (i INTEGER, r REAL, s TEXT, d INTEGER, n INTEGER, m)',
        "INSERT INTO t VALUES (1, 1.5, 'a', 'oops', NULL, 1)",
        "INSERT INTO t VALUES (2, 2, 'b', 3, NULL, 'x')",
      ],
      (handle) => {
        // d is declared INTEGER but holds text; m holds both; n only NULLs.
        assert.deepStrictEqual(readSqliteTable(handle, 't').columnKinds, ['integer', 'float', 'text', 'mixed', 'empty', 'mixed']);
      }
    );
  });

  it('counts only the rows it sends', async () => {
    await withTable(['CREATE TABLE t (n)', 'INSERT INTO t VALUES (1), (2), (\'x\')'], (handle) => {
      assert.deepStrictEqual(readSqliteTable(handle, 't', 2).columnKinds, ['integer']);
    });
  });

  it('is empty for every column of an empty table', async () => {
    await withTable(['CREATE TABLE t (a INTEGER, b TEXT)'], (handle) => {
      assert.deepStrictEqual(readSqliteTable(handle, 't').columnKinds, ['empty', 'empty']);
    });
  });

  it('covers a table wider than one chunk of columns, and a view with duplicate names', async () => {
    const columns = Array.from({ length: 300 }, (_, i) => `c${i} ${i % 2 === 0 ? 'INTEGER' : 'TEXT'}`);
    const values = Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? String(i) : `'v${i}'`));
    await withTable(
      [
        `CREATE TABLE wide (${columns.join(', ')})`,
        `INSERT INTO wide VALUES (${values.join(', ')})`,
        'CREATE TABLE a (x INTEGER)',
        'INSERT INTO a VALUES (1)',
        'CREATE VIEW dup AS SELECT x, x FROM a',
      ],
      (handle) => {
        const kinds = readSqliteTable(handle, 'wide').columnKinds;
        assert.strictEqual(kinds?.length, 300);
        assert.ok(kinds?.every((kind, i) => kind === (i % 2 === 0 ? 'integer' : 'text')));
        assert.deepStrictEqual(readSqliteTable(handle, 'dup').columnKinds, ['integer', 'integer']);
      }
    );
  });
});
