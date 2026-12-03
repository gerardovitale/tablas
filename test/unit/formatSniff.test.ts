import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  databaseEngineFor,
  describeSniffedFormat,
  looksLikeSuffix,
  sniffFormat,
  SNIFF_BYTES,
  type SniffedFormat,
} from '../../src/formatSniff';

// process.cwd(), not __dirname: works under ts-node and from out/ alike.
const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

function head(name: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(path.join(fixturesDir, name))).subarray(0, SNIFF_BYTES);
}

describe('sniffFormat', () => {
  const fixtures: Array<[string, SniffedFormat]> = [
    ['simple.db', 'sqlite'],
    ['empty.db', 'sqlite'],
    ['simple.duckdb', 'duckdb'],
    ['storage-v2.duckdb', 'duckdb'],
    ['qualified-views.duckdb', 'duckdb'],
    ['duckdb-content.db', 'duckdb'],
    ['simple.parquet', 'parquet'],
    ['simple.xlsx', 'zip'],
    ['simple.csv', 'text'],
    ['corrupt.db', 'text'],
    ['corrupt.duckdb', 'text'],
  ];
  for (const [name, expected] of fixtures) {
    it(`${name} -> ${expected}`, () => {
      assert.strictEqual(sniffFormat(head(name)), expected);
    });
  }

  it('reads the whole-file bytes the parsers pass as well as a head', () => {
    assert.strictEqual(sniffFormat(new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'simple.duckdb')))), 'duckdb');
  });

  it('knows encrypted Parquet, OLE and gzip by their magic', () => {
    assert.strictEqual(sniffFormat(Buffer.from('PARE\0\0\0\0')), 'parquet');
    assert.strictEqual(sniffFormat(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0])), 'ole');
    assert.strictEqual(sniffFormat(Uint8Array.from([0x1f, 0x8b, 8, 0])), 'gzip');
  });

  it('calls empty input empty and binary it cannot place unknown', () => {
    assert.strictEqual(sniffFormat(new Uint8Array()), 'empty');
    assert.strictEqual(sniffFormat(Uint8Array.from([1, 2, 0, 4])), 'unknown');
  });

  it('never throws on inputs shorter than any magic', () => {
    for (let n = 1; n < 16; n++) {
      assert.notStrictEqual(sniffFormat(Buffer.from('SQLite format 3\0').subarray(0, n)), 'sqlite');
    }
    // `DUCK` sits at bytes 8-11: twelve bytes are the least that can show it.
    for (let n = 1; n < 12; n++) {
      assert.notStrictEqual(sniffFormat(head('simple.duckdb').subarray(0, n)), 'duckdb');
    }
    assert.strictEqual(sniffFormat(head('simple.duckdb').subarray(0, 12)), 'duckdb');
  });

  it('does not call random bytes without a NUL text (an encrypted database)', () => {
    let seed = 42;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed >>> 23;
    };
    for (let trial = 0; trial < 50; trial++) {
      const bytes = Uint8Array.from({ length: SNIFF_BYTES }, () => 1 + (random() % 255));
      assert.strictEqual(sniffFormat(bytes), 'unknown');
    }
  });

  it('calls UTF-8 text text, even with a character cut at the end of the sample', () => {
    const text = Buffer.from('naïve,café\r\n'.repeat(60));
    assert.strictEqual(sniffFormat(text.subarray(0, SNIFF_BYTES)), 'text');
    const cut = Buffer.concat([Buffer.alloc(SNIFF_BYTES - 1, 0x61), Buffer.from('é')]);
    assert.strictEqual(sniffFormat(cut.subarray(0, SNIFF_BYTES)), 'text');
  });

  it('does not call Latin-1 or control-heavy bytes text', () => {
    assert.strictEqual(sniffFormat(Buffer.from('caf\xe9 caf\xe9 caf\xe9', 'latin1')), 'unknown');
    assert.strictEqual(sniffFormat(Uint8Array.from({ length: 100 }, (_, i) => (i % 5 === 0 ? 1 : 0x61))), 'unknown');
  });

  it('only looks at the first SNIFF_BYTES for the text check', () => {
    const bytes = new Uint8Array(SNIFF_BYTES + 10).fill(0x41);
    bytes[SNIFF_BYTES + 5] = 0;
    assert.strictEqual(sniffFormat(bytes), 'text');
  });
});

describe('databaseEngineFor', () => {
  it('follows the header whatever the extension implies', () => {
    assert.strictEqual(databaseEngineFor('duckdb', 'sqlite'), 'duckdb');
    assert.strictEqual(databaseEngineFor('sqlite', 'duckdb'), 'sqlite');
  });

  it('opens an empty file with DuckDB, the engine that can refresh into it', () => {
    assert.strictEqual(databaseEngineFor('empty', 'sqlite'), 'duckdb');
    assert.strictEqual(databaseEngineFor('empty', 'duckdb'), 'duckdb');
  });

  it('falls back to the extension for anything else, and for a file that could not be read', () => {
    for (const format of ['parquet', 'zip', 'ole', 'gzip', 'text', 'unknown', undefined] as const) {
      assert.strictEqual(databaseEngineFor(format, 'sqlite'), 'sqlite');
      assert.strictEqual(databaseEngineFor(format, 'duckdb'), 'duckdb');
    }
  });
});

describe('describeSniffedFormat / looksLikeSuffix', () => {
  it('names the formats worth naming', () => {
    assert.strictEqual(describeSniffedFormat('parquet'), 'a Parquet file');
    assert.strictEqual(looksLikeSuffix('duckdb'), ' It looks like a DuckDB database.');
  });

  it('says nothing for empty or unknown bytes', () => {
    assert.strictEqual(describeSniffedFormat('empty'), undefined);
    assert.strictEqual(looksLikeSuffix('unknown'), '');
  });
});
