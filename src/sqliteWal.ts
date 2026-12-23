/**
 * Applies a SQLite write-ahead log (`<file>-wal`) to the bytes of the database it belongs
 * to, in memory, the way SQLite itself recovers a WAL when it opens a database.
 *
 * Why: a database in WAL mode keeps committed changes in `<file>-wal` until a checkpoint, so
 * a writer stopped without closing leaves the main file as an old snapshot. sql.js opens bytes
 * in memory and never sees a sibling file, so Tablas replays the log itself. Nothing on disk
 * is touched (the result is a new buffer), and `-shm`, an index SQLite rebuilds from the log,
 * is not read.
 *
 * Format: https://www.sqlite.org/fileformat2.html#walformat (integers big-endian; the magic's
 * low bit says whether the checksums add up big-endian words). A frame counts only if its salts
 * equal the header's and its running checksum is right; the first that fails ends the log. Only
 * frames up to the last commit (a non-zero database size) count.
 *
 * No `vscode` import: unit-tested directly.
 */

import { sniffFormat } from './formatSniff';

const WAL_HEADER_BYTES = 32;
const FRAME_HEADER_BYTES = 24;
const MAGIC_LITTLE_ENDIAN_SUMS = 0x377f0682;
const MAGIC_BIG_ENDIAN_SUMS = 0x377f0683;
const WAL_VERSION = 3007000;

/**
 * Largest `-wal` that is read with the file. SQLite checkpoints once the log passes 1000
 * pages (4 MB) by default, so a bigger one is a writer that turned that off or one huge
 * transaction; above this the file opens without it (as of its last checkpoint). Mutable for tests.
 */
export const sqliteWalLimits = { maxBytes: 256 * 1024 * 1024 };

/** A WAL that was applied: `bytes` is the database as of the last commit in it. */
export interface SqliteWalApplied {
  applied: true;
  bytes: Uint8Array;
  /**
   * Pages of the log whose bytes differ from `db`'s. SQLite leaves frames in the log after a
   * checkpoint until it restarts, so 0 means applying it changed nothing.
   */
  changedPages: number;
}

/**
 * A WAL that was not applied. `quiet` is for a log with nothing in it (no bytes, only a
 * header, or no commit), which is normal and not worth telling the user about.
 */
export interface SqliteWalSkipped {
  applied: false;
  reason: string;
  quiet?: boolean;
}

export type SqliteWalOutcome = SqliteWalApplied | SqliteWalSkipped;

/** Whether `bytes` start with a SQLite WAL header magic (cheap check for routing, not validation). */
export function isSqliteWalHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) {
    return false;
  }
  const magic = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
  return magic === MAGIC_LITTLE_ENDIAN_SUMS || magic === MAGIC_BIG_ENDIAN_SUMS;
}

/**
 * SQLite's WAL checksum (`walChecksumBytes`) over 32-bit words, two at a time, with 32-bit
 * wrap-around. `from`..`to` must span a multiple of 8 bytes.
 */
function checksum(
  view: DataView,
  from: number,
  to: number,
  bigEndianWords: boolean,
  seed: readonly [number, number]
): [number, number] {
  let s1 = seed[0];
  let s2 = seed[1];
  for (let i = from; i < to; i += 8) {
    s1 = (s1 + view.getUint32(i, !bigEndianWords) + s2) >>> 0;
    s2 = (s2 + view.getUint32(i + 4, !bigEndianWords) + s1) >>> 0;
  }
  return [s1, s2];
}

/** The page size a SQLite header field holds (a stored 1 means 65536), or undefined if not valid. */
function pageSizeOf(field: number): number | undefined {
  const size = field === 1 ? 65536 : field;
  return size >= 512 && size <= 65536 && (size & (size - 1)) === 0 ? size : undefined;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b);
}

/**
 * Returns `db` with every committed change in `wal` applied: the pages of the last commit,
 * the file as long as the database was then. `db` may be empty (a database whose first
 * transaction is still only in the log has a 0-byte main file). The result has its journal
 * mode bytes set to "rollback" (1), so sql.js does not look for a log it cannot have. `db` and
 * `wal` are not modified. Never throws.
 */
export function applySqliteWal(db: Uint8Array, wal: Uint8Array): SqliteWalOutcome {
  if (wal.byteLength < WAL_HEADER_BYTES + FRAME_HEADER_BYTES) {
    return { applied: false, reason: 'the log is empty', quiet: true };
  }
  const view = new DataView(wal.buffer, wal.byteOffset, wal.byteLength);
  const magic = view.getUint32(0, false);
  if (magic !== MAGIC_LITTLE_ENDIAN_SUMS && magic !== MAGIC_BIG_ENDIAN_SUMS) {
    return { applied: false, reason: 'it is not a SQLite write-ahead log' };
  }
  const bigEndianWords = magic === MAGIC_BIG_ENDIAN_SUMS;
  if (view.getUint32(4, false) !== WAL_VERSION) {
    return { applied: false, reason: `unsupported log version ${view.getUint32(4, false)}` };
  }
  const pageSize = pageSizeOf(view.getUint32(8, false));
  if (pageSize === undefined) {
    return { applied: false, reason: `invalid page size ${view.getUint32(8, false)}` };
  }
  const salt1 = view.getUint32(16, false);
  const salt2 = view.getUint32(20, false);
  let sums = checksum(view, 0, 24, bigEndianWords, [0, 0]);
  if (sums[0] !== view.getUint32(24, false) || sums[1] !== view.getUint32(28, false)) {
    return { applied: false, reason: 'its header checksum does not match' };
  }

  if (db.byteLength > 0) {
    if (db.byteLength < 18 || sniffFormat(db) !== 'sqlite') {
      // Not a SQLite file: leave the bytes alone so the open reports what the file is.
      return { applied: false, reason: 'the database file is not a SQLite database', quiet: true };
    }
    const dbPageSize = pageSizeOf((db[16] << 8) | db[17]);
    if (dbPageSize !== pageSize) {
      return {
        applied: false,
        reason: `its page size (${pageSize}) differs from the database's (${dbPageSize ?? 'invalid'})`,
      };
    }
  }

  const frameBytes = FRAME_HEADER_BYTES + pageSize;
  const frameCount = Math.floor((wal.byteLength - WAL_HEADER_BYTES) / frameBytes);

  // Every valid frame as [page number, offset of its page in `wal`], in log order, and how many
  // of them (and the database size in pages) the last commit covers.
  const frames: Array<[number, number]> = [];
  let committedFrames = 0;
  let dbPages = 0;
  for (let n = 0; n < frameCount; n++) {
    const at = WAL_HEADER_BYTES + n * frameBytes;
    if (view.getUint32(at + 8, false) !== salt1 || view.getUint32(at + 12, false) !== salt2) {
      break;
    }
    sums = checksum(view, at, at + 8, bigEndianWords, sums);
    sums = checksum(view, at + FRAME_HEADER_BYTES, at + frameBytes, bigEndianWords, sums);
    const pageNumber = view.getUint32(at, false);
    if (sums[0] !== view.getUint32(at + 16, false) || sums[1] !== view.getUint32(at + 20, false) || pageNumber === 0) {
      break;
    }
    frames.push([pageNumber, at + FRAME_HEADER_BYTES]);
    const commitPages = view.getUint32(at + 4, false);
    if (commitPages !== 0) {
      committedFrames = frames.length;
      dbPages = commitPages;
    }
  }
  if (committedFrames === 0) {
    return { applied: false, reason: 'the log has no committed change', quiet: true };
  }

  const size = dbPages * pageSize;
  // Every page of the result is in the file or the log; a size past both is a corrupt count,
  // and would otherwise be a huge allocation.
  if (size > db.byteLength + wal.byteLength) {
    return { applied: false, reason: `its database size (${dbPages} pages) does not fit the files` };
  }
  const out = new Uint8Array(size);
  out.set(size < db.byteLength ? db.subarray(0, size) : db);
  const newest = new Map<number, number>();
  for (const [page, offset] of frames.slice(0, committedFrames)) {
    newest.set(page, offset);
  }
  let changedPages = 0;
  for (const [page, offset] of newest) {
    if (page <= dbPages) {
      const at = (page - 1) * pageSize;
      const content = wal.subarray(offset, offset + pageSize);
      if (!sameBytes(db.subarray(at, at + pageSize), content)) {
        changedPages++;
      }
      out.set(content, at);
    }
  }
  // Read and write version 2 = WAL. The copy has no log, so say it is a plain database.
  out[18] = 1;
  out[19] = 1;
  return { applied: true, bytes: out, changedPages };
}

/** A `-wal` as the provider found it next to the file. */
export interface SqliteLog {
  /** Its bytes; unset when there is none or it was not read. */
  wal?: Uint8Array;
  /** Its file name, for the note (`app.db-wal`). */
  name?: string;
  /** Why a log that exists was not read (too large, unreadable). */
  skipped?: string;
}

/**
 * The database bytes to open (`db` with the log applied, once) and a line for the user about
 * what the log did: changes from it that the file does not have yet, or why it was left out.
 * No note for no log, an empty one, or one that adds nothing.
 */
export function resolveSqliteWal(db: Uint8Array, log: SqliteLog = {}): { bytes: Uint8Array; note?: string } {
  const name = log.name ?? 'the -wal file';
  if (log.wal === undefined) {
    return { bytes: db, note: log.skipped === undefined ? undefined : `Ignored ${name}: ${log.skipped}` };
  }
  const outcome = applySqliteWal(db, log.wal);
  if (!outcome.applied) {
    return { bytes: db, note: outcome.quiet ? undefined : `Ignored ${name}: ${outcome.reason}` };
  }
  const n = outcome.changedPages;
  const note =
    n === 0
      ? undefined
      : `Includes ${n} ${n === 1 ? 'page' : 'pages'} from ${name} that ${n === 1 ? 'is' : 'are'} not in the database file yet (not checkpointed)`;
  return { bytes: outcome.bytes, note };
}

/** How `readSqliteSnapshot` looks at a database and its log. */
export interface SqliteFileSource {
  /** Changes when the database file (not the log) does. */
  fileStamp: () => Promise<string | undefined>;
  readLog: () => Promise<SqliteLog>;
  /** `log`: what `readLog` just returned. */
  readFile: (log: SqliteLog) => Promise<Uint8Array>;
  /** Changes when the log does; `undefined` = no log. */
  logStamp: () => Promise<string | undefined>;
}

export interface SqliteSnapshot {
  db: Uint8Array;
  log: SqliteLog;
  /** False when the file and the log may be of two different moments. */
  consistent: boolean;
}

/**
 * Reads the log and then the file, so a checkpoint in between is harmless, unless the writer also
 * added to the log or restarted it: the older log would go over a newer file. So the read is tried
 * again (up to `attempts` times) when the file changed meanwhile and the log did too.
 */
export async function readSqliteSnapshot(source: SqliteFileSource, attempts: number): Promise<SqliteSnapshot> {
  for (let attempt = 1; ; attempt++) {
    const before = await source.fileStamp();
    const logBefore = await source.logStamp();
    const log = await source.readLog();
    const db = await source.readFile(log);
    let consistent = (await source.fileStamp()) === before;
    // A file that moved under an untouched log is that log being checkpointed into it: harmless.
    if (!consistent && log.wal !== undefined && logBefore !== undefined) {
      consistent = (await source.logStamp()) === logBefore;
    }
    if (consistent || attempt >= attempts) {
      return { db, log, consistent };
    }
  }
}
