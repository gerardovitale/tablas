import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { csvFilter } from '../../src/csvParser';
import { duckdbTableFilter, openDuckdbDatabase, type DuckdbHandle } from '../../src/duckdbParser';
import { resolveFilters, FILTER_UNKNOWN_COLUMN_REASON, type ColumnFilterSpec, type FilterOutcome } from '../../src/filter';
import type { SortRequest } from '../../src/filterMessage';
import { openFileSqlEngine } from '../../src/fileSqlEngine';
import { openSqliteDatabase, sqliteTableFilter, type SqliteHandle } from '../../src/sqliteParser';
import { openXlsxWorkbook, xlsxSheetFilter } from '../../src/xlsxParser';
import { FILTER_CASES, idsOf } from './filterCases';
import { CSV_TS_SORT, SORT_CASES, TYPED_TS_SORT, type SortCase } from './sortCases';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');
const MAX_ROWS = 100;

/** Columns 0-5 (id..day) show identical text in every format; 6-7 (d, ts) are typed and display per format. */
const SHARED_COLUMNS = 6;

/** Row id=1's `d` and `ts` as each format displays them. Pins that the fixtures hold typed values. */
const DISPLAYED_DATES: Record<string, [d: string, ts: string]> = {
  csv: ['2024-01-01', '2024-01-01 10:30:00'],
  parquet: ['2024-01-01', '2024-01-01 10:30:00'], // read by DuckDB, which prints them the same as a DuckDB file
  xlsx: ['2024-01-01', '2024-01-01 10:30:00'], // real Date cells, shown as ISO text by formatXlsxDate
  sqlite: ['2024-01-01', '2024-01-01 10:30:00'],
  duckdb: ['2024-01-01', '2024-01-01 10:30:00'],
};

/** An outcome reduced to what every format must agree on. */
function comparable(outcome: FilterOutcome) {
  assert.ok(!('failedReason' in outcome), 'failedReason' in outcome ? outcome.failedReason : '');
  // A NULL (`null`, shown as NULL) is matched as the empty string, which is what CSV holds there.
  return {
    rows: outcome.rows.map((row) => row.slice(0, SHARED_COLUMNS).map((cell) => cell ?? '')),
    matchCount: outcome.matchCount,
  };
}

/**
 * The same 7 logical rows ship as filter.csv / .parquet / .xlsx / .db /
 * .duckdb. A filter must keep exactly the same rows -- same order, same match
 * count, same cell text in the shared columns -- in every format. The `d`/`ts`
 * columns are real DATE/TIMESTAMP where the format has them, so their text
 * legitimately differs (see `DISPLAYED_DATES`); the filters on them must still
 * agree. The JS engine (CSV, Parquet, XLSX), a JS callback inside SQLite, and
 * native SQL in DuckDB are three different implementations of one meaning, and
 * this is what keeps them honest. (Where the DuckDB SQL form legitimately
 * differs from the table's cell text, that is documented on `filterTextExpr`
 * and has its own test.)
 */
describe('filter parity across formats', () => {
  let csv: string;
  let parquet: DuckdbHandle;
  let sheet: Awaited<ReturnType<typeof openXlsxWorkbook>>;
  let sqlite: SqliteHandle;
  let duckdb: DuckdbHandle;

  before(async () => {
    csv = await fs.readFile(path.join(fixturesDir, 'filter.csv'), 'utf-8');
    const parquetOpened = await openFileSqlEngine({
      format: 'parquet',
      fileName: 'filter.parquet',
      fsPath: path.join(fixturesDir, 'filter.parquet'),
    });
    assert.ok(!('error' in parquetOpened));
    parquet = parquetOpened as DuckdbHandle;
    sheet = await openXlsxWorkbook(new Uint8Array(await fs.readFile(path.join(fixturesDir, 'filter.xlsx'))));
    const sqliteOpened = await openSqliteDatabase(new Uint8Array(await fs.readFile(path.join(fixturesDir, 'filter.db'))));
    const duckdbOpened = await openDuckdbDatabase(new Uint8Array(await fs.readFile(path.join(fixturesDir, 'filter.duckdb'))));
    assert.ok(!('error' in sheet) && !('error' in sqliteOpened) && !('error' in duckdbOpened));
    sqlite = sqliteOpened as SqliteHandle;
    duckdb = duckdbOpened as DuckdbHandle;
  });

  after(() => {
    sqlite?.close();
    duckdb?.close();
    parquet?.close();
  });

  async function runAll(specs: ColumnFilterSpec[], sort?: SortRequest, maxRows = MAX_ROWS): Promise<Record<string, FilterOutcome>> {
    assert.ok(!('error' in sheet));
    return {
      csv: csvFilter(csv, specs, maxRows, {}, sort),
      parquet: await duckdbTableFilter(parquet, 'filter', specs, maxRows, sort),
      xlsx: xlsxSheetFilter(sheet.workbook.worksheets[0], specs, maxRows, sort),
      sqlite: sqliteTableFilter(sqlite, 'items', specs, maxRows, sort),
      duckdb: await duckdbTableFilter(duckdb, 'items', specs, maxRows, sort),
    };
  }

  for (const c of FILTER_CASES) {
    it(c.name, async () => {
      const resolved = resolveFilters(c.filters);
      assert.ok(!('errors' in resolved));
      const outcomes = await runAll(resolved.specs);
      const reference = comparable(outcomes.csv);
      for (const [format, outcome] of Object.entries(outcomes)) {
        assert.deepStrictEqual(comparable(outcome), reference, `${format} disagrees with csv`);
      }
    });
  }

  it('holds real DATE/TIMESTAMP values, which each format displays in its own way', async () => {
    const resolved = resolveFilters([{ column: 0, text: '=1' }]);
    assert.ok(!('errors' in resolved));
    for (const [format, outcome] of Object.entries(await runAll(resolved.specs))) {
      assert.ok(!('failedReason' in outcome));
      assert.deepStrictEqual(outcome.rows[0].slice(SHARED_COLUMNS), DISPLAYED_DATES[format], format);
    }
  });

  it('agrees when the row cap truncates the result', async () => {
    const resolved = resolveFilters([{ column: 3, text: '>=1' }]);
    assert.ok(!('errors' in resolved));
    const outcomes = await Promise.all([
      csvFilter(csv, resolved.specs, 3),
      duckdbTableFilter(parquet, 'filter', resolved.specs, 3),
      sqliteTableFilter(sqlite, 'items', resolved.specs, 3),
      duckdbTableFilter(duckdb, 'items', resolved.specs, 3),
    ]);
    for (const outcome of outcomes) {
      assert.ok(!('failedReason' in outcome));
      assert.strictEqual(outcome.rows.length, 3);
      assert.strictEqual(outcome.matchCount, 6);
      assert.deepStrictEqual(comparable(outcome), comparable(outcomes[0]));
    }
  });

  /**
   * Sorting: the same ids in the same order in every format (see sortCases.ts). Four engines:
   * the JS comparator (CSV, XLSX), SQLite's and DuckDB's own ORDER BY (DuckDB file, Parquet).
   */
  describe('sorting', () => {
    function specsOf(c: SortCase): ColumnFilterSpec[] {
      const resolved = resolveFilters(c.filters ?? []);
      assert.ok(!('errors' in resolved));
      return resolved.specs;
    }

    for (const c of SORT_CASES) {
      it(c.name, async () => {
        const outcomes = await runAll(specsOf(c), c.sort);
        for (const [format, outcome] of Object.entries(outcomes)) {
          assert.ok(!('failedReason' in outcome), `${format}: ${'failedReason' in outcome ? outcome.failedReason : ''}`);
          assert.deepStrictEqual(idsOf(outcome.rows), c.ids, format);
          assert.strictEqual(outcome.matchCount, c.ids.length, format);
          assert.deepStrictEqual(comparable(outcome), comparable(outcomes.csv), `${format} disagrees with csv`);
        }
      });
    }

    for (const c of TYPED_TS_SORT) {
      it(`${c.name} (every format with typed timestamps)`, async () => {
        const outcomes = await runAll(specsOf(c), c.sort);
        for (const format of ['parquet', 'xlsx', 'sqlite', 'duckdb']) {
          const outcome = outcomes[format];
          assert.ok(!('failedReason' in outcome));
          assert.deepStrictEqual(idsOf(outcome.rows), c.ids, format);
        }
      });
    }

    for (const c of CSV_TS_SORT) {
      it(`${c.name} (the CSV orders its own text)`, async () => {
        const outcome = csvFilter(csv, specsOf(c), MAX_ROWS, {}, c.sort);
        assert.ok(!('failedReason' in outcome));
        assert.deepStrictEqual(idsOf(outcome.rows), c.ids);
      });
    }

    it('takes the first rows of the sorted table when the row cap truncates it', async () => {
      const outcomes = await runAll([], { column: 3, dir: 'asc' }, 3);
      for (const [format, outcome] of Object.entries(outcomes)) {
        assert.ok(!('failedReason' in outcome));
        assert.deepStrictEqual(idsOf(outcome.rows), [7, 5, 2], format);
        assert.strictEqual(outcome.matchCount, 7, format);
      }
    });

    it('refuses a sort on a column the table does not have', async () => {
      const outcomes = await runAll([], { column: 8, dir: 'asc' });
      for (const [format, outcome] of Object.entries(outcomes)) {
        assert.deepStrictEqual(outcome, { failedReason: FILTER_UNKNOWN_COLUMN_REASON }, format);
      }
    });
  });
});
