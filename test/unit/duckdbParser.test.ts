import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DuckDBInstance } from '@duckdb/node-api';
import { statsHooks, statsLimits, STATS_TIMED_OUT_REASON } from '../../src/columnStats';
import {
  currentResultSeq,
  queryHooks,
  describeDuckdbOpenError,
  DUCKDB_INSTANCE_SETTINGS,
  DUCKDB_NEWER_FORMAT_CODE,
  DUCKDB_NOT_DUCKDB_CODE,
  duckdbDropResult,
  duckdbOpenErrorCode,
  duckdbResultFilter,
  duckdbResultStats,
  duckdbRunQuery,
  duckdbTableFilter,
  duckdbTableStats,
  isRetryableReloadFailure,
  listDuckdbTables,
  openDuckdbDatabase,
  parseDuckdb,
  queryLimits,
  readDuckdbTable,
  readSelectedTable,
  runExclusive,
  stringifyDuckdbCell,
  suggestQuery,
  type DuckdbHandle,
} from '../../src/duckdbParser';
import {
  filterLimits,
  filterStringRows,
  FILTER_FAILED_REASON,
  FILTER_TIMED_OUT_REASON,
  FILTER_UNKNOWN_COLUMN_REASON,
  resolveFilters,
  type ColumnFilterSpec,
} from '../../src/filter';
import { QUERY_CANCELLED_MESSAGE } from '../../src/queryMessage';
import { FILTER_CASES, idsOf } from './filterCases';
import { SORT_CASES, TYPED_TS_SORT } from './sortCases';

// Use process.cwd() (always the project root) to locate fixtures regardless
// of whether we're running via ts-node or compiled JS in out/.
const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

async function fixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await fs.readFile(path.join(fixturesDir, name)));
}

async function openFixture(name: string): Promise<DuckdbHandle> {
  const opened = await openDuckdbDatabase(await fixtureBytes(name));
  if ('error' in opened) {
    throw new Error(`fixture ${name} failed to open: ${opened.error.message}`);
  }
  return opened;
}

describe('parseDuckdb', () => {
  describe('empty content', () => {
    it('returns success with empty data for 0-byte content', async () => {
      const result = await parseDuckdb(new Uint8Array());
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

  describe('simple.duckdb', () => {
    it('lists the one table and selects it by default', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables, [{ name: 'people', type: 'table', approxRows: 3 }]);
        assert.strictEqual(result.data.selectedTable, 'people');
      }
    });

    it('parses correct headers, row and column count', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.headers, ['id', 'name', 'score', 'active']);
        assert.strictEqual(result.data.data.rowCount, 3);
        assert.strictEqual(result.data.data.columnCount, 4);
        assert.strictEqual(result.data.data.totalRowCount, 3);
      }
    });

    it('shows INTEGER/VARCHAR/DOUBLE/BOOLEAN columns as DuckDB prints them (a whole DOUBLE keeps its .0)', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.rows[0], ['1', 'Alice', '9.5', 'true']);
        assert.deepStrictEqual(result.data.data.rows[1], ['2', 'Bob', '4.0', 'false']);
      }
    });
  });

  describe('maxRows', () => {
    it('truncates rows and reports the true total via totalRowCount', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.duckdb'), 2);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rows.length, 2);
        assert.strictEqual(result.data.data.rowCount, 2);
        assert.strictEqual(result.data.data.totalRowCount, 3);
      }
    });

    it('is a no-op when maxRows exceeds the actual row count', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.duckdb'), 100);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rowCount, 3);
        assert.strictEqual(result.data.data.totalRowCount, 3);
      }
    });

    it('clamps a negative maxRows to 1 row instead of an invalid LIMIT', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.duckdb'), -1);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rowCount, 1);
        assert.deepStrictEqual(result.data.data.rows[0], ['1', 'Alice', '9.5', 'true']);
      }
    });

    it('floors a fractional maxRows', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.duckdb'), 1.9);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rowCount, 1);
      }
    });
  });

  describe('empty.duckdb', () => {
    it('returns headers from the query with zero rows', async () => {
      const result = await parseDuckdb(await fixtureBytes('empty.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.headers, ['id', 'label']);
        assert.strictEqual(result.data.data.rowCount, 0);
        assert.strictEqual(result.data.data.columnCount, 2);
      }
    });
  });

  describe('multi-table.duckdb', () => {
    it('lists tables and the view, ordered by name, distinguishing type', async () => {
      const result = await parseDuckdb(await fixtureBytes('multi-table.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables, [
          { name: 'customer_totals', type: 'view' },
          { name: 'customers', type: 'table', approxRows: 2 },
          { name: 'orders', type: 'table', approxRows: 3 },
        ]);
      }
    });

    it('defaults to the first table alphabetically', async () => {
      const result = await parseDuckdb(await fixtureBytes('multi-table.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.selectedTable, 'customer_totals');
      }
    });

    it('reads an explicitly selected table', async () => {
      const result = await parseDuckdb(await fixtureBytes('multi-table.duckdb'), undefined, 'orders');
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.selectedTable, 'orders');
        assert.strictEqual(result.data.data.rowCount, 3);
      }
    });

    it('reads a view like any other table', async () => {
      const result = await parseDuckdb(
        await fixtureBytes('multi-table.duckdb'),
        undefined,
        'customer_totals'
      );
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.headers, ['name', 'total']);
        assert.strictEqual(result.data.data.rowCount, 2);
      }
    });

    it('falls back to the first table when an unknown table name is requested', async () => {
      const result = await parseDuckdb(
        await fixtureBytes('multi-table.duckdb'),
        undefined,
        'nonexistent'
      );
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.selectedTable, 'customer_totals');
      }
    });
  });

  describe('nulls.duckdb', () => {
    it('renders NULL cells as null, not the empty string', async () => {
      const result = await parseDuckdb(await fixtureBytes('nulls.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.data.data.rows[0][1], null);
        assert.strictEqual(result.data.data.rows[1][0], null);
        assert.strictEqual(result.data.data.rows[1][1], null);
        assert.strictEqual(result.data.data.rows[2][1], 'x');
      }
    });
  });

  describe('dates-and-decimals.duckdb', () => {
    it('stringifies DATE/DECIMAL/BIGINT without losing precision', async () => {
      const result = await parseDuckdb(await fixtureBytes('dates-and-decimals.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.data.rows[0], [
          '1',
          '2023-11-14',
          '1234.50',
          // Beyond Number.MAX_SAFE_INTEGER -- DuckDB's own JSON conversion
          // renders BIGINT as a string, so no precision is lost the way
          // sql.js's plain-number path would lose it.
          '9007199254740993',
        ]);
      }
    });
  });

  describe('no-tables.duckdb', () => {
    it('returns success with an empty table list for a valid but empty database', async () => {
      const result = await parseDuckdb(await fixtureBytes('no-tables.duckdb'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables, []);
        assert.strictEqual(result.data.selectedTable, '');
        assert.strictEqual(result.data.data.columnCount, 0);
      }
    });
  });

  describe('corrupt.duckdb', () => {
    it('returns a clean failure for a non-duckdb file, not a throw', async () => {
      const result = await parseDuckdb(await fixtureBytes('corrupt.duckdb'));
      assert.strictEqual(result.success, false);
      if (!result.success) {
        assert.strictEqual(result.errors[0].type, 'DuckdbError');
        assert.strictEqual(result.errors[0].code, 'OpenFailed');
        assert.match(result.errors[0].message, /^File does not look like a DuckDB database\. It looks like a text file\.\n\n/);
      }
    });
  });

  describe('files of another format', () => {
    it('refuses a SQLite file before DuckDB sees it, and a refresh does not retry that', async () => {
      // DuckDB would attach it through its sqlite extension (downloaded where missing).
      const result = await parseDuckdb(await fixtureBytes('simple.db'));
      assert.strictEqual(result.success, false);
      if (!result.success) {
        assert.strictEqual(result.errors[0].code, DUCKDB_NOT_DUCKDB_CODE);
        assert.match(result.errors[0].message, /is a SQLite database/);
      }
      assert.strictEqual(isRetryableReloadFailure(result), false);
    });

    it('names what a Parquet file looks like, keeping DuckDB\'s own text', async () => {
      const result = await parseDuckdb(await fixtureBytes('simple.parquet'));
      assert.strictEqual(result.success, false);
      if (!result.success) {
        const message = result.errors[0].message;
        assert.ok(message.startsWith('File does not look like a DuckDB database. It looks like a Parquet file.\n\n'), message);
        assert.ok(message.length > 80, 'DuckDB\'s own message follows');
      }
    });
  });

  describe('instance settings', () => {
    it('opens with extension auto-install off, so nothing is downloaded', async () => {
      const opened = await openDuckdbDatabase(await fixtureBytes('simple.duckdb'));
      assert.ok(!('error' in opened));
      try {
        const reader = await opened.connection.runAndReadAll(
          "SELECT current_setting('autoinstall_known_extensions') AS v"
        );
        assert.strictEqual(reader.getRowObjectsJson()[0].v, false);
        assert.deepStrictEqual(DUCKDB_INSTANCE_SETTINGS, { autoinstall_known_extensions: 'false' });
      } finally {
        opened.close();
      }
    });
  });

  describe('duckdb-content.db (a DuckDB database with a SQLite extension)', () => {
    it('opens by content: the name does not matter to the engine', async () => {
      const result = await parseDuckdb(await fixtureBytes('duckdb-content.db'));
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.deepStrictEqual(result.data.tables.map((t) => t.name), ['notebooks']);
        assert.strictEqual(result.data.data.rowCount, 2);
      }
    });
  });
});

describe('opening with the source\'s .wal', () => {
  // DuckDB keeps committed changes in `<file>.wal` until a checkpoint. A writer that
  // stays open (DuckDB's UI keeps `ui.db` open) can leave most of the data there.
  let root: string;
  let instance: DuckDBInstance;
  let writer: Awaited<ReturnType<DuckDBInstance['connect']>>;
  let dbPath: string;

  beforeEach(async () => {
    root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tablas-wal-'));
    dbPath = path.join(root, 'live.duckdb');
    instance = await DuckDBInstance.create(dbPath);
    writer = await instance.connect();
    await writer.run("SET checkpoint_threshold = '1TB'");
    await writer.run('CREATE TABLE t AS SELECT range AS i FROM range(10)');
    await writer.run('CHECKPOINT');
    await writer.run('INSERT INTO t SELECT range FROM range(1000)');
    await writer.run('CREATE TABLE only_in_wal (x INTEGER)');
  });
  afterEach(() => {
    writer.closeSync();
    instance.closeSync();
    fsSync.rmSync(root, { recursive: true, force: true });
  });

  const main = (): Uint8Array => new Uint8Array(fsSync.readFileSync(dbPath));
  const wal = (): Uint8Array => new Uint8Array(fsSync.readFileSync(`${dbPath}.wal`));

  async function rowsAndTables(opened: DuckdbHandle | { error: unknown }): Promise<[number, string[]]> {
    assert.ok(!('error' in opened), JSON.stringify(opened));
    const handle = opened as DuckdbHandle;
    try {
      const tables = (await listDuckdbTables(handle)).map((t) => t.name);
      const count = await handle.connection.runAndReadAll('SELECT count(*)::INTEGER AS n FROM t');
      return [count.getRowObjectsJson()[0].n as number, tables];
    } finally {
      handle.close();
    }
  }

  it('replays the WAL, read-only', async () => {
    const opened = await openDuckdbDatabase(main(), { fileName: 'live.duckdb', wal: wal() });
    assert.strictEqual('walDropped' in opened && opened.walDropped, false);
    const [rows, tables] = await rowsAndTables(opened);
    assert.strictEqual(rows, 1010);
    assert.deepStrictEqual(tables, ['only_in_wal', 't']);
  });

  it('shows the last checkpoint without it', async () => {
    const [rows, tables] = await rowsAndTables(await openDuckdbDatabase(main(), { fileName: 'live.duckdb' }));
    assert.strictEqual(rows, 10);
    assert.deepStrictEqual(tables, ['t']);
  });

  it('skips a torn last entry (a copy taken mid-commit)', async () => {
    const torn = wal().subarray(0, wal().byteLength - 37);
    const [rows] = await rowsAndTables(await openDuckdbDatabase(main(), { fileName: 'live.duckdb', wal: torn }));
    assert.strictEqual(rows, 1010);
  });

  it('opens without a WAL from another checkpoint instead of failing', async () => {
    // The writer checkpoints between our read of the file and our read of its WAL.
    const oldMain = main();
    await writer.run('CHECKPOINT');
    await writer.run('INSERT INTO t SELECT range FROM range(5)');
    const opened = await openDuckdbDatabase(oldMain, { fileName: 'live.duckdb', wal: wal() });
    assert.strictEqual('walDropped' in opened && opened.walDropped, true, 'says the WAL was left out');
    const [rows] = await rowsAndTables(opened);
    assert.strictEqual(rows, 10, 'the main file as it was, a little stale rather than not at all');
  });

  it('read WAL first: a bulk insert landing between the reads leaves a consistent copy', async () => {
    // A large insert writes its blocks into the main file and only their location into the
    // WAL. Read in that order (WAL, then main file), every block the WAL names is in the copy.
    const walFirst = wal();
    await writer.run("CREATE TABLE big AS SELECT range AS i, repeat('x', 20) || range AS s FROM range(600000)");
    const mainAfter = main();
    const opened = await openDuckdbDatabase(mainAfter, { fileName: 'live.duckdb', wal: walFirst });
    assert.ok(!('error' in opened), JSON.stringify(opened));
    const [rows] = await rowsAndTables(opened);
    assert.strictEqual(rows, 1010, 'what the WAL read first had committed');
  });

  it('read the other way round, the WAL can name blocks the copy does not have', async () => {
    // Why the provider reads the WAL first (see `OpenDuckdbOptions.wal`).
    const mainBefore = main();
    await writer.run("CREATE TABLE big AS SELECT range AS i, repeat('x', 20) || range AS s FROM range(600000)");
    const opened = await openDuckdbDatabase(mainBefore, { fileName: 'live.duckdb', wal: wal() });
    if ('error' in opened) {
      return; // refused outright: fine, as long as it never shows the table
    }
    try {
      await assert.rejects(opened.connection.runAndReadAll('SELECT sum(i) FROM big'));
    } catch (err) {
      // or the WAL was dropped and the table is not there at all
      assert.ok(opened.walDropped, String(err));
    } finally {
      opened.close();
    }
  });
});

describe('storage-v2.duckdb (written by DuckDB 2.x)', () => {
  it('opens a storage version 999 file, which engines before 2.0 reject', async () => {
    const result = await parseDuckdb(await fixtureBytes('storage-v2.duckdb'));
    assert.strictEqual(result.success, true);
    if (result.success) {
      assert.strictEqual(result.data.selectedTable, 'readings');
      assert.deepStrictEqual(result.data.data.headers, ['id', 'label']);
      assert.deepStrictEqual(result.data.data.rows, [
        ['1', 'a'],
        ['2', 'b'],
      ]);
    }
  });
});

describe('tables in several schemas (dbt-shaped warehouse)', () => {
  it('lists every schema, main first, naming only tables outside main as schema.table', async () => {
    const handle = await openFixture('schemas.duckdb');
    try {
      assert.deepStrictEqual(await listDuckdbTables(handle), [
        { name: 'raw_events', type: 'table', approxRows: 2 },
        { name: 'main_marts.orders', type: 'table', schema: 'main_marts', table: 'orders', approxRows: 2 },
        { name: 'main_staging.orders', type: 'table', schema: 'main_staging', table: 'orders', approxRows: 3 },
        { name: 'main_staging.stg_events', type: 'view', schema: 'main_staging', table: 'stg_events' },
        { name: 'my schema.odd "name"', type: 'table', schema: 'my schema', table: 'odd "name"', approxRows: 1 },
      ]);
    } finally {
      handle.close();
    }
  });

  it('selects the first table (main first) when none is asked for', async () => {
    const result = await parseDuckdb(await fixtureBytes('schemas.duckdb'));
    assert.strictEqual(result.success && result.data.selectedTable, 'raw_events');
  });

  it('reads the right table when two schemas share a table name', async () => {
    const marts = await parseDuckdb(await fixtureBytes('schemas.duckdb'), undefined, 'main_marts.orders');
    const staging = await parseDuckdb(await fixtureBytes('schemas.duckdb'), undefined, 'main_staging.orders');
    assert.ok(marts.success && staging.success);
    if (marts.success && staging.success) {
      assert.deepStrictEqual(marts.data.data.headers, ['id', 'total']);
      assert.deepStrictEqual(marts.data.data.rows, [['1', '19.99'], ['2', '5.5']]);
      assert.deepStrictEqual(staging.data.data.headers, ['id', 'status']);
      assert.strictEqual(staging.data.data.rowCount, 3);
    }
  });

  it('reads a view outside main and a table whose schema and name need quoting', async () => {
    const view = await parseDuckdb(await fixtureBytes('schemas.duckdb'), undefined, 'main_staging.stg_events');
    const odd = await parseDuckdb(await fixtureBytes('schemas.duckdb'), undefined, 'my schema.odd "name"');
    assert.ok(view.success && odd.success);
    if (view.success && odd.success) {
      assert.deepStrictEqual(view.data.data.rows, [['1', 'click'], ['2', 'view']]);
      assert.deepStrictEqual(odd.data.data.rows, [['7']]);
      assert.strictEqual(odd.data.tableError, undefined);
    }
  });

  it('falls back to the first table for a name that is not listed (bare name of a non-main table)', async () => {
    const result = await parseDuckdb(await fixtureBytes('schemas.duckdb'), undefined, 'orders');
    assert.strictEqual(result.success && result.data.selectedTable, 'raw_events');
  });

  it('computes statistics for a table outside main', async () => {
    const handle = await openFixture('schemas.duckdb');
    try {
      await listDuckdbTables(handle);
      const stats = await duckdbTableStats(handle, 'main_marts.orders');
      assert.strictEqual(stats?.columns.length, 2);
      assert.strictEqual(stats?.columns[1].type, 'float');
      assert.strictEqual(stats?.columns[1].max, '19.99');
    } finally {
      handle.close();
    }
  });

  it('filters a table outside main, and not the same-named table in another schema', async () => {
    const handle = await openFixture('schemas.duckdb');
    try {
      await listDuckdbTables(handle);
      const resolved = resolveFilters([{ column: 1, text: '=paid' }]);
      assert.ok('specs' in resolved);
      if ('specs' in resolved) {
        const outcome = await duckdbTableFilter(handle, 'main_staging.orders', resolved.specs, 100);
        assert.deepStrictEqual(outcome, {
          rows: [['2', 'paid'], ['3', 'paid']],
          matchCount: 2,
        });
      }
    } finally {
      handle.close();
    }
  });
});

describe('views that name their own catalog (dbt-duckdb writes warehouse.main.t into view SQL)', () => {
  // DuckDB names a database's catalog after its file. The viewer opens a temp copy, which
  // must therefore keep the source file's name, or such a view fails with
  // `schema "warehouse.main" does not exist`. qualified-views.duckdb is written by
  // DuckDB 1.x (scripts/generate-duckdb-legacy-fixtures.py): 2.x rewrites the
  // reference away when it creates the view, so a 2.x fixture cannot show the problem.
  async function readView(fileName?: string) {
    const opened = await openDuckdbDatabase(await fixtureBytes('qualified-views.duckdb'), { fileName });
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    try {
      return await readSelectedTable(opened, await listDuckdbTables(opened), 'stg_invoice_line');
    } finally {
      opened.close();
    }
  }

  async function catalogOf(fileName?: string): Promise<string> {
    const opened = await openDuckdbDatabase(await fixtureBytes('simple.duckdb'), { fileName });
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    try {
      return String((await opened.connection.runAndReadAll('SELECT current_database()')).getRowsJson()[0][0]);
    } finally {
      opened.close();
    }
  }

  it('reads such a view when the copy keeps the source file name', async () => {
    const result = await readView('warehouse.duckdb');
    assert.strictEqual(result.tableError, undefined);
    assert.deepStrictEqual(result.data.rows, [['1', 'a'], ['2', 'b']]);
  });

  it('fails with the exact error from the bug report when the copy has another name', async () => {
    const result = await readView();
    assert.match(
      result.tableError ?? '',
      /Table with name "warehouse\.main\.stg_invoice" does not exist because schema "warehouse\.main" does not exist/
    );
    assert.strictEqual(result.data.columnCount, 0);
  });

  it('gives the copy the catalog name DuckDB derives from the source file name', async () => {
    assert.strictEqual(await catalogOf('warehouse.duckdb'), 'warehouse');
    assert.strictEqual(await catalogOf('my warehouse.ddb'), 'my warehouse');
    // DuckDB takes what precedes the first dot, whatever the extension: the same name gives the same catalog.
    assert.strictEqual(await catalogOf('my.data.duckdb'), 'my');
    assert.strictEqual(await catalogOf(undefined), 'database');
  });

  it('keeps every copy inside its own private folder, whatever the name contains', async () => {
    const bytes = await fixtureBytes('simple.duckdb');
    for (const fileName of ['a/b\\c:d*e?.duckdb', '../../escape.duckdb', '', '.hidden', 'x'.repeat(400) + '.duckdb', undefined]) {
      const opened = await openDuckdbDatabase(bytes, { fileName });
      if ('error' in opened) {
        throw new Error(`${JSON.stringify(fileName)}: ${opened.error.message}`);
      }
      try {
        const dir = path.dirname(opened.tempFilePath!);
        assert.ok(path.basename(dir).startsWith('tablas-db-'), `${opened.tempFilePath!} is in a private tablas-db-* folder`);
        assert.strictEqual(path.dirname(path.dirname(opened.tempFilePath!)), path.dirname(dir));
        assert.strictEqual((await readDuckdbTable(opened, 'people')).rowCount, 3);
      } finally {
        opened.close();
      }
    }
  });

  it('removes the whole folder on close, and when opening fails', async () => {
    const before = () => fsSync.readdirSync(os.tmpdir()).filter((f) => f.startsWith('tablas-db-'));
    const existing = new Set(before());
    const opened = await openDuckdbDatabase(await fixtureBytes('simple.duckdb'), { fileName: 'simple.duckdb' });
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    const dir = path.dirname(opened.tempFilePath!);
    assert.strictEqual(fsSync.existsSync(dir), true);
    opened.close();
    assert.strictEqual(fsSync.existsSync(dir), false, 'the folder goes with the file');

    const failed = await openDuckdbDatabase(await fixtureBytes('corrupt.duckdb'), { fileName: 'corrupt.duckdb' });
    assert.ok('error' in failed);
    assert.deepStrictEqual(before().filter((f) => !existing.has(f)), [], 'a failed open leaves nothing behind');
  });
});

describe('views over files read by a relative path', () => {
  // A view like read_parquet('../data/x.parquet') is stored with the path as
  // written. The database is opened from a temp copy, so without a search
  // directory DuckDB looks next to the extension host's cwd and finds nothing.
  async function buildDb(root: string): Promise<Uint8Array> {
    fsSync.mkdirSync(path.join(root, 'data', 'sub'), { recursive: true });
    const dbPath = path.join(root, 'data', 'src.duckdb');
    const instance = await DuckDBInstance.create(dbPath);
    const connection = await instance.connect();
    try {
      await connection.run(
        `COPY (SELECT 1 AS id, 'a' AS label) TO '${path.join(root, 'data', 'sub', 'x.parquet')}' (FORMAT parquet)`
      );
      // CREATE VIEW binds the path now, so resolve it the way the producer's cwd would.
      await connection.run(`SET file_search_path = '${path.join(root, 'data')}'`);
      await connection.run("CREATE VIEW v AS SELECT * FROM read_parquet('../data/sub/*.parquet')");
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
    return new Uint8Array(fsSync.readFileSync(dbPath));
  }

  let root: string;
  beforeEach(() => {
    root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tablas-relpath-'));
  });
  afterEach(() => {
    fsSync.rmSync(root, { recursive: true, force: true });
  });

  it('resolves the path next to the source file when given its folder', async () => {
    const bytes = await buildDb(root);
    const opened = await openDuckdbDatabase(bytes, { searchDir: path.join(root, 'data') });
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    try {
      const tables = await listDuckdbTables(opened);
      const result = await readSelectedTable(opened, tables, 'v');
      assert.strictEqual(result.tableError, undefined);
      assert.deepStrictEqual(result.data.rows, [['1', 'a']]);
    } finally {
      opened.close();
    }
  });

  it('keeps the table list and reports the error for just that view when the files are not found', async () => {
    const bytes = await buildDb(root);
    const opened = await openDuckdbDatabase(bytes);
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    try {
      const tables = await listDuckdbTables(opened);
      const result = await readSelectedTable(opened, tables, 'v');
      assert.deepStrictEqual(result.tables.map((t) => t.name), ['v']);
      assert.strictEqual(result.selectedTable, 'v');
      assert.strictEqual(result.data.columnCount, 0);
      assert.ok(result.tableError && result.tableError.includes('No files found'));
    } finally {
      opened.close();
    }
  });

  it('skips a folder with a comma (file_search_path is comma-separated): opens, but the view stays unresolved', async () => {
    const bytes = await buildDb(root);
    // Without the guard this would set two bogus search folders, `<root>/data,x` split in two.
    const opened = await openDuckdbDatabase(bytes, { searchDir: path.join(root, 'data') + ',x' });
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    try {
      const result = await readSelectedTable(opened, await listDuckdbTables(opened), 'v');
      assert.ok(result.tableError && result.tableError.includes('No files found'));
    } finally {
      opened.close();
    }
  });
});

describe('describeDuckdbOpenError', () => {
  const newerStorage =
    'IO Error: Trying to read a database file with version number 999, but we can only read versions between 64 and 68.\n' +
    'The database file was created with an newer version of DuckDB.';

  it('adds an update hint naming the bundled version and keeps DuckDB\'s own text', () => {
    const out = describeDuckdbOpenError(newerStorage, 'v1.5.5');
    assert.ok(out.includes('newer DuckDB than the one built into Tablas'));
    assert.ok(out.includes('DuckDB v1.5.5'));
    assert.ok(out.endsWith(newerStorage));
  });

  it('does not claim a too-old file is newer', () => {
    const older =
      'IO Error: Trying to read a database file with version number 12, but we can only read versions between 64 and 68.\n' +
      'The database file was created with an older version of DuckDB.';
    assert.strictEqual(describeDuckdbOpenError(older, 'v2.0.0'), older);
  });

  it('leaves unrelated open errors unchanged', () => {
    const msg = 'IO Error: The file is not a valid DuckDB database file!';
    assert.strictEqual(describeDuckdbOpenError(msg, 'v2.0.0'), msg);
  });

  it('gives a newer-storage failure its own code, so a refresh does not retry it', () => {
    assert.strictEqual(duckdbOpenErrorCode(newerStorage), DUCKDB_NEWER_FORMAT_CODE);
    assert.strictEqual(duckdbOpenErrorCode('IO Error: The file is not a valid DuckDB database file!'), 'OpenFailed');
    const failure = (code: string) => ({ success: false as const, errors: [{ type: 'DuckdbError', code, message: 'x' }] });
    assert.strictEqual(isRetryableReloadFailure(failure('OpenFailed')), true);
    assert.strictEqual(isRetryableReloadFailure(failure('ReloadFailed')), true);
    assert.strictEqual(isRetryableReloadFailure(failure(DUCKDB_NEWER_FORMAT_CODE)), false);
  });
});

describe('openDuckdbDatabase / listDuckdbTables / readDuckdbTable', () => {
  it('keeps the handle open across multiple readDuckdbTable calls', async () => {
    const handle = await openFixture('multi-table.duckdb');
    try {
      const tables = await listDuckdbTables(handle);
      assert.strictEqual(tables.length, 3);

      const customers = await readDuckdbTable(handle, 'customers');
      assert.strictEqual(customers.rowCount, 2);

      const orders = await readDuckdbTable(handle, 'orders');
      assert.strictEqual(orders.rowCount, 3);
    } finally {
      handle.close();
    }
  });

  it('opens read-only, rejecting a write attempt against the handle', async () => {
    // openDuckdbDatabase always opens with access_mode: 'READ_ONLY' so the
    // viewer never mutates the source file (see the module comment) --
    // proves that guarantee actually holds rather than trusting the config
    // option name/value are correct.
    const handle = await openFixture('simple.duckdb');
    try {
      await assert.rejects(() => handle.connection.run('INSERT INTO people VALUES (4, 4, 4, 4)'));
    } finally {
      handle.close();
    }
  });

  it('quotes table names safely, even ones containing a double quote', async () => {
    // Not exercised via any committed fixture -- proves quoteIdentifier's
    // escaping doesn't produce broken SQL for a table name DuckDB itself
    // allows in a quoted identifier. openDuckdbDatabase always opens
    // read-only (see its comment), so the odd-named table has to be built
    // via a separate read-write instance first, mirroring how
    // scripts/generate-duckdb-fixtures.js builds fixtures.
    const buildPath = path.join(os.tmpdir(), `tablas-test-${Date.now()}.duckdb`);
    const buildInstance = await DuckDBInstance.create(buildPath);
    const buildConnection = await buildInstance.connect();
    try {
      await buildConnection.run('CREATE TABLE "wei""rd" (x INTEGER)');
      await buildConnection.run('INSERT INTO "wei""rd" VALUES (1)');
    } finally {
      buildConnection.closeSync();
      buildInstance.closeSync();
    }

    const bytes = new Uint8Array(fsSync.readFileSync(buildPath));
    fsSync.unlinkSync(buildPath);
    const opened = await openDuckdbDatabase(bytes);
    if ('error' in opened) {
      throw new Error(`failed to open: ${opened.error.message}`);
    }
    try {
      const result = await readDuckdbTable(opened, 'wei"rd');
      assert.strictEqual(result.rowCount, 1);
      assert.deepStrictEqual(result.rows[0], ['1']);
    } finally {
      opened.close();
    }
  });

  it('deletes its backing temp file on close', async () => {
    const handle = await openFixture('simple.duckdb');
    const tempFilePath = handle.tempFilePath!;
    assert.strictEqual(fsSync.existsSync(tempFilePath), true);
    handle.close();
    assert.strictEqual(fsSync.existsSync(tempFilePath), false);
  });
});

describe('stringifyDuckdbCell', () => {
  it('renders NULL as null', () => {
    assert.strictEqual(stringifyDuckdbCell(null), null);
  });

  it('renders numbers, booleans and strings via String()', () => {
    assert.strictEqual(stringifyDuckdbCell(9.5), '9.5');
    assert.strictEqual(stringifyDuckdbCell(42), '42');
    assert.strictEqual(stringifyDuckdbCell(true), 'true');
    assert.strictEqual(stringifyDuckdbCell('hello'), 'hello');
  });

  it('renders LIST/STRUCT-shaped values as JSON', () => {
    assert.strictEqual(stringifyDuckdbCell([1, 2, 3]), '[1,2,3]');
    assert.strictEqual(stringifyDuckdbCell({ a: 1, b: 'x' }), '{"a":1,"b":"x"}');
  });
});

describe('duckdbTableStats', () => {
  async function withHandle<T>(name: string, fn: (handle: DuckdbHandle) => Promise<T>): Promise<T> {
    const handle = await openFixture(name);
    try {
      return await fn(handle);
    } finally {
      handle.close();
    }
  }

  function statsFor(name: string, table: string) {
    return withHandle(name, (handle) => duckdbTableStats(handle, table));
  }

  async function silenced<T>(fn: (reported: unknown[]) => Promise<T>): Promise<T> {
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

  it('computes column stats for simple.duckdb', async () => {
    const stats = (await statsFor('simple.duckdb', 'people'))!;
    assert.deepStrictEqual(
      stats.columns.map((c) => c.type),
      ['integer', 'text', 'float', 'boolean']
    );
    assert.strictEqual(stats.columns[0].min, '1');
    assert.strictEqual(stats.columns[0].max, '3');
    assert.strictEqual(stats.columns[0].mean, 2);
    assert.deepStrictEqual(stats.columns[0].histogram, { lo: 1, hi: 3, counts: [1, 1, 1] });
    assert.strictEqual(stats.columns[2].min, '4');
    assert.strictEqual(stats.columns[2].max, '9.5');
    assert.strictEqual(stats.columns[3].distinctCount, 2);
  });

  it('counts NULLs (nulls.duckdb)', async () => {
    const stats = (await statsFor('nulls.duckdb', 'readings'))!;
    assert.strictEqual(stats.columns[0].nullCount, 1);
    assert.strictEqual(stats.columns[1].nullCount, 2);
    assert.strictEqual(stats.columns[1].distinctCount, 1);
  });

  it('keeps the schema type for a zero-row table (empty.duckdb)', async () => {
    const stats = (await statsFor('empty.duckdb', 'items'))!;
    assert.deepStrictEqual(stats.columns, [
      { type: 'integer', nullCount: 0, distinctCount: 0, nativeType: 'INTEGER' },
      { type: 'text', nullCount: 0, distinctCount: 0, nativeType: 'VARCHAR' },
    ]);
  });

  it("reports each column's DuckDB type, parameters included (dates-and-decimals.duckdb)", async () => {
    const stats = (await statsFor('dates-and-decimals.duckdb', 'events'))!;
    assert.deepStrictEqual(stats.columns.map((c) => c.nativeType), ['INTEGER', 'DATE', 'DECIMAL(10,2)', 'BIGINT']);
  });

  it('formats dates, decimals and BIGINTs exactly (dates-and-decimals.duckdb)', async () => {
    const stats = (await statsFor('dates-and-decimals.duckdb', 'events'))!;
    assert.deepStrictEqual(
      [stats.columns[1].type, stats.columns[1].min, stats.columns[1].max],
      ['date', '2023-11-14', '2023-11-14']
    );
    assert.strictEqual(stats.columns[2].type, 'float');
    assert.strictEqual(stats.columns[2].min, '1234.50');
    assert.strictEqual(stats.columns[3].type, 'integer');
    assert.strictEqual(stats.columns[3].max, '9007199254740993');
  });

  it('computes stats for a view as well as tables (multi-table.duckdb)', async () => {
    const view = (await statsFor('multi-table.duckdb', 'customer_totals'))!;
    assert.strictEqual(view.columns.length, 2);
    assert.strictEqual(view.columns[1].type, 'float');
  });

  describe('stats.duckdb', () => {
    let columns: NonNullable<Awaited<ReturnType<typeof statsFor>>>['columns'];
    before(async () => {
      columns = (await statsFor('stats.duckdb', 'mixed'))!.columns;
    });

    it('keeps exact text for BIGINT and HUGEINT extremes', () => {
      assert.strictEqual(columns[1].max, '9007199254740993');
      assert.strictEqual(columns[2].type, 'integer');
      assert.strictEqual(columns[2].max, '170141183460469231731687303715884105727');
      assert.ok(columns[2].histogram);
    });

    it('excludes NaN and Infinity from min/max/mean/histogram but counts them distinct', () => {
      const ratio = columns[3];
      assert.strictEqual(ratio.type, 'float');
      assert.strictEqual(ratio.min, '1.5');
      assert.strictEqual(ratio.max, '4');
      assert.strictEqual(ratio.distinctCount, 5);
      assert.ok(Number.isFinite(ratio.mean));
      assert.strictEqual(
        ratio.histogram!.counts.reduce((a, b) => a + b, 0),
        3
      );
    });

    it('formats DECIMAL extremes like the table cell', () => {
      assert.strictEqual(columns[4].min, '0.05');
      assert.strictEqual(columns[4].max, '10.00');
    });

    it('types booleans, dates, timestamps and strings', () => {
      assert.strictEqual(columns[5].type, 'boolean');
      assert.deepStrictEqual([columns[6].type, columns[6].min, columns[6].max], [
        'date',
        '2019-01-01',
        '2021-01-01',
      ]);
      assert.deepStrictEqual([columns[7].type, columns[7].min, columns[7].max], [
        'date',
        '2019-03-01 00:00:00',
        '2021-06-01 12:30:00',
      ]);
      assert.deepStrictEqual([columns[8].type, columns[8].min, columns[8].max], ['text', 'a', 'c']);
    });

    it('leaves BLOB and LIST columns unsummarised with only a null count', () => {
      assert.deepStrictEqual(columns[9], { type: 'other', nullCount: 3, nativeType: 'BLOB' });
      assert.deepStrictEqual(columns[10], { type: 'other', nullCount: 1, nativeType: 'INTEGER[]' });
    });

    it('keeps the schema type for an all-NULL column', () => {
      assert.deepStrictEqual(columns[11], { type: 'integer', nullCount: 6, distinctCount: 0, nativeType: 'INTEGER' });
    });

    it('handles identifiers containing double quotes', () => {
      assert.strictEqual(columns[12].max, '60');
    });

    it('is JSON-safe', () => {
      assert.deepStrictEqual(JSON.parse(JSON.stringify(columns)), columns);
    });

    it('covers a view over the table', async () => {
      const view = (await statsFor('stats.duckdb', 'label_counts'))!;
      assert.strictEqual(view.columns[0].nullCount, 1);
      assert.strictEqual(view.columns[1].max, '2');
    });
  });

  it('covers the whole table, however many rows readDuckdbTable returns', async () => {
    await withHandle('stats.duckdb', async (handle) => {
      const shown = await readDuckdbTable(handle, 'mixed', 1);
      assert.strictEqual(shown.rowCount, 1);
      assert.strictEqual('stats' in shown, false, 'stats are no longer attached to the rows');
      assert.strictEqual((await duckdbTableStats(handle, 'mixed'))!.columns[0].max, '6');
    });
  });

  it('reuses the cached result when a table is asked about again on the same handle', async () => {
    await withHandle('stats.duckdb', async (handle) => {
      const first = await duckdbTableStats(handle, 'mixed');
      assert.ok(first);
      assert.strictEqual(await duckdbTableStats(handle, 'mixed'), first);
    });
  });

  it('gives an unknown table no stats, reported rather than thrown', async () => {
    await silenced(async (reported) => {
      await withHandle('simple.duckdb', async (handle) => {
        assert.strictEqual(await duckdbTableStats(handle, 'no_such_table'), undefined);
        assert.strictEqual(reported.length, 1);
      });
    });
  });

  /**
   * A stand-in handle whose aggregate stats query (the only one containing
   * COUNT(DISTINCT)) hangs until interrupt() is called, so the timeout path is
   * exercised deterministically instead of by racing a real slow query. Every
   * other query passes through to the real connection.
   */
  function hangingStatsHandle(handle: DuckdbHandle) {
    let rejectPending: ((err: Error) => void) | undefined;
    const events: string[] = [];
    let aggregateStarts = 0;
    const connection = new Proxy(handle.connection, {
      get(target, prop) {
        if (prop === 'runAndReadAll') {
          return (sql: string, ...rest: unknown[]) => {
            if (sql.includes('COUNT(DISTINCT')) {
              aggregateStarts++;
              events.push('stats-start');
              return new Promise((_, reject) => {
                rejectPending = reject;
              });
            }
            events.push(sql.startsWith('SELECT COUNT(*) FROM') ? 'read-start' : 'other');
            return (target.runAndReadAll as (...args: unknown[]) => Promise<unknown>)(sql, ...rest);
          };
        }
        if (prop === 'interrupt') {
          return () => {
            events.push('interrupt');
            rejectPending?.(new Error('INTERRUPT Error'));
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const hanging: DuckdbHandle = { connection, tempFilePath: handle.tempFilePath!, close: handle.close };
    return { hanging, events, aggregateStarts: () => aggregateStarts };
  }

  describe('time budget', () => {
    async function withShortBudget<T>(fn: () => Promise<T>): Promise<T> {
      const original = statsLimits.duckdbTimeoutMs;
      statsLimits.duckdbTimeoutMs = 10;
      try {
        return await fn();
      } finally {
        statsLimits.duckdbTimeoutMs = original;
      }
    }

    it('gives up with a reason when the stats query exceeds it', () =>
      withShortBudget(() =>
        withHandle('simple.duckdb', async (handle) => {
          const { hanging, events } = hangingStatsHandle(handle);
          assert.deepStrictEqual(await duckdbTableStats(hanging, 'people'), {
            columns: [],
            skippedReason: STATS_TIMED_OUT_REASON,
          });
          assert.ok(events.includes('interrupt'));
          // the table itself is unaffected
          assert.strictEqual((await readDuckdbTable(hanging, 'people')).rowCount, 3);
        })
      ));

    it('remembers the timeout instead of re-running the scan on every ask', () =>
      withShortBudget(() =>
        withHandle('simple.duckdb', async (handle) => {
          const { hanging, aggregateStarts } = hangingStatsHandle(handle);
          const first = await duckdbTableStats(hanging, 'people');
          const second = await duckdbTableStats(hanging, 'people');
          assert.strictEqual(second, first);
          assert.strictEqual(aggregateStarts(), 1, 'the expensive scan must not be repeated');
        })
      ));

    it('interrupts only the stats query: a read queued behind it waits, then completes', () =>
      withShortBudget(() =>
        withHandle('simple.duckdb', async (handle) => {
          const { hanging, events } = hangingStatsHandle(handle);
          const statsPromise = duckdbTableStats(hanging, 'people');
          const readPromise = readDuckdbTable(hanging, 'people'); // queued behind the hanging stats
          const [stats, read] = await Promise.all([statsPromise, readPromise]);
          assert.strictEqual(stats?.skippedReason, STATS_TIMED_OUT_REASON);
          assert.strictEqual(read.rowCount, 3, 'the queued read must not be killed by the interrupt');
          // The read's first query only starts after the interrupt has fired.
          assert.ok(events.indexOf('read-start') > events.indexOf('interrupt'), events.join(','));
        })
      ));
  });

  describe('when the stats query fails outright', () => {
    function failingHandle(handle: DuckdbHandle) {
      let attempts = 0;
      const failing: DuckdbHandle = {
        tempFilePath: handle.tempFilePath!,
        close: handle.close,
        connection: new Proxy(handle.connection, {
          get(target, prop) {
            if (prop === 'runAndReadAll') {
              return (sql: string, ...rest: unknown[]) => {
                if (sql.includes('COUNT(DISTINCT')) {
                  attempts++;
                  return Promise.reject(new Error('boom'));
                }
                return (target.runAndReadAll as (...args: unknown[]) => Promise<unknown>)(sql, ...rest);
              };
            }
            const value = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
      };
      return { failing, attempts: () => attempts };
    }

    it('reports through statsHooks and returns undefined; the table still reads', () =>
      silenced((reported) =>
        withHandle('simple.duckdb', async (handle) => {
          const { failing } = failingHandle(handle);
          assert.strictEqual(await duckdbTableStats(failing, 'people'), undefined);
          assert.strictEqual(reported.length, 1);
          assert.strictEqual((reported[0] as Error).message, 'boom');
          assert.strictEqual((await readDuckdbTable(failing, 'people')).rowCount, 3);
        })
      ));

    it('remembers the failure instead of retrying it on every ask', () =>
      silenced((reported) =>
        withHandle('simple.duckdb', async (handle) => {
          const { failing, attempts } = failingHandle(handle);
          await duckdbTableStats(failing, 'people');
          await duckdbTableStats(failing, 'people');
          assert.strictEqual(attempts(), 1);
          assert.strictEqual(reported.length, 1);
        })
      ));
  });
});

describe('runExclusive', () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  it('runs operations on one handle strictly one after another, in call order', async () => {
    const handle = await openFixture('simple.duckdb');
    try {
      const log: string[] = [];
      let releaseFirst!: () => void;
      const first = runExclusive(handle, async () => {
        log.push('first:start');
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        log.push('first:end');
        return 1;
      });
      const second = runExclusive(handle, async () => {
        log.push('second:start');
        return 2;
      });
      await tick();
      await tick();
      assert.deepStrictEqual(log, ['first:start'], 'second must wait for first');
      releaseFirst();
      assert.deepStrictEqual(await Promise.all([first, second]), [1, 2]);
      assert.deepStrictEqual(log, ['first:start', 'first:end', 'second:start']);
    } finally {
      handle.close();
    }
  });

  it('keeps going after an operation rejects, and still rejects that caller', async () => {
    const handle = await openFixture('simple.duckdb');
    try {
      const failed = runExclusive(handle, async () => {
        throw new Error('nope');
      });
      const after = runExclusive(handle, async () => 'still ran');
      await assert.rejects(failed, /nope/);
      assert.strictEqual(await after, 'still ran');
    } finally {
      handle.close();
    }
  });

  it('does not make different handles wait for each other', async () => {
    const a = await openFixture('simple.duckdb');
    const b = await openFixture('simple.duckdb');
    try {
      let releaseA!: () => void;
      const blockedA = runExclusive(a, () => new Promise<void>((resolve) => {
        releaseA = resolve;
      }));
      assert.strictEqual(await runExclusive(b, async () => 'b ran'), 'b ran');
      releaseA();
      await blockedA;
    } finally {
      a.close();
      b.close();
    }
  });
});

describe('duckdbTableFilter', () => {
  async function withHandle<T>(name: string, fn: (handle: DuckdbHandle) => Promise<T>): Promise<T> {
    const handle = await openFixture(name);
    try {
      return await fn(handle);
    } finally {
      handle.close();
    }
  }

  /** Builds a throwaway database (openDuckdbDatabase is read-only, so it needs its own writable instance). */
  async function withInlineDb<T>(statements: string[], fn: (handle: DuckdbHandle) => Promise<T>): Promise<T> {
    const buildPath = path.join(os.tmpdir(), `tablas-filter-test-${process.pid}-${Date.now()}.duckdb`);
    const instance = await DuckDBInstance.create(buildPath);
    const connection = await instance.connect();
    try {
      for (const sql of statements) {
        await connection.run(sql);
      }
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
    const bytes = new Uint8Array(fsSync.readFileSync(buildPath));
    fsSync.unlinkSync(buildPath);
    const opened = await openDuckdbDatabase(bytes);
    if ('error' in opened) {
      throw new Error(opened.error.message);
    }
    try {
      return await fn(opened);
    } finally {
      opened.close();
    }
  }

  function specsOf(filters: Parameters<typeof resolveFilters>[0]): ColumnFilterSpec[] {
    const resolved = resolveFilters(filters);
    if ('errors' in resolved) {
      assert.fail('unexpected filter error');
    }
    return resolved.specs;
  }

  async function silenced<T>(fn: () => Promise<T>): Promise<T> {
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
      withHandle('filter.duckdb', async (handle) => {
        const outcome = await duckdbTableFilter(handle, 'items', specsOf(c.filters), 100);
        assert.ok(!('failedReason' in outcome), 'failedReason' in outcome ? outcome.failedReason : '');
        assert.deepStrictEqual(idsOf(outcome.rows), c.ids);
        assert.strictEqual(outcome.matchCount, c.ids.length);
      }));
  }

  it('caps the returned rows at maxRows but counts every match', () =>
    withHandle('filter.duckdb', async (handle) => {
      const outcome = await duckdbTableFilter(handle, 'items', specsOf([{ column: 3, text: '>=1' }]), 2);
      assert.ok(!('failedReason' in outcome));
      assert.strictEqual(outcome.rows.length, 2);
      assert.strictEqual(outcome.matchCount, 6);
    }));

  it('returns the same cell text as readDuckdbTable', () =>
    withHandle('filter.duckdb', async (handle) => {
      const outcome = await duckdbTableFilter(handle, 'items', specsOf([{ column: 1, text: 'e' }]), 100);
      assert.ok(!('failedReason' in outcome));
      const all = (await readDuckdbTable(handle, 'items')).rows;
      assert.deepStrictEqual(outcome.rows, all.filter((row) => (row[1] ?? '').toLowerCase().includes('e')));
    }));

  it('finds a whole-number DOUBLE by the text the table shows ("10.0", as DuckDB prints it)', () =>
    withHandle('filter.duckdb', async (handle) => {
      const shown = (await readDuckdbTable(handle, 'whole_numbers')).rows.map((r) => r[0]);
      assert.deepStrictEqual(shown, ['10.0', '20.0', null]);
      const equals = await duckdbTableFilter(handle, 'whole_numbers', specsOf([{ column: 0, text: '=10.0' }]), 10);
      assert.ok(!('failedReason' in equals));
      assert.deepStrictEqual(equals.rows, [['10.0']]);
      const bare = await duckdbTableFilter(handle, 'whole_numbers', specsOf([{ column: 0, text: '=10' }]), 10);
      assert.ok(!('failedReason' in bare));
      assert.strictEqual(bare.matchCount, 0, '= matches the text exactly; >= 10 is the numeric compare');
      const contains = await duckdbTableFilter(handle, 'whole_numbers', specsOf([{ column: 0, text: '0' }]), 10);
      assert.ok(!('failedReason' in contains));
      assert.strictEqual(contains.matchCount, 2);
    }));

  it('treats SQL metacharacters in a filter as plain text', () =>
    withHandle('filter.duckdb', async (handle) => {
      const evil = `'; DROP TABLE items; --`;
      const outcome = await duckdbTableFilter(handle, 'items', specsOf([{ column: 1, text: evil }]), 100);
      assert.ok(!('failedReason' in outcome));
      assert.strictEqual(outcome.matchCount, 0);
      assert.strictEqual((await readDuckdbTable(handle, 'items')).rowCount, 7);
    }));

  it('refuses a filter on a column the table does not have', () =>
    withHandle('filter.duckdb', async (handle) => {
      const outcome = await duckdbTableFilter(handle, 'items', specsOf([{ column: 99, text: 'x' }]), 100);
      assert.deepStrictEqual(outcome, { failedReason: FILTER_UNKNOWN_COLUMN_REASON });
    }));

  it('reports an unknown table as a failed filter, without throwing', () =>
    silenced(() =>
      withHandle('filter.duckdb', async (handle) => {
        const outcome = await duckdbTableFilter(handle, 'no_such_table', specsOf([{ column: 0, text: '1' }]), 100);
        assert.deepStrictEqual(outcome, { failedReason: FILTER_FAILED_REASON });
      })));

  it('gives the same answer as the JS engine over the displayed text, for every column type', () =>
    withInlineDb(
      [
        'CREATE TABLE t (label VARCHAR, dec DECIMAL(10,2), d DATE, f DOUBLE, flag BOOLEAN, ts TIMESTAMP, big BIGINT, iso VARCHAR)',
        // `iso` holds ISO-looking text in several shapes (T/Z suffix, space time, leading space, trailing text, not a date).
        `INSERT INTO t VALUES
           ('10', 1234.50, DATE '2024-01-15', 'NaN', true, TIMESTAMP '2024-01-15 10:30:00', 9007199254740993, '2024-01-15T10:30:00Z'),
           (' 7 ', 5.25, DATE '2023-01-01', 'Infinity', false, TIMESTAMP '2023-01-01 00:00:00', -5, ' 2024-01-15'),
           ('abc', NULL, NULL, 2.5, NULL, NULL, NULL, '2024-01-15x'),
           ('1e3', 0.5, DATE '2025-06-30', 10, true, TIMESTAMP '2025-06-30 23:59:59', 0, '2024-01-15 23:59:59'),
           ('', -3.10, DATE '2024-01-15', -0.5, false, TIMESTAMP '2024-01-15 10:30:00', 12, NULL),
           ('ÉCOLE', 100, DATE '2022-02-02', '-Infinity', NULL, NULL, 7, '2023-12-31')`,
      ],
      async (handle) => {
        const table = await readDuckdbTable(handle, 't');
        const texts: Array<[number, string[]]> = [
          [0, ['>5', '<=10', '<9999', '>=abc', '=10', '!=10', '=', '!=', 'é', '!1', '= 7 ', '\\1', '>=2024-01-01', '<2999-01-01']],
          [1, ['>1000', '<=5.25', '=1234.50', '>0', '<0', '5', '!.', '>=2024-01-01']],
          [2, ['>=2024-01-01', '<2024-01-01', '>5', '=', '!=', '2024', '=2024-01-15', '<=2023-01-01', '<=2024-01-15', '>2024-01-15', '>=2025-06-30', '<2022-02-02']],
          [3, ['>2', '<=10', '=10', '=2.5', 'nan', 'inf', '>-1', '=-0.5', '!5', '<=2024-01-15']],
          [4, ['=true', 'false', '=', '!=', '!true']],
          [5, ['>=2024-01-15 10:30:00', '<2024-01-01', '2024', '=', '>5', '<=2024-01-15', '>2024-01-15', '>=2025-06-30', '<=2023-01-01']],
          [6, ['>0', '<=7', '=9007199254740993', '9007', '=', '<-1', '>=2024-01-01']],
          [7, ['>=2024-01-15', '<=2024-01-15', '>2024-01-14', '<2024-01-16', '<2999-01-01', '>=2024-01-15x', '=', '!=']],
        ];
        for (const [column, filters] of texts) {
          for (const text of filters) {
            const specs = specsOf([{ column, text }]);
            const sql = await duckdbTableFilter(handle, 't', specs, 100);
            assert.ok(!('failedReason' in sql), `${JSON.stringify(text)}: ${'failedReason' in sql ? sql.failedReason : ''}`);
            const js = filterStringRows(table.rows, specs, 100);
            assert.deepStrictEqual(sql.rows, js.rows, `column ${column} ${JSON.stringify(text)}`);
            assert.strictEqual(sql.matchCount, js.matchCount, `column ${column} ${JSON.stringify(text)}`);
          }
        }
      }
    ));

  describe('with a sort', () => {
    for (const c of SORT_CASES.concat(TYPED_TS_SORT)) {
      it(c.name, () =>
        withHandle('filter.duckdb', async (handle) => {
          const outcome = await duckdbTableFilter(handle, 'items', specsOf(c.filters ?? []), 100, c.sort);
          assert.ok(!('failedReason' in outcome), 'failedReason' in outcome ? outcome.failedReason : '');
          assert.deepStrictEqual(idsOf(outcome.rows), c.ids);
          assert.strictEqual(outcome.matchCount, c.ids.length);
        }));
    }

    it('sorts by the typed value, not by the text it shows, for every numeric type', () =>
      withInlineDb(
        [
          'CREATE TABLE t (id INTEGER, dec DECIMAL(10,2), f DOUBLE, big HUGEINT, s VARCHAR)',
          `INSERT INTO t VALUES
             (1, 10, 10, 10, '10'), (2, 9.5, 9, 9, '9'), (3, 100, 100, 100, '100'),
             (4, -1, -1, -1, '-1'), (5, NULL, NULL, NULL, NULL), (6, 0.5, 1e300, 170141183460469231731687303715884105727, '')`,
        ],
        async (handle) => {
          const ids = async (column: number, dir: 'asc' | 'desc') => {
            const outcome = await duckdbTableFilter(handle, 't', [], 100, { column, dir });
            assert.ok(!('failedReason' in outcome));
            return idsOf(outcome.rows);
          };
          assert.deepStrictEqual(await ids(1, 'asc'), [4, 6, 2, 1, 3, 5]);
          assert.deepStrictEqual(await ids(2, 'desc'), [6, 3, 1, 2, 4, 5]);
          assert.deepStrictEqual(await ids(3, 'asc'), [4, 2, 1, 3, 6, 5]);
          // A VARCHAR column sorts as text; '' and NULL are the same blank, last, in row order.
          assert.deepStrictEqual(await ids(4, 'asc'), [4, 1, 3, 2, 5, 6]);
          assert.deepStrictEqual(await ids(4, 'desc'), [2, 3, 1, 4, 5, 6]);
        }
      ));

    it('orders VARCHAR by code point, characters above U+FFFF last', () =>
      withInlineDb(
        ["CREATE TABLE t AS SELECT * FROM (VALUES ('😀'), ('～'), ('z'), ('Z')) v(s)"],
        async (handle) => {
          const outcome = await duckdbTableFilter(handle, 't', [], 100, { column: 0, dir: 'asc' });
          assert.ok(!('failedReason' in outcome));
          assert.deepStrictEqual(outcome.rows.map((row) => row[0]), ['Z', 'z', '～', '😀']);
        }
      ));

    it('keeps ties in row order across row groups, with and without a filter, in a table and a view', () =>
      withInlineDb(
        [
          'CREATE TABLE t AS SELECT range + 1 AS id, range % 5 AS v FROM range(300000)',
          'CREATE VIEW tv AS SELECT * FROM t',
          // A column named rowid hides the table's own: these hold the opposite order.
          'CREATE TABLE shadowed AS SELECT range + 1 AS id, range % 5 AS v, 300000 - range AS rowid FROM range(300000)',
        ],
        async (handle) => {
          for (const table of ['t', 'tv', 'shadowed']) {
            const all = await duckdbTableFilter(handle, table, [], 2000, { column: 1, dir: 'desc' });
            assert.ok(!('failedReason' in all));
            assert.deepStrictEqual(idsOf(all.rows), Array.from({ length: 2000 }, (_, k) => 5 * k + 5), table);
            assert.strictEqual(all.matchCount, 300000);
            // 50,000 rows from the last row groups: within each value they keep the table's order.
            const some = await duckdbTableFilter(handle, table, specsOf([{ column: 0, text: '>250000' }]), 100000, {
              column: 1,
              dir: 'asc',
            });
            assert.ok(!('failedReason' in some));
            assert.strictEqual(some.matchCount, 50000);
            // id 250001 has v = 0, so the ids with value v are 250001 + v, + 5, + 10, ...
            const expected = [0, 1, 2, 3, 4].flatMap((v) => Array.from({ length: 10000 }, (_, k) => 250001 + v + 5 * k));
            assert.deepStrictEqual(idsOf(some.rows), expected, table);
          }
        }
      ));

    it('refuses a sort on a column the table does not have', () =>
      withHandle('filter.duckdb', async (handle) => {
        const outcome = await duckdbTableFilter(handle, 'items', [], 100, { column: 8, dir: 'asc' });
        assert.deepStrictEqual(outcome, { failedReason: FILTER_UNKNOWN_COLUMN_REASON });
      }));
  });

  describe('time budget', () => {
    /** A stand-in handle whose filter queries (the only ones renaming columns to c0..) hang until interrupt(). */
    function hangingFilterHandle(handle: DuckdbHandle) {
      let rejectPending: ((err: Error) => void) | undefined;
      const events: string[] = [];
      const connection = new Proxy(handle.connection, {
        get(target, prop) {
          if (prop === 'runAndReadAll') {
            return (sql: string, ...rest: unknown[]) => {
              if (sql.includes(' AS s(c0')) {
                events.push('filter-start');
                return new Promise((_, reject) => {
                  rejectPending = reject;
                });
              }
              events.push(sql.startsWith('SELECT COUNT(*) FROM') ? 'read-start' : 'other');
              return (target.runAndReadAll as (...args: unknown[]) => Promise<unknown>)(sql, ...rest);
            };
          }
          if (prop === 'interrupt') {
            return () => {
              events.push('interrupt');
              rejectPending?.(new Error('INTERRUPT Error'));
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const hanging: DuckdbHandle = { connection, tempFilePath: handle.tempFilePath!, close: handle.close };
      return { hanging, events };
    }

    async function withShortBudget<T>(fn: () => Promise<T>): Promise<T> {
      const original = filterLimits.duckdbTimeoutMs;
      filterLimits.duckdbTimeoutMs = 10;
      try {
        return await fn();
      } finally {
        filterLimits.duckdbTimeoutMs = original;
      }
    }

    it('gives up with a reason when the filter query exceeds it', () =>
      withShortBudget(() =>
        withHandle('filter.duckdb', async (handle) => {
          const { hanging, events } = hangingFilterHandle(handle);
          const outcome = await duckdbTableFilter(hanging, 'items', specsOf([{ column: 1, text: 'a' }]), 100);
          assert.deepStrictEqual(outcome, { failedReason: FILTER_TIMED_OUT_REASON });
          assert.ok(events.includes('interrupt'));
          // the table itself is unaffected
          assert.strictEqual((await readDuckdbTable(hanging, 'items')).rowCount, 7);
        })));

    it('interrupts only the filter query: a read queued behind it waits, then completes', () =>
      withShortBudget(() =>
        withHandle('filter.duckdb', async (handle) => {
          const { hanging, events } = hangingFilterHandle(handle);
          const filtering = duckdbTableFilter(hanging, 'items', specsOf([{ column: 1, text: 'a' }]), 100);
          const reading = readDuckdbTable(hanging, 'items'); // queued behind the hanging filter
          const [outcome, read] = await Promise.all([filtering, reading]);
          assert.deepStrictEqual(outcome, { failedReason: FILTER_TIMED_OUT_REASON });
          assert.strictEqual(read.rowCount, 7, 'the queued read must not be killed by the interrupt');
          assert.ok(events.indexOf('read-start') > events.indexOf('interrupt'), events.join(','));
        })));
  });
});

describe('duckdbRunQuery (the read-only SQL box)', () => {
  async function withQueryHandle<T>(name: string, fn: (handle: DuckdbHandle) => Promise<T>): Promise<T> {
    const handle = await openFixture(name);
    try {
      await listDuckdbTables(handle);
      return await fn(handle);
    } finally {
      handle.close();
    }
  }
  const run = (name: string, sql: string, maxRows = 100) =>
    withQueryHandle(name, (handle) => duckdbRunQuery(handle, sql, maxRows));

  it('returns the rows of a select as display text', async () => {
    const outcome = await run('multi-table.duckdb', 'SELECT name, id FROM customers ORDER BY id');
    assert.ok(outcome && 'data' in outcome);
    if (outcome && 'data' in outcome) {
      assert.deepStrictEqual(outcome.data.headers, ['name', 'id']);
      assert.deepStrictEqual(outcome.data.rows, [['Acme', '1'], ['Globex', '2']]);
      assert.strictEqual(outcome.data.rowCount, 2);
      assert.strictEqual(outcome.truncated, false);
      assert.ok(outcome.elapsedMs >= 0);
    }
  });

  it('cuts the result at maxRows and says so, without reading the whole table', async () => {
    const outcome = await run('multi-table.duckdb', 'SELECT range AS n FROM range(1000000)', 3);
    assert.ok(outcome && 'data' in outcome);
    if (outcome && 'data' in outcome) {
      assert.deepStrictEqual(outcome.data.rows, [['0'], ['1'], ['2']]);
      assert.strictEqual(outcome.truncated, true);
    }
  });

  it('is not truncated when the result is exactly maxRows', async () => {
    const outcome = await run('multi-table.duckdb', 'SELECT range AS n FROM range(3)', 3);
    assert.ok(outcome && 'data' in outcome);
    if (outcome && 'data' in outcome) {
      assert.strictEqual(outcome.data.rowCount, 3);
      assert.strictEqual(outcome.truncated, false);
    }
  });

  it('leaves the connection usable after a result that was cut short', async () => {
    await withQueryHandle('multi-table.duckdb', async (handle) => {
      await duckdbRunQuery(handle, 'SELECT range FROM range(1000000)', 2);
      // A stream left open would make each of these fail with "connection has an open result".
      assert.ok('data' in ((await duckdbRunQuery(handle, 'SELECT 1', 5)) ?? {}));
      assert.strictEqual((await readDuckdbTable(handle, 'orders')).rowCount, 3);
      assert.ok((await duckdbTableStats(handle, 'orders'))?.columns.length);
    });
  });

  it('runs SHOW, DESCRIBE, SUMMARIZE, WITH, FROM-first, read pragmas, EXPLAIN, table functions and PIVOT', async () => {
    const statements = [
      'SHOW TABLES',
      'DESCRIBE orders',
      'SUMMARIZE orders',
      'WITH a AS (SELECT 1 AS x) SELECT * FROM a',
      'FROM orders',
      'PRAGMA table_info(orders)',
      'PRAGMA database_size',
      'EXPLAIN SELECT 1',
      'SELECT * FROM duckdb_tables()',
      'PIVOT orders ON customer_id USING sum(total)',
    ];
    await withQueryHandle('multi-table.duckdb', async (handle) => {
      for (const sql of statements) {
        const outcome = await duckdbRunQuery(handle, sql, 10);
        assert.ok(outcome && 'data' in outcome, `${sql} should run: ${JSON.stringify(outcome)}`);
      }
    });
  });

  it('returns the last result of several statements', async () => {
    const outcome = await run('multi-table.duckdb', 'SELECT 1 AS a; SELECT 2 AS b');
    assert.ok(outcome && 'data' in outcome);
    if (outcome && 'data' in outcome) {
      assert.deepStrictEqual(outcome.data.headers, ['b']);
    }
  });

  it('refuses anything that is not a read, before running any of it', async () => {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tablas-query-'));
    const target = path.join(dir, 'out.csv');
    try {
      await withQueryHandle('multi-table.duckdb', async (handle) => {
        const refused: Array<[string, RegExp]> = [
          [`COPY (SELECT 1) TO '${target}'`, /a COPY statement/],
          ['INSTALL httpfs', /an INSTALL or LOAD statement/],
          ['LOAD httpfs', /an INSTALL or LOAD statement/],
          ["ATTACH ':memory:' AS m", /an ATTACH statement/],
          ['SET threads = 1', /a SET statement/],
          // Pragmas that assign are SETs; CALL runs functions with side effects.
          ["PRAGMA profiling_output = '/tmp/tablas-never.json'", /a SET statement/],
          ['CALL duckdb_tables()', /a CALL statement/],
          [`EXPORT DATABASE '${path.join(dir, 'exp')}'`, /an EXPORT statement/],
          ['CREATE TABLE t AS SELECT 1', /a CREATE statement/],
          ['INSERT INTO orders VALUES (9, 9, 9)', /an INSERT statement/],
          ['DROP TABLE orders', /a DROP statement/],
          // The first word is found as DuckDB's lexer finds it, not only in the plain case.
          [`SELECT 1; \u00a0EXPORT DATABASE '${path.join(dir, 'exp')}'`, /an EXPORT statement/],
          // A read first must not let a later write through.
          [`SELECT 1; COPY (SELECT 1) TO '${target}'`, /a COPY statement/],
        ];
        for (const [sql, kind] of refused) {
          const outcome = await duckdbRunQuery(handle, sql, 10);
          assert.ok(outcome && 'error' in outcome, `${sql} must be refused`);
          if (outcome && 'error' in outcome) {
            assert.match(outcome.error, /^Only read queries can be run here/);
            assert.match(outcome.error, kind);
          }
        }
        assert.strictEqual(fsSync.existsSync(target), false, 'a refused COPY must not write its file');
        // Refused by its first word, before anything binds it: binding creates the folder.
        assert.strictEqual(fsSync.existsSync(path.join(dir, 'exp')), false, 'a refused EXPORT must not create its folder');
        assert.strictEqual((await readDuckdbTable(handle, 'orders')).rowCount, 3);
      });
    } finally {
      fsSync.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses EXPLAIN ANALYZE, which would run the statement it explains', async () => {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tablas-explain-'));
    const target = path.join(dir, 'out.csv');
    try {
      await withQueryHandle('multi-table.duckdb', async (handle) => {
        const attempts = [
          `EXPLAIN ANALYZE COPY (SELECT 1 AS a) TO '${target}'`,
          `explain analyse copy (select 1 as a) to '${target}'`,
          `EXPLAIN (ANALYZE) COPY (SELECT 1 AS a) TO '${target}'`,
          `EXPLAIN /* hidden */ ANALYZE COPY (SELECT 1 AS a) TO '${target}'`,
          'EXPLAIN ANALYZE SELECT 1', // harmless, but indistinguishable by type: the same rule
        ];
        for (const sql of attempts) {
          const outcome = await duckdbRunQuery(handle, sql, 10);
          assert.ok(outcome && 'error' in outcome, `${sql} must be refused`);
          if (outcome && 'error' in outcome) {
            assert.match(outcome.error, /^EXPLAIN ANALYZE runs the statement it explains/);
          }
        }
        assert.strictEqual(fsSync.existsSync(target), false, 'the write inside EXPLAIN ANALYZE must not happen');
        // Plain EXPLAIN is still fine.
        assert.ok('data' in ((await duckdbRunQuery(handle, 'EXPLAIN SELECT * FROM orders', 10)) ?? {}));
      });
    } finally {
      fsSync.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs several statements in order and returns the last one, binding each once', async () => {
    const outcome = await run('multi-table.duckdb', 'SELECT 1 AS a; -- note\nSELECT 2 AS b; SELECT 3 AS c');
    assert.ok(outcome && 'data' in outcome);
    if (outcome && 'data' in outcome) {
      assert.deepStrictEqual(outcome.data.headers, ['c']);
      assert.deepStrictEqual(outcome.data.rows, [['3']]);
    }
  });

  it('streams the earlier statements instead of materializing them', async () => {
    const { DuckDBPreparedStatement } = await import('@duckdb/node-api');
    const original = DuckDBPreparedStatement.prototype.run;
    DuckDBPreparedStatement.prototype.run = function () {
      throw new Error('an earlier statement must not be run() whole');
    };
    try {
      const outcome = await run('multi-table.duckdb', 'SELECT * FROM range(100000); SELECT 2 AS b');
      assert.ok(outcome && 'data' in outcome, JSON.stringify(outcome));
      if (outcome && 'data' in outcome) {
        assert.deepStrictEqual(outcome.data.rows, [['2']]);
      }
    } finally {
      DuckDBPreparedStatement.prototype.run = original;
    }
  });

  it('still fails when an earlier statement errors late in its scan', async () => {
    const outcome = await run(
      'multi-table.duckdb',
      "SELECT CASE WHEN i = 50000 THEN error('boom') ELSE i::VARCHAR END FROM range(100000) t(i); SELECT 1"
    );
    assert.ok(outcome && 'error' in outcome, JSON.stringify(outcome));
    if (outcome && 'error' in outcome) {
      assert.match(outcome.error, /boom/);
    }
  });

  it('cancels while an earlier statement is being read and leaves the connection usable', async () => {
    await withQueryHandle('multi-table.duckdb', async (handle) => {
      const controller = new AbortController();
      const pending = duckdbRunQuery(handle, "SELECT repeat('x', 1000) FROM range(5000000); SELECT 1", 10, {
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 50);
      const started = Date.now();
      const outcome = await pending;
      assert.ok(outcome && 'error' in outcome && outcome.cancelled, JSON.stringify(outcome));
      assert.ok(Date.now() - started < 10_000, 'cancel must not wait for the whole scan');
      const next = await duckdbRunQuery(handle, 'SELECT 7 AS n', 10);
      assert.ok(next && 'data' in next, JSON.stringify(next));
    });
  });

  it('answers a huge unterminated block comment at once, with DuckDB\'s own error', async () => {
    const outcome = await run('multi-table.duckdb', '/*' + ' '.repeat(90_000));
    assert.ok(outcome && 'error' in outcome);
    if (outcome && 'error' in outcome) {
      assert.notStrictEqual(outcome.error, 'Type a query to run.');
    }
  });

  it("reports DuckDB's own message for an invalid query, without the internal prefix", async () => {
    const syntax = await run('multi-table.duckdb', 'SELEC 1');
    assert.ok(syntax && 'error' in syntax);
    if (syntax && 'error' in syntax) {
      assert.match(syntax.error, /^Parser Error: syntax error at or near "SELEC"/);
    }
    const missing = await run('multi-table.duckdb', 'SELECT * FROM nope');
    assert.ok(missing && 'error' in missing);
    if (missing && 'error' in missing) {
      assert.match(missing.error, /nope/);
    }
  });

  it('asks for a query when the text is empty, or only semicolons, whitespace and comments', async () => {
    for (const sql of ['', '   \n', ' ; ;', '-- just a note', '/* nothing */ ;', '-- a\n/* b */\n;']) {
      assert.deepStrictEqual(await run('multi-table.duckdb', sql), { error: 'Type a query to run.' });
    }
  });

  it('refuses a query over the length limit', async () => {
    const original = queryLimits.maxSqlLength;
    queryLimits.maxSqlLength = 20;
    try {
      const outcome = await run('multi-table.duckdb', 'SELECT 1 FROM orders WHERE 1 = 1');
      assert.ok(outcome && 'error' in outcome);
      if (outcome && 'error' in outcome) {
        assert.match(outcome.error, /too long/);
      }
    } finally {
      queryLimits.maxSqlLength = original;
    }
  });

  it('stops a query that runs past the time budget, and the connection survives', async () => {
    const original = queryLimits.duckdbTimeoutMs;
    queryLimits.duckdbTimeoutMs = 100;
    try {
      await withQueryHandle('multi-table.duckdb', async (handle) => {
        const outcome = await duckdbRunQuery(
          handle,
          'SELECT sum(a.range * b.range) FROM range(100000) a, range(100000) b',
          10
        );
        assert.ok(outcome && 'error' in outcome);
        if (outcome && 'error' in outcome) {
          assert.match(outcome.error, /stopped after/);
        }
        assert.strictEqual((await readDuckdbTable(handle, 'orders')).rowCount, 3);
      });
    } finally {
      queryLimits.duckdbTimeoutMs = original;
    }
  });

  it('does not run a request that a newer one overtook while it waited in the queue', async () => {
    await withQueryHandle('multi-table.duckdb', async (handle) => {
      let current = 1;
      const first = duckdbRunQuery(handle, 'SELECT 1', 5, { shouldRun: () => current === 1 });
      current = 2; // the second request arrives before the first reached the front
      const second = duckdbRunQuery(handle, 'SELECT 2 AS two', 5, { shouldRun: () => current === 2 });
      assert.strictEqual(await first, undefined);
      const outcome = await second;
      assert.ok(outcome && 'data' in outcome);
    });
  });

  it('queries tables outside main by their schema', async () => {
    const outcome = await run('schemas.duckdb', 'SELECT count(*) AS n FROM main_staging.orders');
    assert.ok(outcome && 'data' in outcome);
    if (outcome && 'data' in outcome) {
      assert.deepStrictEqual(outcome.data.rows, [['3']]);
    }
  });

  it('lists the tables once per handle, not on every stats or filter request', async () => {
    await withQueryHandle('multi-table.duckdb', async (handle) => {
      const connection = handle.connection;
      const original = connection.runAndReadAll.bind(connection);
      let queries = 0;
      connection.runAndReadAll = ((...args: Parameters<typeof original>) => {
        queries++;
        return original(...args);
      }) as typeof connection.runAndReadAll;
      const first = await listDuckdbTables(handle); // withQueryHandle already listed: served from memory
      const second = await listDuckdbTables(handle);
      assert.strictEqual(queries, 0, 'no catalog query for an already listed handle');
      assert.strictEqual(second, first);
    });
  });

  describe('suggestQuery', () => {
    it('selects from the table as the file needs it written', async () => {
      await withQueryHandle('schemas.duckdb', async (handle) => {
        // Plain names stay bare (as one would type them); anything else is quoted.
        assert.strictEqual(suggestQuery(handle, 'raw_events'), 'select * from raw_events limit 5');
        assert.strictEqual(suggestQuery(handle, 'main_marts.orders'), 'select * from main_marts.orders limit 5');
        assert.strictEqual(
          suggestQuery(handle, 'my schema.odd "name"'),
          'select * from "my schema"."odd ""name""" limit 5'
        );
      });
    });
  });
});

describe('a query result kept as a table', () => {
  async function withResultHandle<T>(name: string, fn: (handle: DuckdbHandle) => Promise<T>): Promise<T> {
    const handle = await openFixture(name);
    try {
      await listDuckdbTables(handle);
      return await fn(handle);
    } finally {
      handle.close();
    }
  }
  const runAs = (handle: DuckdbHandle, seq: number, sql: string, maxRows = 100) =>
    duckdbRunQuery(handle, sql, maxRows, { resultSeq: seq });
  function dataOf(outcome: Awaited<ReturnType<typeof duckdbRunQuery>>) {
    assert.ok(outcome && 'data' in outcome, JSON.stringify(outcome));
    return outcome as Extract<NonNullable<typeof outcome>, { data: unknown }>;
  }
  function specsOf(filters: Parameters<typeof resolveFilters>[0]): ColumnFilterSpec[] {
    const resolved = resolveFilters(filters);
    if ('errors' in resolved) {
      assert.fail('unexpected filter error');
    }
    return resolved.specs;
  }

  it('is registered under the run seq, with the row count it holds', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      const outcome = dataOf(await runAs(handle, 7, 'SELECT name, id FROM customers ORDER BY id'));
      assert.strictEqual(outcome.result, 7);
      assert.strictEqual(outcome.materializedRows, 2);
      assert.strictEqual(outcome.capped, undefined);
      assert.strictEqual(outcome.data.totalRowCount, undefined, 'a small result is exactly like a table');
      assert.strictEqual(currentResultSeq(handle), 7);
    });
  });

  it('never shows up in the table list', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      const before = (await listDuckdbTables(handle)).map((t) => t.name);
      dataOf(await runAs(handle, 1, 'SELECT 1 AS x'));
      const reader = await handle.connection.runAndReadAll(
        "SELECT count(*) FROM information_schema.tables WHERE table_name LIKE '__tablas_result_%'"
      );
      assert.strictEqual(Number(reader.getRowsJson()[0][0]), 1, 'the temp table exists');
      assert.deepStrictEqual((await listDuckdbTables(handle)).map((t) => t.name), before);
    });
  });

  it('serves statistics with the column types of the query', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      dataOf(await runAs(handle, 3, 'SELECT id, name, id * 1.5::DECIMAL(10,2) AS amount, [id] AS ids FROM customers'));
      const stats = await duckdbResultStats(handle, 3);
      assert.ok(stats && !stats.skippedReason);
      const columns = stats?.columns ?? [];
      assert.strictEqual(columns.length, 4);
      assert.deepStrictEqual(columns.map((c) => c.type), ['integer', 'text', 'float', 'other']);
      assert.strictEqual(columns[0].nativeType, 'INTEGER');
      assert.match(columns[2].nativeType ?? '', /^DECIMAL/);
      assert.strictEqual(columns[3].nativeType, 'INTEGER[]');
      assert.strictEqual(columns[1].nullCount, 0);
    });
  });

  it('keeps duplicate and odd column names usable', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      const outcome = dataOf(await runAs(handle, 1, 'SELECT 1 AS a, 2 AS a, 3 AS "we ird""name", 4 AS c0'));
      assert.deepStrictEqual(outcome.data.headers, ['a', 'a', 'we ird"name', 'c0']);
      assert.strictEqual(outcome.result, 1);
      const stats = await duckdbResultStats(handle, 1);
      assert.strictEqual(stats?.columns.length, 4);
      const filtered = await duckdbResultFilter(handle, 1, specsOf([{ column: 1, text: '=2' }]), 10);
      assert.deepStrictEqual(filtered, { rows: [['1', '2', '3', '4']], matchCount: 1 });
    });
  });

  it('filters exactly as the same filter on a real table does', async () => {
    await withResultHandle('filter.duckdb', async (handle) => {
      dataOf(await runAs(handle, 5, 'SELECT * FROM items', 1000));
      for (const testCase of FILTER_CASES) {
        const specs = specsOf(testCase.filters);
        const onTable = await duckdbTableFilter(handle, 'items', specs, 1000);
        const onResult = await duckdbResultFilter(handle, 5, specs, 1000);
        assert.deepStrictEqual(onResult, onTable, testCase.name);
        assert.ok('rows' in onResult && idsOf(onResult.rows).join() === testCase.ids.join(), testCase.name);
      }
    });
  });

  it('sorts exactly as the same sort on a real table does, in the result\'s own row order', async () => {
    await withResultHandle('filter.duckdb', async (handle) => {
      dataOf(await runAs(handle, 6, 'SELECT * FROM items', 1000));
      for (const testCase of SORT_CASES) {
        const specs = specsOf(testCase.filters ?? []);
        const onTable = await duckdbTableFilter(handle, 'items', specs, 1000, testCase.sort);
        const onResult = await duckdbResultFilter(handle, 6, specs, 1000, testCase.sort);
        assert.deepStrictEqual(onResult, onTable, testCase.name);
      }
      // Ties follow the result's order, which is the query's ORDER BY, not the table's.
      dataOf(await runAs(handle, 7, 'SELECT * FROM items ORDER BY id DESC', 1000));
      const tied = await duckdbResultFilter(handle, 7, [], 1000, { column: 5, dir: 'asc' });
      assert.ok('rows' in tied);
      assert.deepStrictEqual(idsOf(tied.rows), [6, 2, 1, 4, 3, 7, 5]);
    });
  });

  it('holds at most maxResultRows and says the query had more', async () => {
    const original = queryLimits.maxResultRows;
    queryLimits.maxResultRows = 10;
    try {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        // 5000 rows with maxRows 3: the grid shows 3, the table holds the first 10.
        const outcome = dataOf(await runAs(handle, 2, 'SELECT range AS n FROM range(5000)', 3));
        assert.deepStrictEqual(outcome.data.rows, [['0'], ['1'], ['2']]);
        assert.strictEqual(outcome.materializedRows, 10);
        assert.strictEqual(outcome.capped, true);
        assert.strictEqual(outcome.truncated, true);
        assert.strictEqual(outcome.data.totalRowCount, 10);
        const stats = await duckdbResultStats(handle, 2);
        assert.strictEqual(stats?.columns[0].max, '9', 'statistics cover the held rows, not the whole query');
        const filtered = await duckdbResultFilter(handle, 2, specsOf([{ column: 0, text: '>=5' }]), 100);
        assert.ok('matchCount' in filtered);
        assert.strictEqual('matchCount' in filtered ? filtered.matchCount : -1, 5);
      });
    } finally {
      queryLimits.maxResultRows = original;
    }
  });

  it('is not capped when it is exactly the limit, and never below maxRows', async () => {
    const original = queryLimits.maxResultRows;
    queryLimits.maxResultRows = 10;
    try {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        const exact = dataOf(await runAs(handle, 1, 'SELECT range AS n FROM range(10)', 3));
        assert.strictEqual(exact.materializedRows, 10);
        assert.strictEqual(exact.capped, undefined);
        // maxRows above the limit raises the limit: what is shown is always in the table.
        const raised = dataOf(await runAs(handle, 2, 'SELECT range AS n FROM range(50)', 30));
        assert.strictEqual(raised.data.rowCount, 30);
        assert.strictEqual(raised.materializedRows, 30);
        assert.strictEqual(raised.capped, true);
      });
    } finally {
      queryLimits.maxResultRows = original;
    }
  });

  describe('the byte budget of a buffered result', () => {
    async function withBudget<T>(bytes: number, fn: () => Promise<T>): Promise<T> {
      const original = queryLimits.maxResultBytes;
      queryLimits.maxResultBytes = bytes;
      try {
        return await fn();
      } finally {
        queryLimits.maxResultBytes = original;
      }
    }

    it('caps a result of wide rows long before the row cap, and says so', async () => {
      await withBudget(100_000, () =>
        withResultHandle('multi-table.duckdb', async (handle) => {
          const outcome = dataOf(await runAs(handle, 1, "SELECT repeat('x', 2000) AS s FROM range(5000)", 3));
          assert.strictEqual(outcome.capped, true);
          assert.ok((outcome.materializedRows ?? 0) >= 3 && (outcome.materializedRows ?? 0) <= 60, String(outcome.materializedRows));
          assert.strictEqual(outcome.data.rowCount, 3);
          assert.strictEqual(outcome.truncated, true);
          const stats = await duckdbResultStats(handle, 1);
          assert.strictEqual(stats?.columns.length, 1, 'the capped table still serves statistics');
        })
      );
    });

    it('never goes below tablas.maxRows, which the grid shows anyway', async () => {
      await withBudget(1, () =>
        withResultHandle('multi-table.duckdb', async (handle) => {
          const outcome = dataOf(await runAs(handle, 1, "SELECT repeat('x', 100) AS s FROM range(5000)", 30));
          assert.strictEqual(outcome.data.rowCount, 30);
          assert.strictEqual(outcome.materializedRows, 30);
          assert.strictEqual(outcome.capped, true);
        })
      );
    });

    it('leaves ordinary rows alone', async () => {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        const outcome = dataOf(await runAs(handle, 1, 'SELECT range AS n, range::VARCHAR AS t FROM range(5000)', 10));
        assert.strictEqual(outcome.materializedRows, 5000);
        assert.strictEqual(outcome.capped, undefined);
      });
    });

    it('trims across chunks when later rows turn out to be wide', async () => {
      await withBudget(1_000_000, () =>
        withResultHandle('multi-table.duckdb', async (handle) => {
          // The first chunk (2048 rows) is narrow, the next ones are wide: the cap drops after the first
          // wide chunk, below what was already buffered.
          const outcome = dataOf(
            await runAs(handle, 1, "SELECT CASE WHEN range < 2048 THEN 'a' ELSE repeat('x', 5000) END AS s FROM range(6000)", 5)
          );
          assert.strictEqual(outcome.capped, true);
          const held = outcome.materializedRows ?? 0;
          assert.ok(held >= 100 && held <= 250, String(held));
          assert.deepStrictEqual(outcome.data.rows[0], ['a']);
          const filtered = await duckdbResultFilter(handle, 1, specsOf([{ column: 0, text: '=a' }]), 10_000);
          assert.ok('matchCount' in filtered);
          assert.strictEqual('matchCount' in filtered ? filtered.matchCount : -1, held, 'every held row is a real row of the result');
        })
      );
    });
  });

  it('keeps the previous result when a run fails, and replaces it when one succeeds', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      dataOf(await runAs(handle, 1, 'SELECT id FROM customers'));
      const failed = await runAs(handle, 2, 'SELECT nope FROM customers');
      assert.ok(failed && 'error' in failed);
      assert.strictEqual(currentResultSeq(handle), 1, 'an error does not touch the result on screen');
      assert.ok((await duckdbResultStats(handle, 1))?.columns.length);
      dataOf(await runAs(handle, 3, 'SELECT name FROM customers'));
      assert.strictEqual(currentResultSeq(handle), 3);
      assert.strictEqual(await duckdbResultStats(handle, 1), undefined, 'the replaced result is gone');
      const gone = await duckdbResultFilter(handle, 1, specsOf([{ column: 0, text: 'a' }]), 10);
      assert.ok('failedReason' in gone);
      const reader = await handle.connection.runAndReadAll(
        "SELECT count(*) FROM information_schema.tables WHERE table_name LIKE '__tablas_result_%'"
      );
      assert.strictEqual(Number(reader.getRowsJson()[0][0]), 1, 'only the newest temp table is left');
    });
  });

  it('keeps the previous result, and still shows the rows, when reading a result back fails', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      dataOf(await runAs(handle, 1, 'SELECT id FROM customers'));
      const original = queryHooks.readResultRows;
      queryHooks.readResultRows = async () => {
        throw new Error('INTERRUPT Error: Interrupted!');
      };
      let outcome: Awaited<ReturnType<typeof runAs>>;
      try {
        outcome = await runAs(handle, 2, 'SELECT 42::INTEGER AS answer');
      } finally {
        queryHooks.readResultRows = original;
      }
      const shown = dataOf(outcome);
      assert.deepStrictEqual(shown.data.rows, [['42']], 'the rows come from the chunks instead');
      assert.strictEqual(shown.result, undefined, 'no table behind it');
      assert.strictEqual(currentResultSeq(handle), 1, 'the result on screen stays usable');
      assert.ok((await duckdbResultStats(handle, 1))?.columns.length);
      const reader = await handle.connection.runAndReadAll(
        "SELECT count(*) FROM information_schema.tables WHERE table_name LIKE '__tablas_result_%'"
      );
      assert.strictEqual(Number(reader.getRowsJson()[0][0]), 1, 'the unread table was dropped');
    });
  });

  it('is dropped on request, but a newer result is left alone', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      dataOf(await runAs(handle, 4, 'SELECT 1 AS x'));
      await duckdbDropResult(handle, 3);
      assert.strictEqual(currentResultSeq(handle), 4, 'closing an older result must not drop the newer one');
      await duckdbDropResult(handle, 4);
      assert.strictEqual(currentResultSeq(handle), undefined);
      assert.strictEqual(await duckdbResultStats(handle, 4), undefined);
      const reader = await handle.connection.runAndReadAll(
        "SELECT count(*) FROM information_schema.tables WHERE table_name LIKE '__tablas_result_%'"
      );
      assert.strictEqual(Number(reader.getRowsJson()[0][0]), 0);
    });
  });

  it('holds a result with zero rows, and none for a statement without columns', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      const empty = dataOf(await runAs(handle, 1, 'SELECT id FROM customers WHERE id < 0'));
      assert.strictEqual(empty.result, 1);
      assert.strictEqual(empty.materializedRows, 0);
      const filtered = await duckdbResultFilter(handle, 1, specsOf([{ column: 0, text: '1' }]), 10);
      assert.deepStrictEqual(filtered, { rows: [], matchCount: 0 });
    });
  });

  it('keeps types a plain text round trip would lose (nested, enum, blob, null)', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      const outcome = dataOf(
        await runAs(
          handle,
          1,
          "SELECT {'a b': 1} AS s, [1, 2] AS l, 'x'::BLOB AS b, NULL AS n, 1.50::DECIMAL(18,3) AS d, now()::TIMESTAMPTZ AS t, union_value(num := 2) AS u"
        )
      );
      assert.strictEqual(outcome.result, 1);
      assert.deepStrictEqual(outcome.data.rows[0].slice(0, 4), ["{'a b': 1}", '[1, 2]', 'x', null]);
      const stats = await duckdbResultStats(handle, 1);
      assert.strictEqual(stats?.columns.length, 7);
    });
  });

  it('survives a cut-off stream: later queries on the connection still work', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      dataOf(await runAs(handle, 1, 'SELECT range AS n FROM range(300000)', 5));
      assert.strictEqual((await readDuckdbTable(handle, 'orders')).rowCount, 3);
      assert.ok('data' in ((await runAs(handle, 2, 'SELECT 1')) ?? {}));
    });
  });

  it('never writes to the database file the handle opened (temp tables are in memory)', async () => {
    await withResultHandle('multi-table.duckdb', async (handle) => {
      const before = fsSync.readFileSync(handle.tempFilePath!);
      dataOf(await runAs(handle, 1, 'SELECT * FROM customers'));
      dataOf(await runAs(handle, 2, 'SELECT * FROM orders'));
      assert.ok(before.equals(fsSync.readFileSync(handle.tempFilePath!)));
    });
  });

  it('is dropped with its connection on a reload swap: the new handle has no result', async () => {
    const first = await openFixture('multi-table.duckdb');
    const second = await openFixture('multi-table.duckdb');
    try {
      dataOf(await runAs(first, 9, 'SELECT 1 AS x'));
      assert.strictEqual(currentResultSeq(second), undefined);
      assert.strictEqual(await duckdbResultStats(second, 9), undefined);
    } finally {
      first.close();
      second.close();
    }
  });

  it('reports a timeout as an error and leaves nothing open', async () => {
    const original = queryLimits.duckdbTimeoutMs;
    queryLimits.duckdbTimeoutMs = 100;
    try {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        const outcome = await runAs(handle, 1, 'SELECT count(*) FROM range(100000000000) a, range(1000) b');
        assert.ok(outcome && 'error' in outcome);
        assert.ok('data' in ((await runAs(handle, 2, 'SELECT 1')) ?? {}));
      });
    } finally {
      queryLimits.duckdbTimeoutMs = original;
    }
  });

  describe('cancelling', () => {
    const SLOW = 'SELECT count(*) FROM range(100000000000) a, range(1000) b';
    const cancelledOutcome = { error: QUERY_CANCELLED_MESSAGE, cancelled: true };

    it('stops a running query at once, and the connection keeps working', async () => {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        const controller = new AbortController();
        const started = Date.now();
        const running = duckdbRunQuery(handle, SLOW, 10, { resultSeq: 1, signal: controller.signal });
        setTimeout(() => controller.abort(), 50);
        assert.deepStrictEqual(await running, cancelledOutcome);
        assert.ok(Date.now() - started < 5000, 'well before the 30 s limit');
        assert.ok('data' in ((await runAs(handle, 2, 'SELECT 1')) ?? {}));
      });
    });

    it('never starts a run cancelled while it waited its turn', async () => {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const busy = runExclusive(handle, () => gate); // e.g. a statistics scan ahead of the query
        const controller = new AbortController();
        const queued = duckdbRunQuery(handle, SLOW, 10, { signal: controller.signal });
        controller.abort();
        release();
        await busy;
        const started = Date.now();
        // Had it started, nothing would stop it before the 30 s limit: the abort already happened.
        assert.deepStrictEqual(await queued, cancelledOutcome);
        assert.ok(Date.now() - started < 1000);
        assert.ok('data' in ((await runAs(handle, 2, 'SELECT 1')) ?? {}));
      });
    });

    it('keeps the previous result when the run that would replace it is cancelled', async () => {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        dataOf(await runAs(handle, 1, 'SELECT id FROM customers'));
        const controller = new AbortController();
        controller.abort();
        const outcome = await duckdbRunQuery(handle, 'SELECT id FROM orders', 10, { resultSeq: 2, signal: controller.signal });
        assert.deepStrictEqual(outcome, cancelledOutcome);
        assert.strictEqual(currentResultSeq(handle), 1);
        assert.strictEqual((await duckdbResultStats(handle, 1))?.columns.length, 1);
      });
    });

    it('leaves a later request alone when the cancel lands after the run ended', async () => {
      await withResultHandle('multi-table.duckdb', async (handle) => {
        const controller = new AbortController();
        dataOf(await duckdbRunQuery(handle, 'SELECT 1 AS one', 10, { resultSeq: 1, signal: controller.signal }));
        controller.abort(); // too late: nothing is listening any more
        dataOf(await runAs(handle, 2, 'SELECT count(*) FROM range(1000000)'));
      });
    });
  });
});

describe('column kinds sent with the rows', () => {
  it('maps the table\'s DuckDB types: INTEGER integer, DECIMAL float, DATE date, VARCHAR text', async () => {
    const handle = await openFixture('dates-and-decimals.duckdb');
    try {
      await listDuckdbTables(handle);
      const table = await readDuckdbTable(handle, 'events');
      assert.deepStrictEqual(table.columnKinds, ['integer', 'date', 'float', 'integer']);
    } finally {
      handle.close();
    }
    const people = await openFixture('simple.duckdb');
    try {
      await listDuckdbTables(people);
      assert.deepStrictEqual((await readDuckdbTable(people, 'people')).columnKinds, ['integer', 'text', 'float', 'boolean']);
    } finally {
      people.close();
    }
  });

  it('gives a query result the types of its columns, whatever the text looks like', async () => {
    const handle = await openFixture('simple.duckdb');
    try {
      await listDuckdbTables(handle);
      const outcome = await duckdbRunQuery(handle, "SELECT 1 AS a, 1.5 AS b, 'x' AS c, '007' AS d, DATE '2024-01-01' AS e", 10);
      assert.ok(outcome && 'data' in outcome);
      if (outcome && 'data' in outcome) {
        assert.deepStrictEqual(outcome.data.columnKinds, ['integer', 'float', 'text', 'text', 'date']);
      }
    } finally {
      handle.close();
    }
  });
});
