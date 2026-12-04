import * as assert from 'assert';
import { FILTER_UNKNOWN_COLUMN_REASON, resolveFilters, type FilterableRows } from '../../src/filter';
import { compareCodePoints, filterAndSortTable, isBlankSortCell, sortedOrder } from '../../src/sort';
import type { Cell } from '../../src/tableData';

/** The column values of `rows` in `order`. */
function inOrder(rows: Cell[][], order: ArrayLike<number>, column = 0): Cell[] {
  return Array.from(order, (i) => rows[i][column]);
}

const column = (...cells: Cell[]): Cell[][] => cells.map((cell, i) => [cell, String(i)]);

describe('compareCodePoints', () => {
  it('orders by code point, like UTF-8 bytes (SQLite BINARY, DuckDB)', () => {
    const sorted = ['😀', '～', 'é', 'a', 'Z', 'B'].sort(compareCodePoints);
    assert.deepStrictEqual(sorted, ['B', 'Z', 'a', 'é', '～', '😀']);
  });

  it('differs from UTF-16 code units for characters above U+FFFF', () => {
    // `<` puts the surrogate pair (D83D DE00) before U+FF5E; code points put it after.
    assert.ok('😀' < '～');
    assert.strictEqual(compareCodePoints('😀', '～'), 1);
    assert.strictEqual(compareCodePoints('～', '😀'), -1);
    assert.strictEqual(compareCodePoints('a😀', 'a😁'), -1);
  });

  it('puts a prefix first and says 0 only for equal strings', () => {
    assert.strictEqual(compareCodePoints('ab', 'abc'), -1);
    assert.strictEqual(compareCodePoints('abc', 'ab'), 1);
    assert.strictEqual(compareCodePoints('same', 'same'), 0);
    assert.strictEqual(compareCodePoints('', 'a'), -1);
  });
});

describe('isBlankSortCell', () => {
  it('is NULL, missing or the empty string, not whitespace', () => {
    assert.strictEqual(isBlankSortCell(null), true);
    assert.strictEqual(isBlankSortCell(undefined), true);
    assert.strictEqual(isBlankSortCell(''), true);
    assert.strictEqual(isBlankSortCell(' '), false);
    assert.strictEqual(isBlankSortCell('0'), false);
  });
});

describe('sortedOrder', () => {
  it('sorts numeric text by value', () => {
    const rows = column('10', '9', '100', '-2', '1e3', '0.5');
    assert.deepStrictEqual(inOrder(rows, sortedOrder(rows, 0, 'asc')), ['-2', '0.5', '9', '10', '100', '1e3']);
  });

  it('reads a number with surrounding spaces as that number', () => {
    const rows = column(' 10', '9 ');
    assert.deepStrictEqual(inOrder(rows, sortedOrder(rows, 0, 'asc')), ['9 ', ' 10']);
  });

  it('puts numbers before other text, and reverses both when descending', () => {
    const rows = column('b', '10', 'A', '9', 'inf', '007');
    assert.deepStrictEqual(inOrder(rows, sortedOrder(rows, 0, 'asc')), ['007', '9', '10', 'A', 'b', 'inf']);
    assert.deepStrictEqual(inOrder(rows, sortedOrder(rows, 0, 'desc')), ['inf', 'b', 'A', '10', '9', '007']);
  });

  it('puts NULL and empty cells last in both directions, in row order', () => {
    const rows = column(null, 'b', '', '2', null, 'a', ' ');
    const asc = sortedOrder(rows, 0, 'asc');
    assert.deepStrictEqual(Array.from(asc), [3, 6, 5, 1, 0, 2, 4]);
    const desc = sortedOrder(rows, 0, 'desc');
    assert.deepStrictEqual(Array.from(desc), [1, 5, 6, 3, 0, 2, 4]);
  });

  it('keeps ties in row order in both directions', () => {
    const rows = column('x', '1', 'x', '1.0', 'x', '1');
    assert.deepStrictEqual(Array.from(sortedOrder(rows, 0, 'asc')), [1, 3, 5, 0, 2, 4]);
    assert.deepStrictEqual(Array.from(sortedOrder(rows, 0, 'desc')), [0, 2, 4, 1, 3, 5]);
  });

  it('orders text above U+FFFF by code point', () => {
    const rows = column('😀', '～', 'z');
    assert.deepStrictEqual(inOrder(rows, sortedOrder(rows, 0, 'asc')), ['z', '～', '😀']);
    assert.deepStrictEqual(inOrder(rows, sortedOrder(rows, 0, 'desc')), ['😀', '～', 'z']);
  });

  it('treats a missing cell of a short row as blank', () => {
    const rows: Cell[][] = [['b'], [], ['a']];
    assert.deepStrictEqual(Array.from(sortedOrder(rows, 0, 'asc')), [2, 0, 1]);
  });

  it('is stable on a large table with few distinct values', () => {
    const rows: Cell[][] = Array.from({ length: 5000 }, (_, i) => [String(i % 7)]);
    const order = sortedOrder(rows, 0, 'desc');
    for (let k = 1; k < order.length; k++) {
      const [a, b] = [Number(rows[order[k - 1]][0]), Number(rows[order[k]][0])];
      assert.ok(a > b || (a === b && order[k - 1] < order[k]), `position ${k}`);
    }
  });
});

describe('filterAndSortTable', () => {
  const table: FilterableRows = {
    columnCount: 2,
    rows: [
      ['Rome', '30'],
      ['Paris', '4'],
      ['rome', ''],
      ['Oslo', '100'],
    ],
  };
  const specs = (column: number, text: string) => {
    const resolved = resolveFilters([{ column, text }]);
    assert.ok(!('errors' in resolved));
    return resolved.specs;
  };

  it('sorts the whole table when there is no filter, counting every row', () => {
    const outcome = filterAndSortTable(table, [], { column: 1, dir: 'desc' }, 2);
    assert.deepStrictEqual(outcome, { rows: [table.rows[3], table.rows[0]], matchCount: 4 });
  });

  it('sorts only the matching rows', () => {
    const outcome = filterAndSortTable(table, specs(0, 'rome'), { column: 1, dir: 'asc' }, 10);
    assert.deepStrictEqual(outcome, { rows: [table.rows[0], table.rows[2]], matchCount: 2 });
  });

  it('keeps the table order without a sort', () => {
    const outcome = filterAndSortTable(table, specs(1, '>1'), undefined, 10);
    assert.deepStrictEqual(outcome, { rows: [table.rows[0], table.rows[1], table.rows[3]], matchCount: 3 });
  });

  it('refuses a filter or a sort on a column the table does not have', () => {
    assert.deepStrictEqual(filterAndSortTable(table, [], { column: 2, dir: 'asc' }, 10), {
      failedReason: FILTER_UNKNOWN_COLUMN_REASON,
    });
    assert.deepStrictEqual(filterAndSortTable(table, specs(5, 'x'), undefined, 10), {
      failedReason: FILTER_UNKNOWN_COLUMN_REASON,
    });
  });

  it('reuses the sorted order of a kept table until the sort changes', () => {
    const kept: FilterableRows = { columnCount: 1, rows: [['b'], ['a'], ['c']] };
    const first = filterAndSortTable(kept, [], { column: 0, dir: 'asc' }, 10);
    // The order is cached with the table: rows changed in place afterwards are read in the old order.
    kept.rows[0][0] = 'z';
    const again = filterAndSortTable(kept, [], { column: 0, dir: 'asc' }, 10);
    assert.ok(!('failedReason' in first) && !('failedReason' in again));
    assert.deepStrictEqual(again.rows.map((row) => row[0]), ['a', 'z', 'c']);
    // Another direction is a new sort.
    const flipped = filterAndSortTable(kept, [], { column: 0, dir: 'desc' }, 10);
    assert.ok(!('failedReason' in flipped));
    assert.deepStrictEqual(flipped.rows.map((row) => row[0]), ['z', 'c', 'a']);
  });
});
