import { ValueType, Workbook, type Cell, type CellValue, type Worksheet } from 'exceljs';
import {
  clipNativeType,
  ColumnKindCounter,
  ColumnStatsAccumulator,
  type CellSink,
  DistinctBudget,
  exceedsStatsCellCap,
  reportStatsFailure,
  skippedStats,
  StatsCache,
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
  emptyMultiTableData,
  emptyParsedTable,
  errorMessage,
  pickTable,
  type Cell as TableCell,
  type MultiTableData,
  type MultiTableParseOutcome,
  type ParsedTable,
  type ParseError,
  type TableRef,
  type TableStats,
} from './tableData';

// First 2 bytes of every ZIP archive -- .xlsx files are a ZIP (OOXML)
// package. Not xlsx-specific (any zip passes), but enough to turn "not a
// zip at all" into a clear error instead of an opaque exceljs XML-parsing
// exception, mirroring the SQLite header check in sqliteParser.ts.
function hasZipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b; // 'PK'
}


/**
 * Formats a Date cell as ISO text. exceljs builds these `Date`s so that the
 * **UTC** fields hold Excel's wall-clock value (`utils.excelToDate`), so
 * reading the UTC fields gives the same text in every locale and timezone --
 * unlike `cell.text`, which is `Date.toString()`.
 *
 * The cell's number format decides which parts show, like a column type does
 * in SQLite/DuckDB: date tokens only -> `YYYY-MM-DD`; time tokens only ->
 * `HH:MM:SS`; both -> `YYYY-MM-DD HH:MM:SS` (a space, like CSV/SQLite/DuckDB).
 * With no usable format the value decides: a midnight value is a date, any
 * other value a datetime. `.sss` is added only when the milliseconds are not
 * 0. Elapsed-time formats (`[h]:mm:ss`) wrap at 24 h -- a known limitation.
 * Never throws; an invalid Date yields `Invalid Date`.
 */
export function formatXlsxDate(date: Date, numFmt?: string): string {
  if (Number.isNaN(date.getTime())) {
    return String(date);
  }
  const [day, time] = date.toISOString().split('T');
  const clock = date.getUTCMilliseconds() === 0 ? time.slice(0, 8) : time.slice(0, 12);
  // Strip quoted literals and \x escapes, then [..] sections, as exceljs's own
  // isDateFmt does, so `yyyy-mm-dd "h"` or `[$-409]` don't count as tokens.
  // Elapsed-time sections (`[h]`, `[mm]`, `[s]`) are the exception: they are
  // time tokens, and stripping them would leave `[h]:mm` as a bare `:mm`,
  // which reads as months.
  const unquoted = (numFmt ?? '').replace(/"[^"]*"|\\./g, '');
  const hasElapsed = /\[(?:h+|m+|s+)\]/i.test(unquoted);
  const tokens = unquoted.replace(/\[[^\]]*\]/g, '');
  const hasTime = hasElapsed || /[hs]/i.test(tokens);
  // `m` alone is months; next to `h` or `s` it means minutes.
  const hasDate = /[ydb]/i.test(tokens) || (!hasTime && /m/i.test(tokens));
  if (hasDate && hasTime) {
    return `${day} ${clock}`;
  }
  if (hasTime) {
    return clock;
  }
  if (hasDate) {
    return day;
  }
  const atMidnight = date.getTime() % 86_400_000 === 0;
  return atMidnight ? day : `${day} ${clock}`;
}

/**
 * One exceljs cell as the webview shows it: its *stored* value (the number format is
 * not applied, so a `0%` cell shows `0.5`, as pandas or DuckDB would read it), or
 * `null` when the cell has no value. Date values (including formula results and merged
 * cells) go through `formatXlsxDate`; numbers and booleans are printed from the
 * unwrapped value; everything else (strings, rich text, hyperlinks) delegates to
 * exceljs's own `cell.text`.
 *
 * Reads `cell.master.text` (the cell itself when unmerged): exceljs's
 * `MergeValue.toString()` would print a formula master as `[object Object]`
 * in every other cell of the merged range. Formula error results are read
 * from the unwrapped value for the same reason (`FormulaValue.toString()`
 * prints them as `[object Object]` too).
 */
export function stringifyXlsxCell(cell: Cell): TableCell {
  const value = unwrapCellValue(cell);
  if (value === null || value === undefined) {
    // No value at all (an absent cell, or a formula with no cached result): NULL, unlike a
    // cell that stores the empty string.
    return null;
  }
  if (value instanceof Date) {
    return formatXlsxDate(value, cell.master.numFmt);
  }
  // Numbers and booleans from the unwrapped value: `cell.text` prints a formula whose cached
  // result is 0 or FALSE as ''.
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'object' && 'error' in value) {
    return value.error;
  }
  return cell.master.text ?? '';
}

/**
 * A cell's underlying value with formulas replaced by their cached result.
 * Two exceljs quirks drive the shape of this:
 * - `cell.value` and `effectiveType` both drop falsy formula results (0, false)
 *   and report Boolean/Error results as Null, so formulas read `cell.result`
 *   (the raw cached result) instead.
 * - A merged non-master cell has type Merge; `cell.master` is the cell that
 *   owns the value (and is the cell itself when unmerged).
 */
function unwrapCellValue(cell: Cell): CellValue {
  const source = cell.master;
  if (source.type === ValueType.Formula) {
    return (source.result as CellValue | undefined) ?? null;
  }
  return source.value;
}

function addXlsxCellToStats(acc: CellSink, cell: Cell | undefined): void {
  const value = cell ? unwrapCellValue(cell) : null;
  if (cell === undefined || value === null || value === undefined) {
    acc.addNull();
  } else if (typeof value === 'number') {
    acc.addNumber(value, Number.isInteger(value));
  } else if (typeof value === 'boolean') {
    acc.addBoolean(value);
  } else if (value instanceof Date) {
    // Format lazily so only new min/max candidates pay for formatting. Same
    // text the table shows, so the card's min/max match the cells.
    acc.addDate(value.getTime(), () => formatXlsxDate(value, cell.master.numFmt));
  } else if (typeof value === 'string') {
    if (value.trim() === '') {
      acc.addNull();
    } else {
      acc.addText(value);
    }
  } else if ('error' in value) {
    acc.addText(value.error);
  } else if ('richText' in value) {
    const text = value.richText.map((part) => part.text).join('');
    if (text.trim() === '') {
      acc.addNull();
    } else {
      acc.addText(text);
    }
  } else if ('hyperlink' in value) {
    acc.addText(String(value.text));
  } else {
    acc.addText(cell.master.text);
  }
}

// Worksheets are immutable for the document's lifetime (read-only viewer), so
// asking again for an already-computed sheet's stats reuses the answer.
const statsCache = new StatsCache<Worksheet>();

/**
 * Whole-sheet column statistics (data rows 2..rowCount, regardless of
 * `tablas.maxRows`), computed on demand from native cell values before
 * stringification. `undefined` = no stats (empty sheet, or an unexpected
 * failure, reported through `statsHooks`); it never throws, so a stats bug
 * can't break showing the table.
 */
export function xlsxSheetStats(worksheet: Worksheet): TableStats | undefined {
  const columnCount = worksheet.columnCount;
  if (worksheet.rowCount === 0 || columnCount === 0) {
    return undefined;
  }
  // rowCount is the last row that has values, header included.
  const dataRowCount = worksheet.rowCount - 1;
  if (exceedsStatsCellCap(dataRowCount, columnCount)) {
    return skippedStats(STATS_TOO_LARGE_REASON);
  }
  const cached = statsCache.lookup(worksheet, '');
  if (cached.hit) {
    return cached.stats;
  }
  try {
    const budget = new DistinctBudget();
    const accs: ColumnStatsAccumulator[] = [];
    for (let col = 1; col <= columnCount; col++) {
      accs.push(new ColumnStatsAccumulator({ budget }));
    }
    const lastRow = dataRowCount + 1;
    // How often each number format is used per column, over cells with a value.
    const formats = accs.map(() => new Map<string, number>());
    // findRow/findCell (not getRow/getCell) so sparse sheets don't allocate
    // an empty Row/Cell for every gap.
    for (let r = 2; r <= lastRow; r++) {
      const row = worksheet.findRow(r);
      for (let col = 1; col <= columnCount; col++) {
        const cell = row?.findCell(col);
        addXlsxCellToStats(accs[col - 1], cell);
        const format = cell?.master.numFmt;
        if (format && unwrapCellValue(cell) !== null) {
          formats[col - 1].set(format, (formats[col - 1].get(format) ?? 0) + 1);
        }
      }
    }
    for (let col = 1; col <= columnCount; col++) {
      const acc = accs[col - 1];
      if (!acc.histogramPlan()) {
        continue;
      }
      for (let r = 2; r <= lastRow; r++) {
        const cell = worksheet.findRow(r)?.findCell(col);
        const value = cell ? unwrapCellValue(cell) : null;
        if (typeof value === 'number') {
          acc.addHistogramValue(value);
        }
      }
    }
    const stats: TableStats = {
      columns: accs.map((acc, i) => {
        const column = acc.finalize();
        // The cells show their stored value (a `0%` cell shows 0.5), so the column's number
        // format is said beside its type, where another format names its native type.
        const format = dominantFormat(formats[i]);
        return format ? { ...column, nativeType: clipNativeType(`format ${format}`) } : column;
      }),
    };
    statsCache.store(worksheet, '', stats);
    return stats;
  } catch (err) {
    reportStatsFailure(err);
    statsCache.store(worksheet, '', undefined);
    return undefined;
  }
}

/** The number format most of a column's values use, unless that is Excel's default (`General`). */
function dominantFormat(counts: Map<string, number>): string | undefined {
  let best: string | undefined;
  let bestCount = 0;
  for (const [format, count] of counts) {
    if (count > bestCount) {
      best = format;
      bestCount = count;
    }
  }
  return best && best !== 'General' ? best : undefined;
}

/**
 * Lists every sheet in a workbook, in workbook order. Includes
 * hidden/very-hidden sheets too -- this is a raw data viewer, not Excel's
 * UI, so there's no reason to hide data the file actually has. Sheets have
 * no table/view distinction, so every entry is typed 'table'.
 */
export function listXlsxSheets(workbook: Workbook): TableRef[] {
  return workbook.worksheets.map((ws) => ({ name: ws.name, type: 'table' as const }));
}

/**
 * One row of a sheet as display text. findRow/findCell (not getRow/getCell), because those
 * create an empty Row/Cell for every gap and keep it on the retained `Workbook`; a missing
 * cell is `null`, like a cell with no value.
 */
function readXlsxRow(worksheet: Worksheet, rowNumber: number, columnCount: number): TableCell[] {
  const row = worksheet.findRow(rowNumber);
  const cells: TableCell[] = [];
  for (let col = 1; col <= columnCount; col++) {
    const cell = row?.findCell(col);
    cells.push(cell ? stringifyXlsxCell(cell) : null);
  }
  return cells;
}

/** Reads one sheet's contents, honoring `maxRowsInput` the same way CSV/Parquet/SQLite do. */
export function readXlsxSheet(worksheet: Worksheet, maxRowsInput?: number): ParsedTable {
  const maxRows = clampMaxRows(maxRowsInput);
  const columnCount = worksheet.columnCount;
  if (worksheet.rowCount === 0 || columnCount === 0) {
    return emptyParsedTable();
  }

  const headers = readXlsxRow(worksheet, 1, columnCount).map((header) => header ?? '');

  // worksheet.rowCount is the row number of the last row with values,
  // including the header -- subtract 1 for the data-row total.
  const totalRowCount = worksheet.rowCount - 1;
  const lastRow =
    maxRows != null ? Math.min(worksheet.rowCount, 1 + maxRows) : worksheet.rowCount;

  const rows: TableCell[][] = [];
  for (let r = 2; r <= lastRow; r++) {
    rows.push(readXlsxRow(worksheet, r, columnCount));
  }

  return { headers, rows, rowCount: rows.length, columnCount, totalRowCount };
}

/**
 * Every data row of one sheet as strings (regardless of `tablas.maxRows`), for
 * filtering. Same stringification as `readXlsxSheet`, so a filter sees exactly
 * the text the table shows. Never throws; an empty sheet yields no columns and
 * an oversized one a `failedReason` (checked before any cell is read).
 */
export function xlsxRowsForFilter(worksheet: Worksheet): FilterableRows | { failedReason: string } {
  try {
    if (worksheet.rowCount === 0 || worksheet.columnCount === 0) {
      return { columnCount: 0, rows: [] };
    }
    if (exceedsFilterCellCap(worksheet.rowCount - 1, worksheet.columnCount)) {
      return { failedReason: FILTER_TOO_LARGE_REASON };
    }
    const { rows, columnCount } = readXlsxSheet(worksheet);
    return { columnCount, rows };
  } catch (err) {
    reportFilterFailure(err);
    return { failedReason: FILTER_FAILED_REASON };
  }
}

/** Filters (and with `sort`, sorts) a whole sheet: up to `maxRows` matching rows plus the exact match count. */
export function xlsxSheetFilter(
  worksheet: Worksheet,
  specs: readonly ColumnFilterSpec[],
  maxRows: number,
  sort?: SortRequest
): FilterOutcome {
  const table = xlsxRowsForFilter(worksheet);
  return 'failedReason' in table ? table : filterAndSortTable(table, specs, sort, maxRows);
}

/**
 * Selects a sheet (falling back to the first one, in workbook order, if
 * `desiredSheet` is unset or doesn't exist) and reads it, wrapping the
 * result in the `MultiTableData` shape shared by every multi-table source --
 * mirrors sqliteParser.ts's readSelectedTable.
 */
export function readSelectedSheet(
  workbook: Workbook,
  tables: TableRef[],
  desiredSheet: string | undefined,
  maxRowsInput?: number
): MultiTableData {
  if (tables.length === 0) {
    return emptyMultiTableData();
  }
  const target = pickTable(tables, desiredSheet);
  const worksheet = workbook.getWorksheet(target);
  const data = worksheet ? withXlsxColumnKinds(worksheet, readXlsxSheet(worksheet, maxRowsInput)) : emptyParsedTable();
  return { tables, selectedTable: target, data };
}

/**
 * `table` (the rows `readXlsxSheet` just read) with the kind of each column, from the cells'
 * stored values like the statistics (a number is numeric, `007` typed as text stays text). Counts
 * the rows sent only; `findRow`/`findCell` so a sparse sheet gets no empty cells.
 */
function withXlsxColumnKinds(worksheet: Worksheet, table: ParsedTable): ParsedTable {
  if (table.columnCount === 0) {
    return table;
  }
  const counters = Array.from({ length: table.columnCount }, () => new ColumnKindCounter());
  for (let r = 2; r < 2 + table.rowCount; r++) {
    const row = worksheet.findRow(r);
    for (let c = 1; c <= table.columnCount; c++) {
      addXlsxCellToStats(counters[c - 1], row?.findCell(c));
    }
  }
  return { ...table, columnKinds: counters.map((counter) => counter.kind()) };
}

/** Opens an XLSX workbook from raw file bytes, sniffing the ZIP header first. */
export async function openXlsxWorkbook(
  bytes: Uint8Array
): Promise<{ workbook: Workbook } | { error: ParseError }> {
  if (!hasZipMagic(bytes)) {
    return {
      error: {
        type: 'XlsxError',
        code: 'NotAnXlsxFile',
        message: 'File does not look like an XLSX workbook (missing ZIP header).',
      },
    };
  }
  try {
    const workbook = new Workbook();
    // exceljs's own .d.ts declares an ambient, non-generic
    // `Buffer extends ArrayBuffer` interface that merges with (and
    // conflicts with) @types/node's generic `Buffer<ArrayBufferLike>`, so a
    // real Node Buffer -- exactly what `load` expects at runtime -- no
    // longer type-checks against its own declared parameter type. `as any`
    // sidesteps the two ambient declarations fighting each other rather
    // than a real type mismatch.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await workbook.xlsx.load(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as any);
    return { workbook };
  } catch (err) {
    const message = errorMessage(err);
    return { error: { type: 'XlsxError', code: 'OpenFailed', message } };
  }
}

/**
 * One-shot convenience wrapper used by tests and any caller that doesn't
 * need to keep the workbook around across multiple sheet selections. The
 * editor provider keeps its own long-lived parsed `Workbook` instead (see
 * xlsxEditorProvider.ts) so switching sheets re-reads the already-parsed
 * workbook rather than re-parsing the file on every selection.
 */
export async function parseXlsx(
  bytes: Uint8Array,
  maxRowsInput?: number,
  selectedSheet?: string
): Promise<MultiTableParseOutcome> {
  if (bytes.byteLength === 0) {
    return {
      success: true,
      data: emptyMultiTableData(),
      errors: [],
    };
  }

  const opened = await openXlsxWorkbook(bytes);
  if ('error' in opened) {
    return { success: false, errors: [opened.error] };
  }

  try {
    const tables = listXlsxSheets(opened.workbook);
    const data = readSelectedSheet(opened.workbook, tables, selectedSheet, maxRowsInput);
    return { success: true, data, errors: [] };
  } catch (err) {
    const message = errorMessage(err);
    return { success: false, errors: [{ type: 'XlsxError', code: 'ReadFailed', message }] };
  }
}
