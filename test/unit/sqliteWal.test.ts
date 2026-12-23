import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { applySqliteWal, isSqliteWalHeader, resolveSqliteWal, readSqliteSnapshot } from '../../src/sqliteWal';
import { openSqliteDatabase, parseSqlite, type SqliteHandle } from '../../src/sqliteParser';

// process.cwd(), not __dirname: works under ts-node and from out/ alike.
const fixturesDir = path.join(process.cwd(), 'test', 'fixtures');

function fixture(name: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(path.join(fixturesDir, name)));
}

/** Rows of `SELECT id, label FROM items ORDER BY id` as `id:label` strings. */
function items(handle: SqliteHandle): string[] {
  const result = handle.db.exec('SELECT id, label FROM items ORDER BY id');
  return (result[0]?.values ?? []).map((row) => `${row[0]}:${row[1]}`);
}

async function open(db: Uint8Array, wal?: Uint8Array): Promise<SqliteHandle> {
  const { bytes, note } = resolveSqliteWal(db, { wal, name: 'wal.db-wal' });
  const opened = await openSqliteDatabase(bytes, note);
  assert.ok(!('error' in opened), 'error' in opened ? opened.error.message : '');
  return opened as SqliteHandle;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a).equals(b);
}

const PAGE = 4096;
const FRAME = 24 + PAGE;

describe('applySqliteWal', () => {
  const db = fixture('wal.db');
  const wal = fixture('wal.db-wal');

  it('the main file alone is the last checkpoint', async () => {
    const handle = await open(db);
    try {
      assert.deepStrictEqual(items(handle), ['1:one', '2:two']);
      assert.strictEqual(handle.walNote, undefined);
    } finally {
      handle.close();
    }
  });

  it('applies the committed frames: newest page wins, new tables and deletes show', async () => {
    const handle = await open(db, wal);
    try {
      assert.deepStrictEqual(items(handle), ['1:ONE (updated)', '3:three', '4:four', '5:five']);
      assert.deepStrictEqual(handle.db.exec('SELECT k, v FROM extra')[0].values, [['a', 1]]);
      assert.match(handle.walNote ?? '', /^Includes \d+ pages? from wal\.db-wal/);
    } finally {
      handle.close();
    }
  });

  it('does not modify its inputs', () => {
    const dbCopy = db.slice();
    const walCopy = wal.slice();
    const outcome = applySqliteWal(dbCopy, walCopy);
    assert.ok(outcome.applied);
    assert.deepStrictEqual(dbCopy, db);
    assert.deepStrictEqual(walCopy, wal);
  });

  it('writes the copy as a rollback-journal database, as long as the last commit says', () => {
    const outcome = applySqliteWal(db, wal);
    assert.ok(outcome.applied);
    assert.strictEqual(outcome.bytes[18], 1);
    assert.strictEqual(outcome.bytes[19], 1);
    assert.strictEqual(outcome.bytes.byteLength % PAGE, 0);
    assert.ok(outcome.changedPages > 0);
  });

  it('opens a database whose main file is empty from the log alone', async () => {
    const handle = await open(new Uint8Array(0), fixture('wal-only.db-wal'));
    try {
      assert.deepStrictEqual(items(handle), ['1:ONE (updated)', '3:three', '4:four', '5:five']);
    } finally {
      handle.close();
    }
  });

  it('says nothing when the log only repeats pages the file already has (a checkpointed log not yet restarted)', async () => {
    // A checkpointed file: the replay's pages with the journal-mode bytes a WAL database has (2),
    // which the replay itself rewrites to 1.
    const applied = applySqliteWal(db, wal);
    assert.ok(applied.applied);
    const checkpointed = applied.bytes.slice();
    checkpointed[18] = 2;
    checkpointed[19] = 2;
    const again = applySqliteWal(checkpointed, wal);
    assert.ok(again.applied);
    assert.strictEqual(again.changedPages, 0);
    const handle = await open(checkpointed, wal);
    try {
      assert.strictEqual(handle.walNote, undefined);
    } finally {
      handle.close();
    }
  });

  it('says why a log that was not read is left out', () => {
    const { bytes, note } = resolveSqliteWal(db, { skipped: 'it is larger than 256 MB', name: 'wal.db-wal' });
    assert.strictEqual(bytes, db);
    assert.strictEqual(note, 'Ignored wal.db-wal: it is larger than 256 MB');
  });

  it('an empty file stays empty, without a note, when its log has nothing committed', () => {
    const empty = new Uint8Array(0);
    for (const log of [undefined, new Uint8Array(0), wal.subarray(0, 32)]) {
      const resolved = resolveSqliteWal(empty, { wal: log });
      assert.strictEqual(resolved.bytes.byteLength, 0);
      assert.strictEqual(resolved.note, undefined);
    }
    assert.ok(resolveSqliteWal(empty, { wal: fixture('wal-only.db-wal') }).bytes.byteLength > 0);
  });

  it('parseSqlite gives an empty database for an empty file and an empty log, not an error', async () => {
    const outcome = await parseSqlite(new Uint8Array(0), undefined, undefined, { wal: new Uint8Array(0) });
    assert.ok(outcome.success);
    assert.strictEqual(outcome.data.tables.length, 0);
  });

  it('parseSqlite shows the note beside the table', async () => {
    const outcome = await parseSqlite(db, undefined, 'items', { wal, name: 'wal.db-wal' });
    assert.ok(outcome.success);
    assert.strictEqual(outcome.data.data.rowCount, 4);
    assert.match(outcome.data.data.sourceNote ?? '', /wal\.db-wal/);
  });

  describe('a log that stops early', () => {
    function frameCount(): number {
      return Math.floor((wal.byteLength - 32) / FRAME);
    }

    it('cut mid-frame gives the last commit before the cut', async () => {
      const cut = wal.subarray(0, 32 + (frameCount() - 1) * FRAME + 100);
      const outcome = applySqliteWal(db, cut);
      const full = applySqliteWal(db, wal);
      const before = applySqliteWal(db, wal.subarray(0, 32 + (frameCount() - 1) * FRAME));
      assert.ok(outcome.applied && full.applied && before.applied);
      assert.ok(sameBytes(outcome.bytes, before.bytes));
      assert.ok(!sameBytes(outcome.bytes, full.bytes));
    });

    it('stops at a frame whose checksum is wrong, keeping the commits before it', () => {
      // Flip a byte in the last frame's page: the earlier commits still apply.
      const bad = wal.slice();
      bad[32 + (frameCount() - 1) * FRAME + 24 + 10] ^= 0xff;
      const outcome = applySqliteWal(db, bad);
      const before = applySqliteWal(db, wal.subarray(0, 32 + (frameCount() - 1) * FRAME));
      assert.ok(outcome.applied && before.applied);
      assert.ok(sameBytes(outcome.bytes, before.bytes));
    });

    it('a flipped byte in the first frame leaves nothing committed', () => {
      const bad = wal.slice();
      bad[32 + 24 + 10] ^= 0xff;
      const outcome = applySqliteWal(db, bad);
      assert.strictEqual(outcome.applied, false);
      assert.strictEqual(!outcome.applied && outcome.quiet, true);
    });

    it('ignores frames after the last commit', () => {
      // Cut right after a frame that is not a commit but follows one: the commit before it
      // is the end of what applies.
      const view = new DataView(wal.buffer, wal.byteOffset, wal.byteLength);
      const commits = Array.from({ length: frameCount() }, (_, n) => view.getUint32(32 + n * FRAME + 4, false) !== 0);
      const at = commits.findIndex((isCommit, n) => !isCommit && commits.slice(0, n).some(Boolean));
      assert.ok(at > 0, 'the fixture has a frame that is not a commit after a commit');
      const lastCommit = commits.lastIndexOf(true, at);
      const outcome = applySqliteWal(db, wal.subarray(0, 32 + (at + 1) * FRAME));
      const atCommit = applySqliteWal(db, wal.subarray(0, 32 + (lastCommit + 1) * FRAME));
      assert.ok(outcome.applied && atCommit.applied);
      assert.ok(sameBytes(outcome.bytes, atCommit.bytes));
    });
  });

  describe('a log that is not usable', () => {
    function skipped(db: Uint8Array, wal: Uint8Array): { reason: string; quiet?: boolean } {
      const outcome = applySqliteWal(db, wal);
      assert.strictEqual(outcome.applied, false);
      return outcome as { reason: string; quiet?: boolean };
    }

    it('an empty or header-only log is quiet', () => {
      assert.strictEqual(skipped(db, new Uint8Array(0)).quiet, true);
      assert.strictEqual(skipped(db, wal.subarray(0, 32)).quiet, true);
    });

    it('a wrong magic is reported', () => {
      const bad = wal.slice();
      bad[0] = 0;
      assert.match(skipped(db, bad).reason, /not a SQLite write-ahead log/);
    });

    it('a wrong header checksum is reported', () => {
      const bad = wal.slice();
      bad[17] ^= 1; // salt
      assert.match(skipped(db, bad).reason, /header checksum/);
    });

    it('a page size that differs from the database is reported', () => {
      // A db that says 8192 next to a 4096 log (page size field is big-endian at 16).
      const other = db.slice();
      other[16] = 0x20;
      other[17] = 0x00;
      assert.match(skipped(other, wal).reason, /page size/);
    });

    it('leaves a file that is not SQLite to the open, which says what it is', () => {
      assert.strictEqual(skipped(new TextEncoder().encode('just some text, not a database'), wal).quiet, true);
    });
  });

  describe('big-endian checksums (magic 0x377f0683)', () => {
    /** Builds a log with one committed frame of `page` (page number 1) the way a big-endian machine writes it. */
    function build(page: Uint8Array, pageSize: number, commitPages: number): Uint8Array {
      const out = new Uint8Array(32 + 24 + pageSize);
      const view = new DataView(out.buffer);
      const sum = (from: number, to: number, seed: [number, number]): [number, number] => {
        let [s1, s2] = seed;
        for (let i = from; i < to; i += 8) {
          s1 = (s1 + view.getUint32(i, false) + s2) >>> 0;
          s2 = (s2 + view.getUint32(i + 4, false) + s1) >>> 0;
        }
        return [s1, s2];
      };
      view.setUint32(0, 0x377f0683, false);
      view.setUint32(4, 3007000, false);
      view.setUint32(8, pageSize, false);
      view.setUint32(16, 0x11111111, false);
      view.setUint32(20, 0x22222222, false);
      let sums = sum(0, 24, [0, 0]);
      view.setUint32(24, sums[0], false);
      view.setUint32(28, sums[1], false);
      view.setUint32(32, 1, false); // page number
      view.setUint32(36, commitPages, false);
      view.setUint32(40, 0x11111111, false);
      view.setUint32(44, 0x22222222, false);
      out.set(page, 56);
      sums = sum(32, 40, sums);
      sums = sum(56, 56 + pageSize, sums);
      view.setUint32(48, sums[0], false);
      view.setUint32(52, sums[1], false);
      return out;
    }

    it('is read with the words the magic names', () => {
      const page = new Uint8Array(PAGE);
      new TextEncoder().encodeInto('SQLite format 3\0', page);
      page[16] = 0x10; // 4096
      page[17] = 0x00;
      page[18] = 2;
      page[19] = 2;
      const outcome = applySqliteWal(new Uint8Array(0), build(page, PAGE, 1));
      assert.ok(outcome.applied);
      assert.strictEqual(outcome.bytes.byteLength, PAGE);
      assert.strictEqual(outcome.bytes[18], 1);
    });

    it('rejects the same bytes read as little-endian words', () => {
      const page = new Uint8Array(PAGE);
      const wal = build(page, PAGE, 1);
      wal[3] = 0x82; // magic now says little-endian sums: the stored ones no longer match
      assert.strictEqual(applySqliteWal(new Uint8Array(0), wal).applied, false);
    });
  });
});

describe('isSqliteWalHeader', () => {
  it('knows both magics and nothing else', () => {
    assert.strictEqual(isSqliteWalHeader(fixture('wal.db-wal')), true);
    assert.strictEqual(isSqliteWalHeader(new Uint8Array([0x37, 0x7f, 0x06, 0x83])), true);
    assert.strictEqual(isSqliteWalHeader(fixture('wal.db')), false);
    assert.strictEqual(isSqliteWalHeader(new Uint8Array(0)), false);
    assert.strictEqual(isSqliteWalHeader(new Uint8Array([0x37, 0x7f])), false);
  });
});

describe('readSqliteSnapshot', () => {
  /** A source whose file and log stamps follow the lists given (two of each per attempt). */
  function source(files: string[], logs: string[]) {
    let reads = 0;
    return {
      reads: () => reads,
      fileStamp: async () => files.shift(),
      logStamp: async () => logs.shift(),
      readLog: async () => ({ wal: new Uint8Array(40) }),
      readFile: async () => new Uint8Array([++reads]),
    };
  }

  it('takes a read during which the file did not change, whatever was appended to the log', async () => {
    const files = source(['a', 'a'], ['1']);
    assert.strictEqual((await readSqliteSnapshot(files, 3)).consistent, true);
    assert.strictEqual(files.reads(), 1);
  });

  it('reads again when the file and the log both changed', async () => {
    const files = source(['a', 'b', 'b', 'b'], ['1', '2', '2']);
    const snapshot = await readSqliteSnapshot(files, 3);
    assert.strictEqual(snapshot.consistent, true);
    assert.deepStrictEqual([...snapshot.db], [2]);
  });

  it('accepts a changed file whose log was not touched (a checkpoint of it)', async () => {
    const files = source(['a', 'b'], ['1', '1']);
    assert.strictEqual((await readSqliteSnapshot(files, 3)).consistent, true);
    assert.strictEqual(files.reads(), 1);
  });

  it('gives up after the last attempt and says the read is not consistent', async () => {
    const files = source(['a', 'b', 'c', 'd'], ['1', '2', '3', '4']);
    assert.strictEqual((await readSqliteSnapshot(files, 2)).consistent, false);
    assert.strictEqual(files.reads(), 2);
  });
});
