import type { FilterRequest, SortRequest } from '../../src/filterMessage';

/**
 * The sort-parity table: a sort (optionally with filters) and the `id`s, in
 * order, that every format must return from the shared `filter.*` fixtures
 * (see filterCases.ts for the columns). Columns 0-6 sort the same in every
 * format; column 7 (`ts`) is a real TIMESTAMP where the format has one, while
 * the CSV holds its own text (`2024-01-01T00:00:00.000Z` next to
 * `2024-01-01 10:30:00`), which sorts by that text -- see `CSV_TS_SORT`.
 * `day` and `d` repeat a value and row 5 is blank in most columns: blanks must
 * come last and ties keep their row order, in both directions.
 */
export interface SortCase {
  name: string;
  sort: SortRequest;
  filters?: FilterRequest[];
  ids: number[];
}

const asc = (column: number): SortRequest => ({ column, dir: 'asc' });
const desc = (column: number): SortRequest => ({ column, dir: 'desc' });

export const SORT_CASES: SortCase[] = [
  { name: 'integer column ascending', sort: asc(0), ids: [1, 2, 3, 4, 5, 6, 7] },
  { name: 'integer column descending', sort: desc(0), ids: [7, 6, 5, 4, 3, 2, 1] },
  { name: 'text by code point: upper case, then lower case, then accented', sort: asc(1), ids: [1, 4, 5, 7, 6, 2, 3] },
  { name: 'text descending', sort: desc(1), ids: [3, 2, 6, 7, 5, 4, 1] },
  { name: 'a blank text cell sorts last ascending', sort: asc(2), ids: [6, 7, 3, 2, 1, 4, 5] },
  { name: 'a blank text cell sorts last descending', sort: desc(2), ids: [4, 1, 2, 3, 7, 6, 5] },
  { name: 'numbers by value, not text (9 < 10 < 100)', sort: asc(3), ids: [7, 5, 2, 1, 6, 3, 4] },
  { name: 'numbers descending, blank still last', sort: desc(3), ids: [3, 6, 1, 2, 5, 7, 4] },
  { name: 'decimals ascending', sort: asc(4), ids: [7, 3, 1, 6, 2, 4, 5] },
  { name: 'decimals descending', sort: desc(4), ids: [4, 2, 6, 1, 3, 7, 5] },
  { name: 'ISO date text: a tie keeps row order', sort: asc(5), ids: [6, 2, 1, 3, 4, 7, 5] },
  { name: 'ISO date text descending: the tie still keeps row order', sort: desc(5), ids: [7, 3, 4, 1, 2, 6, 5] },
  { name: 'DATE column ascending', sort: asc(6), ids: [6, 2, 1, 4, 3, 7, 5] },
  { name: 'DATE column descending', sort: desc(6), ids: [7, 3, 1, 4, 2, 6, 5] },
  { name: 'sorts only the rows a filter keeps', sort: desc(4), filters: [{ column: 2, text: 'rome' }], ids: [4, 1] },
  { name: 'filter on one column, sort on another', sort: desc(1), filters: [{ column: 3, text: '>=10' }], ids: [3, 6, 1] },
  { name: 'sorts by the filtered column, blank last', sort: asc(2), filters: [{ column: 2, text: '!rome' }], ids: [6, 7, 3, 2, 5] },
  { name: 'a sort with nothing matching', sort: asc(1), filters: [{ column: 1, text: 'zzz' }], ids: [] },
];

/** `ts` (column 7) in the formats that hold a real TIMESTAMP (or show one as ISO text with a space). */
export const TYPED_TS_SORT: SortCase[] = [
  { name: 'TIMESTAMP column ascending', sort: asc(7), ids: [6, 2, 4, 1, 3, 7, 5] },
  { name: 'TIMESTAMP column descending', sort: desc(7), ids: [7, 3, 1, 4, 2, 6, 5] },
];

/**
 * The CSV's `ts` text mixes `T` and a space as the separator, so it sorts by that text:
 * `2024-01-01 10:30:00` before `2024-01-01T00:00:00.000Z`. A known difference (as for filters,
 * BACKLOG F-13): each engine orders what it shows.
 */
export const CSV_TS_SORT: SortCase[] = [
  { name: 'CSV timestamp text ascending', sort: asc(7), ids: [6, 2, 1, 4, 3, 7, 5] },
  { name: 'CSV timestamp text descending', sort: desc(7), ids: [7, 3, 4, 1, 2, 6, 5] },
];
