import {
  filterStringRows,
  hasUnknownColumn,
  parseNumber,
  FILTER_UNKNOWN_COLUMN_REASON,
  type ColumnFilterSpec,
  type FilterableRows,
  type FilterOutcome,
} from './filter';
import type { SortDirection, SortRequest } from './filterMessage';
import type { Cell } from './tableData';

/**
 * Column sort, shared by every format. Kept free of any `vscode` import so it
 * can be unit-tested from `test/unit/`. A sort rides on the `filter` request
 * (see filterMessage.ts): the host filters, then orders the matches over the
 * whole table, then takes the first `tablas.maxRows`.
 *
 * What "sorted" means, in every format:
 * - Blank cells (NULL, or exactly the empty string) come last in both
 *   directions. Whitespace-only text is not blank.
 * - Ties keep the table's own row order, in both directions.
 * - Text is ordered by Unicode code point, which is what SQLite's BINARY and
 *   DuckDB's default collation do (byte order of UTF-8): `B` < `Z` < `a` < `é`.
 *
 * How each engine orders the cells that are not blank:
 * - CSV/XLSX (display text, here): a cell whose trimmed text is a number
 *   (`NUMBER_PATTERN`, finite) sorts as that number, before every other text;
 *   other text by code point. Descending reverses that whole order (text
 *   first, then numbers), the way SQLite's native descending order does.
 * - SQLite: its native order (integers and reals by value, then text, then
 *   BLOBs), through `ORDER BY` (sqliteParser.ts).
 * - DuckDB, Parquet and query results: the column's typed order, through
 *   `ORDER BY` (duckdbParser.ts).
 * Neither SQL engine's sort is stable, so both break ties with each row's
 * position in the table's own order: SQLite a table's rowid (a view's rows are
 * numbered), DuckDB a Parquet file's row position, a table's rowid, else (a
 * view) `row_number() OVER ()` under the name `SORT_ROW_NUMBER`.
 *
 * What it costs (measured, `tablas.maxRows` 1,000): CSV/XLSX sort 1M rows in
 * ~0.1 s (numbers) to ~0.9 s (text) once, and keep the order with the cached
 * rows; SQLite sorts a 1M-row table in ~0.15 s, ~1.8 s when the table is
 * already in the opposite order, plus ~0.6 s for a view, and blocks the
 * extension host meanwhile (hence `filterLimits.sqliteMaxSortRows`); DuckDB
 * sorts 10M Parquet rows in ~0.7-0.9 s, off the extension host's thread and
 * under the filter's time limit.
 *
 * Known differences (not in the parity cases): a text column of numbers in
 * SQLite/DuckDB sorts as text (`'10'` before `'9'`) where a CSV sorts the same
 * values as numbers; CSV integers beyond 2^53 compare as doubles (equal ones
 * then keep their row order); NaN and infinities follow each engine's own
 * rules; a DuckDB ENUM sorts in its declared order.
 */

/** The name of the row-position column the SQL engines add to break ties; never a user name (columns are renamed `c0..cN`). */
export const SORT_ROW_NUMBER = '__tablas_rn';

/** True for a cell that sorts last in either direction: NULL (or missing) or the empty string. */
export function isBlankSortCell(cell: Cell | undefined): boolean {
  return cell === null || cell === undefined || cell === '';
}

/**
 * Compares two strings by Unicode code point (UTF-8 byte order), not by UTF-16
 * code unit as `<` does: the two differ only when the first difference is a
 * surrogate (a character above U+FFFF) against a unit in U+E000..U+FFFF, which
 * code units put first and code points last.
 */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x !== y) {
      if (x >= 0xd800 && y >= 0xd800) {
        // Move the surrogates (D800-DFFF) above E000-FFFF.
        x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
        y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
      }
      return x < y ? -1 : 1;
    }
  }
  return a.length < b.length ? -1 : 1;
}

/** Any code unit for which `<` and code point order can disagree (see `compareCodePoints`). */
const HIGH_UNIT_RE = /[\uD800-\uFFFF]/;

/**
 * The order to show `rows` in when sorted by `column`: a permutation of row
 * indices (see the header comment for what the order is). Stable: rows that
 * compare equal keep their order, in both directions.
 */
export function sortedOrder(rows: readonly Cell[][], column: number, dir: SortDirection): Uint32Array {
  const sign = dir === 'desc' ? -1 : 1;
  const numbers: number[] = [];
  const texts: number[] = [];
  const blanks: number[] = [];
  const values = new Float64Array(rows.length);
  const strings: string[] = new Array(rows.length);
  // Strings that need the slow code-point compare; for the rest `<` gives the same order.
  const high = new Uint8Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const cell = rows[i][column];
    if (isBlankSortCell(cell)) {
      blanks.push(i);
      continue;
    }
    const n = parseNumber(cell as string);
    if (n !== undefined) {
      values[i] = n;
      numbers.push(i);
    } else {
      strings[i] = cell as string;
      high[i] = HIGH_UNIT_RE.test(cell as string) ? 1 : 0;
      texts.push(i);
    }
  }
  // Explicit index tie-breaks keep the sort stable whatever the direction.
  numbers.sort((x, y) => {
    const d = values[x] - values[y];
    return d !== 0 ? sign * d : x - y;
  });
  texts.sort((x, y) => {
    const a = strings[x];
    const b = strings[y];
    const d = high[x] || high[y] ? compareCodePoints(a, b) : a < b ? -1 : a > b ? 1 : 0;
    return d !== 0 ? sign * d : x - y;
  });
  const order = new Uint32Array(rows.length);
  let k = 0;
  for (const part of dir === 'desc' ? [texts, numbers, blanks] : [numbers, texts, blanks]) {
    for (const i of part) {
      order[k++] = i;
    }
  }
  return order;
}

// One sorted order per table object, the newest: a table kept on a document
// while a filter or sort is active (see `fitsFilterCache`) then re-sorts only
// when the sort changes, not on every keystroke in a filter box.
const orderCache = new WeakMap<FilterableRows, { column: number; dir: SortDirection; order: Uint32Array }>();

function cachedSortedOrder(table: FilterableRows, sort: SortRequest): Uint32Array {
  const cached = orderCache.get(table);
  if (cached && cached.column === sort.column && cached.dir === sort.dir) {
    return cached.order;
  }
  const order = sortedOrder(table.rows, sort.column, sort.dir);
  orderCache.set(table, { column: sort.column, dir: sort.dir, order });
  return order;
}

/**
 * Filters and sorts a string table (CSV/XLSX): the first `maxRows` rows that
 * match every spec, in `sort` order (or the table's own order without one),
 * plus the exact match count. Refuses a filter or sort on a column the table
 * doesn't have.
 */
export function filterAndSortTable(
  table: FilterableRows,
  specs: readonly ColumnFilterSpec[],
  sort: SortRequest | undefined,
  maxRows: number
): FilterOutcome {
  if (hasUnknownColumn(specs, table.columnCount, sort)) {
    return { failedReason: FILTER_UNKNOWN_COLUMN_REASON };
  }
  return filterStringRows(table.rows, specs, maxRows, sort ? cachedSortedOrder(table, sort) : undefined);
}
