/**
 * Tells file formats apart by their first bytes, not their extension.
 *
 * VS Code picks a custom editor by file name only, and `.db` is used by SQLite
 * and DuckDB alike (DuckDB's UI extension keeps its notebooks in `ui.db`, and
 * dbt-duckdb projects often name their warehouse `dev.db`). The database editors
 * sniff the header to choose the engine (see `databaseEditors.ts`), and the
 * parsers use the sniff to say what a file they cannot open looks like.
 *
 * No `vscode` import: unit-tested directly.
 */

import * as fs from 'fs';

/** What the first bytes of a file look like. */
export type SniffedFormat =
  | 'empty'
  | 'sqlite'
  | 'duckdb'
  | 'parquet'
  | 'zip'
  | 'ole'
  | 'gzip'
  | 'text'
  | 'unknown';

/** How many leading bytes `sniffFormat` looks at (more are ignored). */
export const SNIFF_BYTES = 512;

/** The first `length` bytes (fewer for a shorter file) of the local file at `fsPath`, read without reading the rest. */
export async function readFileHeadAt(fsPath: string, length: number = SNIFF_BYTES): Promise<Uint8Array> {
  const handle = await fs.promises.open(fsPath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** First 16 bytes of every SQLite database file. */
const SQLITE_MAGIC = 'SQLite format 3\0';

/**
 * A DuckDB database starts with an 8-byte checksum, then `DUCK` (the main
 * header's magic), the same in storage v64 (DuckDB 1.x) and DuckDB 2.x files.
 */
const DUCKDB_MAGIC = 'DUCK';
const DUCKDB_MAGIC_OFFSET = 8;

/** Compound File Binary (OLE2): legacy `.xls`, and encrypted/password-protected `.xlsx`. */
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function hasAscii(bytes: Uint8Array, offset: number, magic: string): boolean {
  if (bytes.byteLength < offset + magic.length) {
    return false;
  }
  for (let i = 0; i < magic.length; i++) {
    if (bytes[offset + i] !== magic.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function hasBytes(bytes: Uint8Array, magic: readonly number[]): boolean {
  return bytes.byteLength >= magic.length && magic.every((b, i) => bytes[i] === b);
}

/**
 * Classifies a file from its first bytes (pass at least `SNIFF_BYTES` when the
 * file has them; a whole file works too). Never throws.
 */
export function sniffFormat(head: Uint8Array): SniffedFormat {
  if (head.byteLength === 0) {
    return 'empty';
  }
  if (hasAscii(head, 0, SQLITE_MAGIC)) {
    return 'sqlite';
  }
  if (hasAscii(head, DUCKDB_MAGIC_OFFSET, DUCKDB_MAGIC)) {
    return 'duckdb';
  }
  // PAR1 = plain Parquet, PARE = Parquet with an encrypted footer.
  if (hasAscii(head, 0, 'PAR1') || hasAscii(head, 0, 'PARE')) {
    return 'parquet';
  }
  if (hasBytes(head, [0x50, 0x4b, 0x03, 0x04])) {
    return 'zip';
  }
  if (hasBytes(head, OLE_MAGIC)) {
    return 'ole';
  }
  if (hasBytes(head, [0x1f, 0x8b])) {
    return 'gzip';
  }
  return looksLikeText(head.subarray(0, SNIFF_BYTES)) ? 'text' : 'unknown';
}

/** Share of control bytes (other than tab, newlines, form feed, ESC) above which a sample is not text. */
const MAX_CONTROL_SHARE = 0.02;

/**
 * Whether a sample reads as text: valid UTF-8 (a character cut by the end of the
 * sample is allowed) with no NUL and almost no other control bytes. Encrypted or
 * compressed data (a SQLCipher database starts with random bytes) has a NUL-free
 * first 512 bytes about one time in seven, but is never valid UTF-8 that long.
 */
function looksLikeText(sample: Uint8Array): boolean {
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) {
      return false;
    }
    if ((byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c && byte !== 0x1b) || byte === 0x7f) {
      control++;
    }
  }
  if (control > sample.byteLength * MAX_CONTROL_SHARE) {
    return false;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // A UTF-8 character is at most 4 bytes, so at most 3 of them can be cut off at the end.
  for (let cut = 0; cut <= Math.min(3, sample.byteLength - 1); cut++) {
    try {
      decoder.decode(sample.subarray(0, sample.byteLength - cut));
      return true;
    } catch {
      // try again without a possibly cut last character
    }
  }
  return false;
}

/** The two engines a database file can be opened with. */
export type DatabaseEngine = 'sqlite' | 'duckdb';

/**
 * Which engine opens a database file: the one its header names. An empty file
 * goes to DuckDB whatever its name: it is often one a build is about to write
 * (`dbt build` on a `dev.db`), and only the DuckDB viewer can refresh into it
 * (an empty file has no tables either way). Anything else (corrupt, another
 * format, or `undefined`: the file could not be read) goes to `fallback`, the
 * engine its extension implies, which reports it the way it always has.
 */
export function databaseEngineFor(format: SniffedFormat | undefined, fallback: DatabaseEngine): DatabaseEngine {
  if (format === 'sqlite' || format === 'duckdb') {
    return format;
  }
  return format === 'empty' ? 'duckdb' : fallback;
}

/** A phrase naming a sniffed format for an error message ("a Parquet file"), or `undefined` when there is nothing useful to say. */
export function describeSniffedFormat(format: SniffedFormat): string | undefined {
  switch (format) {
    case 'sqlite':
      return 'a SQLite database';
    case 'duckdb':
      return 'a DuckDB database';
    case 'parquet':
      return 'a Parquet file';
    case 'zip':
      return 'a ZIP archive (such as an .xlsx workbook)';
    case 'ole':
      return 'an OLE compound file (such as a legacy .xls or a password-protected workbook)';
    case 'gzip':
      return 'gzip-compressed data';
    case 'text':
      return 'a text file';
    default:
      return undefined;
  }
}

/** `" It looks like <format>."`, or `''` when the sniff says nothing useful. Appended to "not a X file" errors. */
export function looksLikeSuffix(format: SniffedFormat): string {
  const described = describeSniffedFormat(format);
  return described === undefined ? '' : ` It looks like ${described}.`;
}
