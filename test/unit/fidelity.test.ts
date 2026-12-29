import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DuckDBInstance } from '@duckdb/node-api';
import { delimiterForFileName, guessCsvDelimiter, parseCsv } from '../../src/csvParser';
import { parseDuckdb } from '../../src/duckdbParser';
import { decodeTextBytes } from '../../src/textDecode';
import { openFileSqlEngine } from '../../src/fileSqlEngine';
import { QuerySession } from '../../src/querySession';
import { parseSqlite } from '../../src/sqliteParser';
import { openXlsxWorkbook, parseXlsx, xlsxSheetStats } from '../../src/xlsxParser';
import type { MultiTableParseOutcome, ParsedTable } from '../../src/tableData';

/**
 * Golden tests: the exact text (and NULL as `null`) every format shows for the values a viewer
 * can get wrong. The expected text is what the source's own engine prints: `duckdb` for
 * `SELECT col::VARCHAR`, `sqlite3` for `CAST(col AS TEXT)` (BLOBs: `quote(col)`), the stored
 * value for XLSX. Fixtures: `test/fixtures/fidelity.*` (see the `fidelity` target of each
 * generator in `scripts/`).
 */

const fixture = (name: string) => fs.readFileSync(path.join(process.cwd(), 'test', 'fixtures', name));

function tableOf(outcome: MultiTableParseOutcome): ParsedTable {
  assert.ok(outcome.success, JSON.stringify(outcome));
  return outcome.data.data;
}

const DUCKDB_HEADERS = [
  'id', 'txt', 'dec_small', 'dec_wide', 'f32', 'f64', 'big', 'd', 'ts_us', 'ts_ns', 'tm', 'iv', 'bin',
  'lst', 'st', 'uid',
];

/** What `duckdb` prints for `fidelity.duckdb`/`fidelity.parquet` (`SELECT COLUMNS(*)::VARCHAR`). */
export const DUCKDB_ROWS: Array<Array<string | null>> = [
  [
    '1', 'plain', '0.3', '1234567890.0123456789', '0.1', '1.0', '9007199254740993', '2024-01-02',
    '2024-01-02 03:04:05.123456', '2024-01-02 03:04:05.123456789', '10:11:12.5', '3 days 04:00:00',
    '\\x00\\xFFA', '[1, 2]', "{'a': 1, 'b': NULL}", '00000000-0000-0000-0000-000000000001',
  ],
  ['2', '', '0.0', null, null, '-0.0', null, 'infinity', null, null, null, null, '', '[]', null, null],
  ['3', null, null, null, null, '1e+300', null, null, null, null, null, null, null, null, null, null],
  ['4', '  pad  ', null, null, null, null, null, null, null, null, null, null, null, null, null, null],
  ['5', 'line1\nline2\ttab', null, null, null, null, null, null, null, null, null, null, null, null, null, null],
];

describe('fidelity: every value shows as its source prints it', () => {
  /** A CSV fixture read the way the CSV editor reads it: decoded, delimiter fixed once. */
  function csvTable(name: string): ParsedTable {
    const decoded = decodeTextBytes(fixture(name));
    const delimiter = delimiterForFileName(name) ?? guessCsvDelimiter(decoded.text);
    const outcome = parseCsv(decoded.text, undefined, { delimiter });
    assert.ok(outcome.success, JSON.stringify(outcome));
    return outcome.data;
  }

  it('CSV: every field as written (spaces, quoted line breaks, leading zeros), headers untrimmed', () => {
    const table = csvTable('fidelity.csv');
    assert.deepStrictEqual(table.headers, ['id', 'txt', 'num', ' spaced ']);
    assert.deepStrictEqual(table.rows, [
      ['1', 'plain', '007', '9.50'],
      ['2', '', '1e3', ''],
      ['3', '  pad  ', '-0', 'x'],
      ['4', 'line1\nline2\ttab', '1,5', 'y'],
    ]);
    assert.strictEqual(table.sourceNote, 'Comma-separated');
  });

  it('CSV: semicolons with decimal commas split on the semicolon', () => {
    const table = csvTable('fidelity-semicolon.csv');
    assert.deepStrictEqual(table.headers, ['name', 'price', 'qty']);
    assert.deepStrictEqual(table.rows, [['Café', '1,5', '2'], ['Té', '2,25', '1']]);
  });

  it('CSV: a Windows-1252 file shows its accents (and says how it was read)', () => {
    const decoded = decodeTextBytes(fixture('fidelity-latin1.csv'));
    assert.deepStrictEqual([decoded.encoding, decoded.fallback], ['windows-1252', true]);
    assert.deepStrictEqual(csvTable('fidelity-latin1.csv').rows, [
      ['José', 'São Paulo'],
      ['Zoë', 'Köln'],
      ['“Q” – 5€', 'Œuvre'],
    ]);
  });

  it('CSV: a UTF-16 file (Excel "Unicode text") reads by its byte-order mark', () => {
    const table = csvTable('fidelity-utf16.csv');
    assert.deepStrictEqual(table.headers, ['name', 'city']);
    assert.deepStrictEqual(table.rows, [['José', 'São Paulo']]);
  });

  it('CSV: a row longer than the header keeps its values; a short one is padded', () => {
    const table = csvTable('fidelity-ragged.csv');
    assert.deepStrictEqual(table.headers, ['a', 'b', '']);
    assert.deepStrictEqual(table.rows, [['1', '2', '3'], ['4', '', '']]);
    assert.match(table.sourceNote ?? '', /2 rows have a different number of fields than the header/);
    assert.strictEqual(table.raggedRows, 2);
  });

  it('CSV: a file whose rows all fit the header reports no ragged rows', () => {
    assert.strictEqual(csvTable('fidelity.csv').raggedRows, undefined);
  });

  it('CSV: an empty line in a one-column file is an empty value', () => {
    assert.deepStrictEqual(csvTable('fidelity-onecol.csv').rows, [['x'], [''], ['y']]);
  });

  it('CSV: header names are kept as written, duplicates and __proto__ included', () => {
    const table = csvTable('fidelity-headers.csv');
    assert.deepStrictEqual(table.headers, ['__proto__', 'a', 'a', 'constructor']);
    assert.deepStrictEqual(table.rows, [['1', '2', '3', '4']]);
  });

  it('TSV: tab-separated by its extension, commas and semicolons are text', () => {
    const table = csvTable('fidelity.tsv');
    assert.deepStrictEqual(table.rows, [['1', 'has, comma'], ['2', 'has; semicolon']]);
    assert.strictEqual(table.sourceNote, 'Tab-separated');
  });

  it('DuckDB: the engine\'s own text, NULL kept apart from the empty string', async () => {
    const table = tableOf(await parseDuckdb(fixture('fidelity.duckdb')));
    assert.deepStrictEqual(table.headers, DUCKDB_HEADERS);
    assert.deepStrictEqual(table.rows, DUCKDB_ROWS);
  });

  it('DuckDB: a leading U+FEFF is part of the value, not a byte-order mark to drop', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
    const file = path.join(folder, 'feff.duckdb');
    try {
      const instance = await DuckDBInstance.create(file);
      const connection = await instance.connect();
      await connection.run("CREATE TABLE t AS SELECT chr(65279) || 'x' AS v");
      connection.closeSync();
      instance.closeSync();
      assert.deepStrictEqual(tableOf(await parseDuckdb(fs.readFileSync(file))).rows, [['\uFEFFx']]);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  for (const name of ['fidelity.parquet', 'fidelity-gzip.parquet']) {
    it(`Parquet (${name}): read by DuckDB, the same text as the DuckDB file`, async () => {
      const session = new QuerySession(() =>
        openFileSqlEngine({ format: 'parquet', fileName: name, fsPath: path.join(process.cwd(), 'test', 'fixtures', name) })
      );
      try {
        const table = await session.readTable(name.replace(/\.parquet$/, ''), 100);
        assert.ok(!('error' in table), JSON.stringify(table));
        assert.deepStrictEqual(table.headers, DUCKDB_HEADERS);
        assert.deepStrictEqual(table.rows, DUCKDB_ROWS);
        const stats = await session.tableStats(name.replace(/\.parquet$/, ''));
        assert.deepStrictEqual(
          stats.stats?.columns.slice(2, 4).map((c) => c.nativeType),
          ['DECIMAL(5,1)', 'DECIMAL(38,10)']
        );
      } finally {
        session.dispose();
      }
    });
  }

  it('SQLite: SQLite\'s own text, exact 64-bit integers, BLOBs as X\'..\'', async () => {
    const table = tableOf(await parseSqlite(fixture('fidelity.db')));
    assert.deepStrictEqual(table.headers, ['id', 'txt', 'big', 'r', 'bin']);
    assert.deepStrictEqual(table.rows, [
      ['1', 'plain', '9007199254740993', '1.0', "X'00FF41'"],
      ['2', '', '-9223372036854775808', '0.1', "X''"],
      ['3', null, null, '1.0e+300', null],
      ['4', '  pad  ', '9223372036854775807', '-0.5', null],
      ['5', 'line1\nline2\ttab', null, '123456789.125', null],
    ]);
  });

  it('XLSX: stored values, formula results 0/FALSE shown, missing cells NULL', async () => {
    const table = tableOf(await parseXlsx(fixture('fidelity.xlsx')));
    assert.deepStrictEqual(table.headers, ['id', 'formula', 'txt', 'zip', 'pct', 'num']);
    assert.deepStrictEqual(table.rows, [
      ['1', '0', 'plain', '501', '0.5', '0.30000000000000004'],
      ['2', 'false', '', null, null, '1e+21'],
      ['3', 'true', null, null, null, '0'],
      ['4', null, '  pad  ', null, null, null],
      ['5', null, 'line1\nline2\ttab', null, null, null],
    ]);
  });

  it('XLSX: a column\'s number format is named beside its type, since cells show stored values', async () => {
    const opened = await openXlsxWorkbook(fixture('fidelity.xlsx'));
    assert.ok(!('error' in opened));
    const stats = xlsxSheetStats(opened.workbook.worksheets[0]);
    assert.deepStrictEqual(
      stats?.columns.map((c) => c.nativeType),
      [undefined, undefined, undefined, 'format 00000', 'format 0%', undefined]
    );
  });

  it('XLSX: a 1904 date-system workbook shows the same calendar date', async () => {
    const table = tableOf(await parseXlsx(fixture('fidelity-1904.xlsx')));
    assert.deepStrictEqual(table.rows, [['2024-01-02']]);
  });
});
