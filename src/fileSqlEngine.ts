import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DuckDBInstance, version } from '@duckdb/node-api';
import { DUCKDB_INSTANCE_SETTINGS, tempCopyName, type DuckdbHandle } from './duckdbParser';
import { quoteIdentifier, quoteSqlString, viewNameForFile } from './sqlNames';
import { decodeWindows1252, type TextEncodingName } from './textDecode';
import { errorMessage } from './tableData';

/**
 * The DuckDB engine behind a Parquet or CSV file: an in-memory DuckDB with the file exposed as a
 * view named after it (`sales_2024.parquet` -> `select * from sales_2024`). For a Parquet file it
 * is the only reader (grid, statistics, filters, SQL box); for a CSV the grid still comes from
 * PapaParse and DuckDB is only what the SQL box queries. Either way the same statement guard,
 * limits, result tables, statistics and filters apply as for a DuckDB file (everything in
 * `duckdbParser.ts` takes the handle this returns).
 *
 * A local file is read *in place* (`read_parquet('<path>')`): no copy, so a multi-GB file costs
 * nothing until it is queried, and each query sees the file as it is then, as the table view's
 * statistics and filters (which re-read on demand) do. Only what cannot be read by path is
 * copied, into a private temp folder: a non-`file:` source (its bytes come from the
 * `FileSystemProvider`) and a path with glob characters (DuckDB would expand them). The folder
 * also holds DuckDB's spill files and goes away with `close()`. Kept free of any `vscode` import
 * so it can be unit-tested from `test/unit/`.
 */

export type FileSqlFormat = 'parquet' | 'csv';

export interface FileSqlSource {
  format: FileSqlFormat;
  /** The file's name, which names the view (and the temp copy, if one is needed). */
  fileName: string;
  /** Its path on a local disk, when it has one: read in place. */
  fsPath?: string;
  /** Its bytes, for a source without a local path (called once, when the engine opens). */
  readBytes?: () => Promise<Uint8Array>;
  /** A CSV's delimiter and encoding as the table view read them, so DuckDB reads the same columns. */
  csv?: CsvReadOptions;
}

export interface CsvReadOptions {
  delimiter?: string;
  encoding?: TextEncodingName;
  /**
   * Set when the table view found rows with a different field count than the header; carries the
   * table's headers (padded to the widest row). DuckDB's sniffer refuses such a file unless it
   * pads (`null_padding`, which needs the single-threaded reader), and it takes the width from a
   * sample of the first ~20k rows, so a wider row further down would still fail: the names fix it.
   */
  ragged?: { headers: string[] };
}

/**
 * Column names for `read_csv(names = ..)` of a ragged file: the table's headers, with an empty
 * one called `column<i>` (DuckDB's own default, zero-based) and repeats numbered `a_1`, `a_2`
 * (the names must be unique, case-insensitively).
 */
export function raggedColumnNames(headers: string[]): string[] {
  const used = new Set<string>();
  return headers.map((header, index) => {
    const base = header === '' ? `column${index}` : header;
    let name = base;
    for (let n = 1; used.has(name.toLowerCase()); n++) {
      name = `${base}_${n}`;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

/**
 * DuckDB's name for an encoding (`read_csv` knows UTF-8, UTF-16 and Latin-1 without an
 * extension). DuckDB's `utf-16` is little-endian only, so a big-endian file is first copied
 * byte-swapped (`swapUtf16Bytes`). Windows-1252 is not read as DuckDB's `latin-1`: that refuses
 * the whole file ("File is not latin-1 encoded") at the first byte in 0x80-0x9F (`€`, curly
 * quotes, dashes), which Excel's "CSV" is full of, so such a file is copied as UTF-8 instead
 * (`copyBytesFor`).
 */
function duckdbEncoding(encoding: TextEncodingName): string | undefined {
  switch (encoding) {
    case 'utf-8':
      return undefined;
    case 'utf-16le':
    case 'utf-16be':
      return 'utf-16';
    case 'windows-1252':
      return undefined;
  }
}

/**
 * The bytes DuckDB reads for a CSV whose encoding it cannot read in place, or `undefined` when the
 * file is read as it is: UTF-16 BE byte-swapped to LE, Windows-1252 decoded as the table view
 * decodes it (`decodeWindows1252`) and written as UTF-8, so the SQL box shows the same text.
 */
function copyBytesFor(encoding: TextEncodingName | undefined): ((bytes: Uint8Array) => Uint8Array) | undefined {
  switch (encoding) {
    case 'utf-16be':
      return swapUtf16Bytes;
    case 'windows-1252':
      return (bytes) => Buffer.from(decodeWindows1252(bytes), 'utf8');
    default:
      return undefined;
  }
}

/**
 * UTF-16 big-endian bytes as little-endian (byte-order mark included: FE FF becomes FF FE), for
 * DuckDB's little-endian-only `utf-16`. A trailing odd byte is kept as is.
 */
export function swapUtf16Bytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out[i] = bytes[i + 1];
    out[i + 1] = bytes[i];
  }
  if (bytes.length % 2 === 1) {
    out[bytes.length - 1] = bytes[bytes.length - 1];
  }
  return out;
}

/** What `openFileSqlEngine` returns besides a handle: why it could not open, as text for the user. */
export interface FileSqlError {
  error: string;
}

/** Characters DuckDB expands in a path (`*.parquet`, `data_[0-9].csv`, `{a,b}`), so such a path is copied instead. */
const GLOB_CHARACTERS = /[*?[\]{}]/;

/**
 * The `FROM` source of the view: how DuckDB reads the file. `positioned` adds each row's position
 * in the file (Parquet only; see `DuckdbHandle.positionedSources`), moved explicitly to the last
 * column: `read_parquet` itself puts it before any Hive partition columns (`year=2024/` in the
 * path), which would shift every column after it.
 */
function readerSql(format: FileSqlFormat, filePath: string, csv: CsvReadOptions = {}, positioned = false): string {
  const literal = quoteSqlString(filePath);
  if (format === 'parquet') {
    return positioned
      ? `(SELECT * EXCLUDE (file_row_number), file_row_number FROM read_parquet(${literal}, file_row_number = true))`
      : `read_parquet(${literal})`;
  }
  // header = true: PapaParse (the table view) always takes the first row as the header, so the
  // sniffer must not decide otherwise; the delimiter and encoding are the ones the table used.
  // Types are detected (an `id` column is a number to `sum()`). A ragged file (`csv.ragged`) is read
  // with null_padding, as the table view widens to the longest row and pads a short one: without it
  // the sniffer refuses the file (`strict_mode` is not needed), and `names` fixes the width at the
  // widest row, because the sniffer's sample may not reach it. The parallel scanner cannot pad
  // across quoted line breaks, so `parallel = false`; only a ragged file pays for it. A short row's
  // missing values are NULL here, empty in the table.
  const encoding = csv.encoding && duckdbEncoding(csv.encoding);
  return (
    `read_csv(${literal}, header = true` +
    (csv.ragged
      ? `, null_padding = true, parallel = false, names = [${raggedColumnNames(csv.ragged.headers).map(quoteSqlString).join(', ')}]`
      : '') +
    (csv.delimiter ? `, delim = ${quoteSqlString(csv.delimiter)}` : '') +
    (encoding ? `, encoding = ${quoteSqlString(encoding)}` : '') +
    ')'
  );
}

/**
 * Opens the engine. Never throws: a file DuckDB cannot read (corrupt, not Parquet, missing)
 * comes back as `{ error }` with DuckDB's own message, because creating the view binds it.
 */
export async function openFileSqlEngine(source: FileSqlSource): Promise<DuckdbHandle | FileSqlError> {
  let tempDir: string | undefined;
  const removeTemp = (): void => {
    if (tempDir === undefined) {
      return;
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup, as for a database handle
    }
  };
  const fail = (err: unknown): FileSqlError => {
    removeTemp();
    return { error: errorMessage(err) };
  };

  let filePath: string;
  try {
    // Private (0700) and per open: spill files and any copy of the source stay out of reach of other local users.
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-sql-'));
    const transcode = source.format === 'csv' ? copyBytesFor(source.csv?.encoding) : undefined;
    if (transcode) {
      // An encoding DuckDB cannot read as the table did (see `copyBytesFor`): query a converted
      // copy. The table view has already decoded the whole file in memory, so reading it once
      // more here is no new cost.
      const bytes =
        source.fsPath !== undefined ? fs.readFileSync(source.fsPath) : source.readBytes ? await source.readBytes() : undefined;
      if (bytes === undefined) {
        return fail(new Error('The file has no path or contents to query.'));
      }
      filePath = path.join(tempDir, tempCopyName(source.fileName));
      fs.writeFileSync(filePath, transcode(bytes), { mode: 0o600 });
    } else if (source.fsPath !== undefined && !GLOB_CHARACTERS.test(source.fsPath)) {
      filePath = source.fsPath;
    } else if (source.fsPath !== undefined) {
      // A local path with glob characters: copy it on disk (a name DuckDB reads literally), never
      // through memory -- the file may be several GB.
      filePath = path.join(tempDir, tempCopyName(source.fileName));
      fs.copyFileSync(source.fsPath, filePath);
      fs.chmodSync(filePath, 0o600);
    } else if (source.readBytes) {
      // No local path: the bytes come from the FileSystemProvider.
      filePath = path.join(tempDir, tempCopyName(source.fileName));
      fs.writeFileSync(filePath, await source.readBytes(), { mode: 0o600 });
    } else {
      return fail(new Error('The file has no path or contents to query.'));
    }
  } catch (err) {
    return fail(err);
  }

  let instance: DuckDBInstance;
  try {
    instance = await DuckDBInstance.create(':memory:', { ...DUCKDB_INSTANCE_SETTINGS });
  } catch (err) {
    return fail(err);
  }
  try {
    const connection = await instance.connect();
    const positionedSources = new Map<string, string>();
    const handle: DuckdbHandle = {
      connection,
      positionedSources,
      close: () => {
        try {
          connection.closeSync();
        } catch {
          // best-effort, nothing more to do if the connection is already gone
        }
        try {
          instance.closeSync();
        } catch {
          // best-effort, same as above
        }
        removeTemp();
      },
    };
    const viewName = quoteIdentifier(viewNameForFile(source.fileName));
    try {
      // Spill files go to the private folder, not the extension host's working directory; UTC so
      // timestamps print the same on every machine (a CSV timestamp has no zone of its own).
      await connection.run(`SET temp_directory = ${quoteSqlString(tempDir as string)}`);
      await connection.run(`SET TimeZone = 'UTC'`);
      await connection.run(`CREATE VIEW ${viewName} AS SELECT * FROM ${readerSql(source.format, filePath, source.csv)}`);
    } catch (err) {
      handle.close();
      return { error: describeOpenFailure(err, source.format) };
    }
    if (source.format === 'parquet') {
      await addPositionedSource(handle, positionedSources, viewName, readerSql('parquet', filePath, {}, true));
    }
    return handle;
  } catch (err) {
    try {
      instance.closeSync();
    } catch {
      // best-effort, as above
    }
    return fail(err);
  }
}

/**
 * Offers `positioned` (the view's columns plus each row's position in the file) as the view's
 * sort tie-break, if it reads exactly the view's columns, by name and in order, followed by the
 * position: anything else would make the positional `AS s(c0.., __tablas_rn)` rename the wrong
 * column. A file that has a column of that name already fails to bind it, and then sorts number
 * the view's rows instead.
 */
async function addPositionedSource(
  handle: DuckdbHandle,
  sources: Map<string, string>,
  viewName: string,
  positioned: string
): Promise<void> {
  try {
    const view = (await handle.connection.runAndReadAll(`SELECT * FROM ${viewName} LIMIT 0`)).columnNames();
    const withPosition = (await handle.connection.runAndReadAll(`SELECT * FROM ${positioned} LIMIT 0`)).columnNames();
    const matches =
      withPosition.length === view.length + 1 &&
      withPosition[view.length] === 'file_row_number' &&
      view.every((name, i) => withPosition[i] === name);
    if (matches) {
      sources.set(viewName, positioned);
    }
  } catch {
    // "a column with this name is also in the file": no cheap position, which only costs speed.
  }
}

/**
 * What the user sees when the view cannot be created: DuckDB's own message under a prefix naming
 * the engine. For a CSV it also says why a file the table shows fine can fail here: DuckDB's
 * reader is stricter than PapaParse (other encodings, odd delimiters).
 */
function describeOpenFailure(err: unknown, format: FileSqlFormat): string {
  // DuckDB appends the statement it was running (`LINE 1: CREATE VIEW ...`), which is ours, not the user's.
  const raw = errorMessage(err).replace(/\n+LINE \d+:[\s\S]*$/, '');
  const hint =
    format === 'csv'
      ? '\n\nThe table view reads CSV more leniently than DuckDB does (other encodings, unusual delimiters).'
      : '';
  return `Could not read the file with DuckDB ${version()}: ${raw}${hint}`;
}

/** True for the failure shape of `openFileSqlEngine`. */
export function isFileSqlError(opened: DuckdbHandle | FileSqlError): opened is FileSqlError {
  return 'error' in opened;
}
