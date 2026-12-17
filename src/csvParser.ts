import Papa from 'papaparse';
import {
  computeStringTableStats,
  exceedsStatsCellCap,
  inferColumnKinds,
  reportStatsFailure,
  skippedStats,
  STATS_TOO_LARGE_REASON,
} from './columnStats';
import {
  exceedsFilterCellCap,
  FILTER_FAILED_REASON,
  FILTER_TOO_LARGE_REASON,
  reportFilterFailure,
  type ColumnFilterSpec,
  type FilterableRows,
  type FilterOutcome,
} from './filter';
import type { SortRequest } from './filterMessage';
import { filterAndSortTable } from './sort';
import {
  clampMaxRows,
  type ParsedTable,
  type ParseError,
  type TableParseOutcome,
  type TableStats,
} from './tableData';

export type ParsedCsv = ParsedTable;
export type { ParseError };
export type CsvParseOutcome = TableParseOutcome;

/** How to read a CSV file: its delimiter, when known (a `.tsv`, or one guessed once by the caller). */
export interface CsvOptions {
  delimiter?: string;
}

/** The delimiters `guessCsvDelimiter` considers, in tie-break order. */
const DELIMITER_CANDIDATES = [',', '\t', ';', '|'];
/** How much of the file the delimiter guess reads, and how many of its lines. */
const GUESS_SAMPLE_CHARS = 64 * 1024;
const GUESS_SAMPLE_LINES = 50;

/** A field that is a number written with a decimal comma (`1,5`, `-2,25`): evidence against `,`. */
const DECIMAL_COMMA_FIELD = /^\s*[-+]?\d+,\d+\s*$/;

/**
 * The file's delimiter, from its first lines: for each candidate, the header's field count (it
 * must be at least 2) and how many of the sampled lines have exactly that many fields (quotes
 * respected, through PapaParse). The most consistent candidate wins. A tie goes to the candidate
 * with more decimal-comma numbers among its fields (`name;price, EUR` / `Café;1,5` splits evenly
 * on both `,` and `;`, but only `;` leaves numbers like `1,5` whole), then to the earlier one in
 * `DELIMITER_CANDIDATES`. PapaParse's own guess prefers a comma whenever it splits every line
 * the same way, so `name;price` / `Café;1,5` (decimal commas) came out as one ragged column. A
 * file no candidate splits is one column (`,`).
 */
export function guessCsvDelimiter(rawContent: string): string {
  const truncated = rawContent.length > GUESS_SAMPLE_CHARS;
  const sample = truncated ? rawContent.slice(0, GUESS_SAMPLE_CHARS) : rawContent;
  let best = { delimiter: ',', matching: 0, decimalCommas: 0 };
  for (const delimiter of DELIMITER_CANDIDATES) {
    const rows = Papa.parse<string[]>(sample, {
      delimiter,
      preview: GUESS_SAMPLE_LINES,
      skipEmptyLines: true,
    }).data;
    if (truncated && rows.length > 1) {
      // The last row may be cut off where the sample ends; it is not evidence either way.
      rows.pop();
    }
    const width = rows[0]?.length ?? 0;
    if (width < 2) {
      continue;
    }
    const matching = rows.filter((row) => row.length === width).length;
    const decimalCommas = rows.reduce(
      (count, row) => count + row.filter((field) => DECIMAL_COMMA_FIELD.test(field)).length,
      0
    );
    if (matching > best.matching || (matching === best.matching && decimalCommas > best.decimalCommas)) {
      best = { delimiter, matching, decimalCommas };
    }
  }
  return best.delimiter;
}

/** The delimiter a file's extension fixes (`.tsv`, `.tab`), if any. */
export function delimiterForFileName(fileName: string): string | undefined {
  return /\.(tsv|tab)$/i.test(fileName) ? '\t' : undefined;
}

/** A one-line description of a delimiter for the table's source note. */
export function describeDelimiter(delimiter: string): string {
  switch (delimiter) {
    case ',':
      return 'Comma-separated';
    case '\t':
      return 'Tab-separated';
    case ';':
      return 'Semicolon-separated';
    case '|':
      return 'Pipe-separated';
    default:
      return `Separated by ${JSON.stringify(delimiter)}`;
  }
}

interface CsvRows {
  headers: string[];
  allRows: string[][];
  errors: ParseError[];
  hasFatalError: boolean;
  /** Data rows whose field count differs from the header's (the table is padded to the widest). */
  raggedRows: number;
}

/** At most this many per-row "field count" warnings are listed; the rest are counted. */
const MAX_FIELD_WARNINGS = 10;

/**
 * The one place PapaParse is configured, shared by `parseCsv` (rows to show), `csvStats`
 * (whole-table statistics) and `csvRowsForFilter` so they can never disagree about what a row or
 * a header is. Callers must pass non-blank content.
 *
 * Exact on purpose (a viewer must not change the data): the header row is taken as written (not
 * trimmed, duplicates not renamed, a `__proto__` column is just a name, since rows are arrays);
 * a row with more fields than the header widens the table (the extra columns get an empty name)
 * instead of losing its values, and a shorter row is padded with empty cells. A blank line is no
 * row in a table of several columns, but in a one-column file it is an empty value; only the
 * line break that ends the file never makes a row, and blank lines before the header are skipped
 * (the header is the first line with something on it).
 */
function parseCsvRows(rawContent: string, options: CsvOptions = {}): CsvRows {
  const delimiter = options.delimiter ?? guessCsvDelimiter(rawContent);
  const result = Papa.parse<string[]>(rawContent, {
    header: false,
    skipEmptyLines: false,
    dynamicTyping: false,
    delimiter,
  });

  const errors: ParseError[] = (result.errors ?? []).map((e) => ({
    type: e.type,
    code: e.code,
    message: e.message,
    row: e.row,
  }));

  const lines = result.data ?? [];
  // Blank lines before the header are not the header (callers pass non-blank content, so one remains).
  const firstLine = lines.findIndex((row) => !isBlankLine(row));
  if (firstLine > 0) {
    lines.splice(0, firstLine);
  }
  // The newline that ends the file is not an empty last row.
  if (lines.length > 1 && isBlankLine(lines[lines.length - 1])) {
    lines.pop();
  }
  const header = lines[0] ?? [];
  const dataLines = lines.slice(1);
  const records = header.length > 1 ? dataLines.filter((row) => !isBlankLine(row)) : dataLines;

  let width = header.length;
  let raggedRows = 0;
  records.forEach((row, i) => {
    if (row.length !== header.length) {
      raggedRows++;
      if (raggedRows <= MAX_FIELD_WARNINGS) {
        errors.push({
          type: 'FieldMismatch',
          code: row.length > header.length ? 'TooManyFields' : 'TooFewFields',
          message: `Row ${i + 1} has ${row.length} field${row.length !== 1 ? 's' : ''}; the header has ${header.length}.`,
          row: i,
        });
      }
    }
    width = Math.max(width, row.length);
  });
  const pad = (row: string[]): string[] =>
    row.length === width ? row : [...row, ...new Array<string>(width - row.length).fill('')];

  const hasFatalError = errors.some((e) => e.type === 'Abort');
  return { headers: pad(header), allRows: records.map(pad), errors, hasFatalError, raggedRows };
}

/** A line PapaParse read as one empty field (an empty line). */
function isBlankLine(row: string[]): boolean {
  return row.length === 1 && row[0] === '';
}

/**
 * Parses a CSV file's text into the table to show. `options.delimiter` fixes the delimiter
 * (callers that also compute statistics or filters pass the one they guessed, so all agree);
 * without it the delimiter is guessed (`guessCsvDelimiter`).
 */
export function parseCsv(rawContent: string, maxRowsInput?: number, options: CsvOptions = {}): CsvParseOutcome {
  const maxRows = clampMaxRows(maxRowsInput);
  if (rawContent.trim() === '') {
    return {
      success: true,
      data: { headers: [], rows: [], rowCount: 0, columnCount: 0 },
      errors: [],
    };
  }

  const delimiter = options.delimiter ?? guessCsvDelimiter(rawContent);
  const { headers, allRows, errors, hasFatalError, raggedRows } = parseCsvRows(rawContent, { delimiter });
  const totalRows = allRows.length;
  // Papaparse has already parsed the whole string by this point, so this
  // slice doesn't save decode time -- it shrinks the postMessage payload
  // and the webview's DOM node count, same as the parquet row cap.
  const rows: string[][] = maxRows != null ? allRows.slice(0, maxRows) : allRows;

  if (hasFatalError) {
    return { success: false, errors };
  }

  const notes = [headers.length === 1 ? 'One column' : describeDelimiter(delimiter)];
  if (raggedRows > 0) {
    notes.push(
      `${raggedRows.toLocaleString()} row${raggedRows !== 1 ? 's have' : ' has'} a different number of fields than the header`
    );
  }
  return {
    success: true,
    data: {
      headers,
      rows,
      rowCount: rows.length,
      columnCount: headers.length,
      totalRowCount: totalRows,
      sourceNote: notes.join(' · '),
      columnKinds: inferColumnKinds(headers.length, rows),
      ...(raggedRows > 0 && { raggedRows }),
    },
    errors,
  };
}

/**
 * Whole-file column statistics (every row, regardless of `tablas.maxRows`).
 * Computed on request -- the editor re-reads and re-parses the file when the
 * webview asks after rendering the table -- so it takes the raw text rather than
 * relying on anything `parseCsv` kept. `undefined` means "no stats" (blank
 * file, unparseable file, no columns, or an unexpected failure, which is
 * reported through `statsHooks`); it never throws, because a stats problem
 * must not break showing the table.
 */
export function csvStats(rawContent: string, options: CsvOptions = {}): TableStats | undefined {
  if (rawContent.trim() === '') {
    return undefined;
  }
  try {
    const { headers, allRows, hasFatalError } = parseCsvRows(rawContent, options);
    if (hasFatalError || headers.length === 0) {
      return undefined;
    }
    if (exceedsStatsCellCap(allRows.length, headers.length)) {
      return skippedStats(STATS_TOO_LARGE_REASON);
    }
    return computeStringTableStats(headers.length, allRows);
  } catch (err) {
    reportStatsFailure(err);
    return undefined;
  }
}

/**
 * Every row of the file as strings (regardless of `tablas.maxRows`), for
 * filtering. Shares `parseCsvRows` with `parseCsv`, so a filter and the table
 * can never disagree about what a row is. Never throws: a blank file yields no
 * columns, and an unparseable or oversized one yields a `failedReason`.
 */
export function csvRowsForFilter(
  rawContent: string,
  options: CsvOptions = {}
): FilterableRows | { failedReason: string } {
  if (rawContent.trim() === '') {
    return { columnCount: 0, rows: [] };
  }
  try {
    const { headers, allRows, hasFatalError } = parseCsvRows(rawContent, options);
    if (hasFatalError) {
      return { failedReason: FILTER_FAILED_REASON };
    }
    if (exceedsFilterCellCap(allRows.length, headers.length)) {
      return { failedReason: FILTER_TOO_LARGE_REASON };
    }
    return { columnCount: headers.length, rows: allRows };
  } catch (err) {
    reportFilterFailure(err);
    return { failedReason: FILTER_FAILED_REASON };
  }
}

/**
 * Filters (and with `sort`, sorts) the whole file: up to `maxRows` matching rows
 * plus the exact match count. Re-parses `rawContent` on every call -- the editor
 * caches the result of `csvRowsForFilter` instead when the table is small enough.
 */
export function csvFilter(
  rawContent: string,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  options: CsvOptions = {},
  sort?: SortRequest
): FilterOutcome {
  const table = csvRowsForFilter(rawContent, options);
  return 'failedReason' in table ? table : filterAndSortTable(table, specs, sort, maxRows);
}
