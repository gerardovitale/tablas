import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  duckdbDropResult,
  duckdbResultFilter,
  duckdbResultStats,
  duckdbRunQuery,
  duckdbTableFilter,
  queryLimits,
  type DuckdbHandle,
} from '../../src/duckdbParser';
import { isFileSqlError, openFileSqlEngine, raggedColumnNames, type FileSqlFormat, type FileSqlSource } from '../../src/fileSqlEngine';
import { resolveFilters } from '../../src/filter';

const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');
const fixture = (name: string) => path.join(fixturesDir, name);

async function open(source: FileSqlSource): Promise<DuckdbHandle> {
  const opened = await openFileSqlEngine(source);
  if (isFileSqlError(opened)) {
    throw new Error(`engine failed to open: ${opened.error}`);
  }
  return opened;
}
const openFixture = (name: string, format: FileSqlFormat) => open({ format, fileName: name, fsPath: fixture(name) });

async function rowsOf(handle: DuckdbHandle, sql: string) {
  const outcome = await duckdbRunQuery(handle, sql, 1000);
  assert.ok(outcome && 'data' in outcome, JSON.stringify(outcome));
  return (outcome as { data: { headers: string[]; rows: string[][] } }).data;
}

/** The `tablas-sql-*` folders currently in the temp dir (an engine owns one while it is open). */
const engineFolders = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('tablas-sql-'));

describe('openFileSqlEngine', () => {
  it('opens its engine with extension auto-install off, so a query downloads nothing', async () => {
    const handle = await openFixture('simple.parquet', 'parquet');
    try {
      const reader = await handle.connection.runAndReadAll("SELECT current_setting('autoinstall_known_extensions') AS v");
      assert.strictEqual(reader.getRowObjectsJson()[0].v, false);
    } finally {
      handle.close();
    }
  });

  describe('a Parquet file', () => {
    it('is a view named after the file', async () => {
      const handle = await openFixture('filter.parquet', 'parquet');
      try {
        const data = await rowsOf(handle, 'select count(*) as n from filter');
        assert.deepStrictEqual(data.rows, [['7']]);
      } finally {
        handle.close();
      }
    });

    it('keeps the file\'s columns and types, so a result has type badges and statistics', async () => {
      const handle = await openFixture('filter.parquet', 'parquet');
      try {
        const outcome = await duckdbRunQuery(handle, 'select id, name, price from filter order by id', 100, { resultSeq: 3 });
        assert.ok(outcome && 'data' in outcome);
        const stats = await duckdbResultStats(handle, 3);
        assert.ok(stats && !stats.skippedReason);
        assert.deepStrictEqual(stats?.columns.map((c) => c.type), ['integer', 'text', 'float']);
        assert.ok(stats?.columns.every((c) => typeof c.nativeType === 'string' && c.nativeType !== ''));
      } finally {
        handle.close();
      }
    });

    it('reads nested columns', async () => {
      const handle = await openFixture('nested.parquet', 'parquet');
      try {
        const data = await rowsOf(handle, 'select id, info.x as x from nested order by id limit 1');
        assert.deepStrictEqual(data.rows, [['1', '1']]);
      } finally {
        handle.close();
      }
    });

    it('filters a result like a table (the same SQL as a DuckDB file)', async () => {
      const handle = await openFixture('filter.parquet', 'parquet');
      try {
        await duckdbRunQuery(handle, 'select * from filter', 1000, { resultSeq: 1 });
        const resolved = resolveFilters([{ column: 2, text: 'rome' }]);
        assert.ok(!('errors' in resolved));
        if (!('errors' in resolved)) {
          const outcome = await duckdbResultFilter(handle, 1, resolved.specs, 100);
          assert.ok('rows' in outcome);
          assert.deepStrictEqual('rows' in outcome ? outcome.rows.map((r) => r[0]) : [], ['1', '4']);
        }
      } finally {
        handle.close();
      }
    });

    it('offers the file\'s row positions to break a sort\'s ties, and sorts the same with them', async () => {
      const handle = await openFixture('filter.parquet', 'parquet');
      try {
        assert.deepStrictEqual([...(handle.positionedSources?.keys() ?? [])], ['"filter"']);
        const withPositions = await duckdbTableFilter(handle, 'filter', [], 100, { column: 5, dir: 'desc' });
        // Without them the view's rows are numbered instead: the same order, only slower.
        const numbered = await duckdbTableFilter({ ...handle, positionedSources: undefined }, 'filter', [], 100, {
          column: 5,
          dir: 'desc',
        });
        assert.ok('rows' in withPositions);
        assert.deepStrictEqual(withPositions.rows.map((r) => r[0]), ['7', '3', '4', '1', '2', '6', '5']);
        assert.deepStrictEqual(numbered, withPositions);
      } finally {
        handle.close();
      }
    });

    it('sorts a file that has a column named file_row_number by numbering its rows', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-frn-'));
      const file = path.join(dir, 'frn.parquet');
      const writer = await open({ format: 'csv', fileName: 'filter.csv', fsPath: fixture('filter.csv') });
      try {
        await writer.connection.run(
          `COPY (SELECT range % 2 AS v, 100 - range AS file_row_number FROM range(6)) TO '${file}' (FORMAT parquet)`
        );
      } finally {
        writer.close();
      }
      const handle = await open({ format: 'parquet', fileName: 'frn.parquet', fsPath: file });
      try {
        assert.strictEqual(handle.positionedSources?.size, 0);
        const outcome = await duckdbTableFilter(handle, 'frn', [], 100, { column: 0, dir: 'asc' });
        assert.ok('rows' in outcome);
        assert.deepStrictEqual(outcome.rows.map((r) => r[1]), ['100', '98', '96', '99', '97', '95']);
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('sorts a file in a Hive-partitioned folder with every column in its place', async () => {
      // DuckDB reads `year=2024/` in the path as a column, and puts it after `file_row_number`.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-hive-'));
      fs.mkdirSync(path.join(dir, 'year=2024'));
      const file = path.join(dir, 'year=2024', 'part-0.parquet');
      const writer = await open({ format: 'csv', fileName: 'filter.csv', fsPath: fixture('filter.csv') });
      try {
        await writer.connection.run(
          `COPY (SELECT * FROM (VALUES (1, 'b'), (2, 'a'), (3, 'b')) v(id, name)) TO '${file}' (FORMAT parquet)`
        );
      } finally {
        writer.close();
      }
      const handle = await open({ format: 'parquet', fileName: 'part-0.parquet', fsPath: file });
      try {
        assert.strictEqual(handle.positionedSources?.size, 1, 'the file position is still used, last');
        const sorted = await duckdbTableFilter(handle, 'part-0', [], 100, { column: 1, dir: 'asc' });
        assert.ok('rows' in sorted);
        assert.deepStrictEqual(sorted.rows, [['2', 'a', '2024'], ['1', 'b', '2024'], ['3', 'b', '2024']]);
        const resolved = resolveFilters([{ column: 2, text: '=2024' }]);
        assert.ok(!('errors' in resolved));
        const filtered = await duckdbTableFilter(handle, 'part-0', resolved.specs, 100, { column: 0, dir: 'desc' });
        assert.deepStrictEqual(filtered, {
          rows: [['3', 'b', '2024'], ['2', 'a', '2024'], ['1', 'b', '2024']],
          matchCount: 3,
        });
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('a CSV file', () => {
    it('is a view named after the file, with detected types', async () => {
      const handle = await openFixture('filter.csv', 'csv');
      try {
        const data = await rowsOf(handle, 'select sum(qty) as total, typeof(price) as t from filter group by 2');
        assert.deepStrictEqual(data.rows, [['145', 'DOUBLE']]);
      } finally {
        handle.close();
      }
    });

    it('reads with the delimiter and encoding the table view used', async () => {
      const latin = await open({
        format: 'csv',
        fileName: 'fidelity-latin1.csv',
        fsPath: fixture('fidelity-latin1.csv'),
        csv: { delimiter: ',', encoding: 'windows-1252' },
      });
      const semicolon = await open({
        format: 'csv',
        fileName: 'fidelity-semicolon.csv',
        fsPath: fixture('fidelity-semicolon.csv'),
        csv: { delimiter: ';', encoding: 'utf-8' },
      });
      try {
        assert.deepStrictEqual((await rowsOf(latin, 'select * from "fidelity-latin1"')).rows, [
          ['José', 'São Paulo'],
          ['Zoë', 'Köln'],
          // 0x80-0x9F: DuckDB's own `latin-1` refuses the whole file on these, so it reads a UTF-8 copy.
          ['“Q” – 5€', 'Œuvre'],
        ]);
        assert.deepStrictEqual((await rowsOf(latin, `select city from "fidelity-latin1" where name like '%5€'`)).rows, [['Œuvre']]);
        const data = await rowsOf(semicolon, 'select name, price from "fidelity-semicolon"');
        assert.deepStrictEqual(data.rows, [['Café', '1,5'], ['Té', '2,25']]);
      } finally {
        latin.close();
        semicolon.close();
      }
    });

    it('reads a UTF-16 file of either byte order (DuckDB itself reads little-endian only)', async () => {
      const text = '﻿id,name\n1,José\n2,Zoë\n';
      const little = Buffer.from(text, 'utf16le');
      const big = Buffer.from(little).swap16();
      assert.deepStrictEqual([...big.subarray(0, 2)], [0xfe, 0xff]);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      const handles: DuckdbHandle[] = [];
      try {
        fs.writeFileSync(path.join(dir, 'le.csv'), little);
        fs.writeFileSync(path.join(dir, 'be.csv'), big);
        handles.push(
          await open({ format: 'csv', fileName: 'le.csv', fsPath: path.join(dir, 'le.csv'), csv: { encoding: 'utf-16le' } }),
          await open({ format: 'csv', fileName: 'be.csv', fsPath: path.join(dir, 'be.csv'), csv: { encoding: 'utf-16be' } }),
          await open({ format: 'csv', fileName: 'be.csv', readBytes: async () => big, csv: { encoding: 'utf-16be' } })
        );
        for (const [handle, view] of [[handles[0], 'le'], [handles[1], 'be'], [handles[2], 'be']] as const) {
          const data = await rowsOf(handle, `select id::varchar, name from ${view} order by id`);
          assert.deepStrictEqual(data.headers, ['CAST(id AS VARCHAR)', 'name']);
          assert.deepStrictEqual(data.rows, [['1', 'José'], ['2', 'Zoë']], view);
        }
      } finally {
        handles.forEach((handle) => handle.close());
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reads a Windows-1252 file with no local path (bytes from the file system provider)', async () => {
      const bytes = fs.readFileSync(fixture('fidelity-latin1.csv'));
      const handle = await open({ format: 'csv', fileName: 'remote.csv', readBytes: async () => bytes, csv: { encoding: 'windows-1252' } });
      try {
        const data = await rowsOf(handle, 'select name from remote order by name');
        assert.deepStrictEqual(data.rows, [['José'], ['Zoë'], ['“Q” – 5€']]);
      } finally {
        handle.close();
      }
    });

    it('keeps a quoted, multi-line cell as one value', async () => {
      const handle = await openFixture('multiline.csv', 'csv');
      try {
        const data = await rowsOf(handle, 'select notes from multiline where id = 1');
        assert.deepStrictEqual(data.rows, [['First line\nSecond line\nThird line']]);
      } finally {
        handle.close();
      }
    });

    it('works in UTC for a timestamp that has a zone, whatever the machine\'s time zone', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'zoned.csv');
        fs.writeFileSync(file, 'id,ts\n1,2024-01-01 10:30:00+02\n2,2024-01-02 00:00:00+00\n');
        const handle = await open({ format: 'csv', fileName: 'zoned.csv', fsPath: file });
        try {
          // hour() works in the session's zone, which the engine pins to UTC (a bare cast to text
          // can be read straight from the file by DuckDB, so it would not show the zone).
          const data = await rowsOf(handle, 'select hour(ts) as h from zoned order by id');
          assert.deepStrictEqual(data.rows, [['8'], ['0']]);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('always takes the first row as the header, like the table view does', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'numbers.csv');
        fs.writeFileSync(file, '1,2\n3,4\n5,6\n');
        const handle = await open({ format: 'csv', fileName: 'numbers.csv', fsPath: file });
        try {
          const data = await rowsOf(handle, 'select * from numbers');
          assert.deepStrictEqual(data.headers, ['1', '2']);
          assert.deepStrictEqual(data.rows, [['3', '4'], ['5', '6']]);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reads a ragged file the table view widens: short rows are NULL-padded, extra fields get a column', async () => {
      const handle = await open({
        format: 'csv',
        fileName: 'fidelity-ragged.csv',
        fsPath: fixture('fidelity-ragged.csv'),
        csv: { delimiter: ',', encoding: 'utf-8', ragged: { headers: ['a', 'b', ''] } },
      });
      try {
        const data = await rowsOf(handle, 'select * from "fidelity-ragged"');
        assert.deepStrictEqual(data.headers, ['a', 'b', 'column2']);
        assert.deepStrictEqual(data.rows, [['1', '2', '3'], ['4', null, null]]);
      } finally {
        handle.close();
      }
    });

    it('pads a ragged file that also has a quoted line break', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'both.csv');
        fs.writeFileSync(file, 'a,b\n"x\ny",2,3\n4\n');
        const handle = await open({ format: 'csv', fileName: 'both.csv', fsPath: file, csv: { delimiter: ',', ragged: { headers: ['a', 'b', ''] } } });
        try {
          const data = await rowsOf(handle, 'select * from "both"');
          assert.deepStrictEqual(data.rows, [['x\ny', '2', '3'], ['4', null, null]]);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reads a row wider than the sniffer\'s sample, far down a ragged file', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'late.csv');
        let text = 'a,b\n';
        for (let i = 0; i < 30_000; i++) {
          text += `${i},x\n`;
        }
        fs.writeFileSync(file, text + '1,2,3,4\n');
        const handle = await open({
          format: 'csv',
          fileName: 'late.csv',
          fsPath: file,
          csv: { delimiter: ',', ragged: { headers: ['a', 'b', '', ''] } },
        });
        try {
          const data = await rowsOf(handle, 'select count(*) as n, count(column3) as c3, any_value(typeof(a)) as t from late');
          assert.deepStrictEqual(data.rows, [['30001', '1', 'BIGINT']]);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('names the columns of a ragged file uniquely: empty ones column<i>, repeats numbered', () => {
      assert.deepStrictEqual(raggedColumnNames(['a', 'b', '']), ['a', 'b', 'column2']);
      assert.deepStrictEqual(raggedColumnNames(['a', 'A', 'a', '', '']), ['a', 'A_1', 'a_2', 'column3', 'column4']);
      assert.deepStrictEqual(raggedColumnNames(['column1', '', 'column1_1']), ['column1', 'column1_1', 'column1_1_1']);
    });

    it('opens a ragged file with duplicate and empty header names', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'dup.csv');
        fs.writeFileSync(file, 'a,a,,c\n1,2,3,4,5\n6\n');
        const handle = await open({
          format: 'csv',
          fileName: 'dup.csv',
          fsPath: file,
          csv: { delimiter: ',', ragged: { headers: ['a', 'a', '', 'c', ''] } },
        });
        try {
          const data = await rowsOf(handle, 'select * from dup');
          assert.deepStrictEqual(data.headers, ['a', 'a_1', 'column2', 'c', 'column4']);
          assert.deepStrictEqual(data.rows, [['1', '2', '3', '4', '5'], ['6', null, null, null, null]]);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('opens a header-only and an empty file without failing', async () => {
      const headersOnly = await openFixture('headers-only.csv', 'csv');
      try {
        assert.deepStrictEqual((await rowsOf(headersOnly, 'select * from "headers-only"')).rows, []);
      } finally {
        headersOnly.close();
      }
      const empty = await openFixture('empty.csv', 'csv');
      try {
        assert.deepStrictEqual((await rowsOf(empty, 'select * from empty')).rows, []);
      } finally {
        empty.close();
      }
    });
  });

  describe('the name of the view', () => {
    const withCopy = async (fixtureName: string, copyName: string, format: FileSqlFormat, run: (h: DuckdbHandle) => Promise<void>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, copyName);
        fs.copyFileSync(fixture(fixtureName), file);
        const handle = await open({ format, fileName: copyName, fsPath: file });
        try {
          await run(handle);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    it('is the stem, quoted when it is not a plain identifier', async () => {
      await withCopy('filter.csv', 'sales-2024.final.csv', 'csv', async (handle) => {
        assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from "sales-2024.final"')).rows, [['7']]);
      });
      await withCopy('filter.parquet', 'my data 2024.parquet', 'parquet', async (handle) => {
        assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from "my data 2024"')).rows, [['7']]);
      });
      await withCopy('filter.csv', '2024.csv', 'csv', async (handle) => {
        assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from "2024"')).rows, [['7']]);
      });
    });

    it('can be a keyword or contain quotes', async () => {
      await withCopy('filter.csv', 'order.csv', 'csv', async (handle) => {
        assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from "order"')).rows, [['7']]);
      });
      await withCopy('filter.csv', 'say "hi".csv', 'csv', async (handle) => {
        assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from "say ""hi"""')).rows, [['7']]);
      });
    });

    it('is "data" for a file with no stem', async () => {
      await withCopy('filter.csv', '.csv', 'csv', async (handle) => {
        assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from data')).rows, [['7']]);
      });
    });

    it('handles a single quote in the path (the path is a SQL literal)', async () => {
      await withCopy('filter.csv', "it's here.csv", 'csv', async (handle) => {
        assert.deepStrictEqual((await rowsOf(handle, `select count(*) from "it's here"`)).rows, [['7']]);
      });
    });
  });

  describe('reading in place', () => {
    it('sees the file as it is at each query, not as it was when the engine opened', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'live.csv');
        fs.writeFileSync(file, 'a\n1\n2\n');
        const handle = await open({ format: 'csv', fileName: 'live.csv', fsPath: file });
        try {
          assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from live')).rows, [['2']]);
          fs.writeFileSync(file, 'a\n1\n2\n3\n4\n5\n');
          assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from live')).rows, [['5']]);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('does not copy the file: the engine folder holds no bytes of it', async () => {
      const before = engineFolders();
      const handle = await openFixture('filter.parquet', 'parquet');
      try {
        const created = engineFolders().filter((name) => !before.includes(name));
        assert.strictEqual(created.length, 1);
        assert.deepStrictEqual(fs.readdirSync(path.join(os.tmpdir(), created[0])).filter((n) => n.endsWith('.parquet')), []);
      } finally {
        handle.close();
      }
    });

    it('reports a file that was deleted meanwhile as a query error, not a crash', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'gone.csv');
        fs.writeFileSync(file, 'a\n1\n');
        const handle = await open({ format: 'csv', fileName: 'gone.csv', fsPath: file });
        try {
          fs.rmSync(file);
          const outcome = await duckdbRunQuery(handle, 'select * from gone', 10);
          assert.ok(outcome && 'error' in outcome);
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('a source without a usable path', () => {
    it('copies the bytes into a private folder and removes it on close', async () => {
      const before = engineFolders();
      const bytes = new Uint8Array(fs.readFileSync(fixture('filter.parquet')));
      const handle = await open({ format: 'parquet', fileName: 'remote.parquet', readBytes: async () => bytes });
      const created = engineFolders().filter((name) => !before.includes(name));
      assert.strictEqual(created.length, 1);
      const folder = path.join(os.tmpdir(), created[0]);
      assert.ok(fs.existsSync(path.join(folder, 'remote.parquet')), 'the copy keeps the file\'s name');
      assert.strictEqual((fs.statSync(folder).mode & 0o777), 0o700, 'the folder is private');
      assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from remote')).rows, [['7']]);
      handle.close();
      assert.ok(!fs.existsSync(folder), 'the folder is gone');
    });

    it('copies a local file whose path has glob characters, which DuckDB would expand', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-test-'));
      try {
        const file = path.join(dir, 'data[1].csv');
        fs.copyFileSync(fixture('filter.csv'), file);
        let readThroughMemory = 0;
        const handle = await open({
          format: 'csv',
          fileName: 'data[1].csv',
          fsPath: file,
          readBytes: async () => {
            readThroughMemory++;
            return new Uint8Array(fs.readFileSync(file));
          },
        });
        try {
          assert.deepStrictEqual((await rowsOf(handle, 'select count(*) from "data[1]"')).rows, [['7']]);
          assert.strictEqual(readThroughMemory, 0, 'a local file is copied on disk, never read into memory');
        } finally {
          handle.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fails with text when there is neither a path nor contents', async () => {
      const opened = await openFileSqlEngine({ format: 'csv', fileName: 'x.csv' });
      assert.ok(isFileSqlError(opened));
    });
  });

  describe('a file DuckDB cannot read', () => {
    it('comes back as an error, leaves no folder behind, and names the problem', async () => {
      const before = engineFolders();
      const opened = await openFileSqlEngine({ format: 'parquet', fileName: 'corrupt.parquet', fsPath: fixture('corrupt.parquet') });
      assert.ok(isFileSqlError(opened));
      assert.match(isFileSqlError(opened) ? opened.error : '', /^Could not read the file with DuckDB/);
      assert.deepStrictEqual(engineFolders().filter((name) => !before.includes(name)), []);
    });

    it('is the same for a file that does not exist', async () => {
      const opened = await openFileSqlEngine({ format: 'csv', fileName: 'nope.csv', fsPath: path.join(os.tmpdir(), 'tablas-nope.csv') });
      assert.ok(isFileSqlError(opened));
    });

    it('says a CSV is read more strictly than the table view reads it; a Parquet error has no such hint', async () => {
      const csv = await openFileSqlEngine({ format: 'csv', fileName: 'nope.csv', fsPath: path.join(os.tmpdir(), 'tablas-nope.csv') });
      assert.match(isFileSqlError(csv) ? csv.error : '', /table view reads CSV more leniently than DuckDB/);
      const parquet = await openFileSqlEngine({ format: 'parquet', fileName: 'corrupt.parquet', fsPath: fixture('corrupt.parquet') });
      assert.ok(isFileSqlError(parquet) && !/leniently/.test(parquet.error));
    });
  });

  describe('the guard and limits of the SQL box apply', () => {
    it('refuses a statement that writes', async () => {
      const handle = await openFixture('filter.csv', 'csv');
      try {
        const target = path.join(os.tmpdir(), 'tablas-must-not-exist.csv');
        const outcome = await duckdbRunQuery(handle, `COPY (SELECT 1) TO '${target}'`, 10);
        assert.ok(outcome && 'error' in outcome);
        assert.ok(!fs.existsSync(target));
      } finally {
        handle.close();
      }
    });

    it('holds a result as a table that is dropped on request', async () => {
      const original = queryLimits.maxResultRows;
      queryLimits.maxResultRows = 3;
      const handle = await openFixture('filter.csv', 'csv');
      try {
        const outcome = await duckdbRunQuery(handle, 'select * from filter', 2, { resultSeq: 8 });
        assert.ok(outcome && 'data' in outcome);
        assert.strictEqual((outcome as { capped?: boolean }).capped, true);
        assert.strictEqual((outcome as { materializedRows?: number }).materializedRows, 3);
        await duckdbDropResult(handle, 8);
        assert.strictEqual(await duckdbResultStats(handle, 8), undefined);
      } finally {
        queryLimits.maxResultRows = original;
        handle.close();
      }
    });
  });
});
