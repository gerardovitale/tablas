import * as assert from 'assert';
import { filterLimits } from '../../src/filter';
import { filterDataMessage, isFilterMessage } from '../../src/filterMessage';

const valid = { type: 'filter', seq: 1, filters: [{ column: 0, text: 'abc' }] };

describe('isFilterMessage', () => {
  it('accepts a request without a table (CSV/Parquet)', () => {
    assert.strictEqual(isFilterMessage(valid), true);
  });

  it('accepts a request naming a table or sheet', () => {
    assert.strictEqual(isFilterMessage({ ...valid, table: 'orders' }), true);
    assert.strictEqual(isFilterMessage({ ...valid, table: '' }), true);
  });

  it('accepts a query result address, but never together with a table', () => {
    assert.strictEqual(isFilterMessage({ ...valid, result: 4 }), true);
    assert.strictEqual(isFilterMessage({ ...valid, result: 0 }), true);
    assert.strictEqual(isFilterMessage({ ...valid, result: 4, table: 't' }), false);
    for (const result of [-1, 1.5, NaN, '4', null, {}, 2 ** 60]) {
      assert.strictEqual(isFilterMessage({ ...valid, result }), false, String(result));
    }
  });

  it('accepts an empty filter list (all cleared) and empty filter text', () => {
    assert.strictEqual(isFilterMessage({ ...valid, filters: [] }), true);
    assert.strictEqual(isFilterMessage({ ...valid, filters: [{ column: 2, text: '' }] }), true);
  });

  it('rejects a bad seq', () => {
    for (const seq of [undefined, '1', 1.5, -1, NaN, Infinity, null, 2 ** 60]) {
      assert.strictEqual(isFilterMessage({ ...valid, seq }), false, String(seq));
    }
  });

  it('rejects a table that is not a string', () => {
    for (const table of [1, null, {}, ['a'], true]) {
      assert.strictEqual(isFilterMessage({ ...valid, table }), false, JSON.stringify(table));
    }
  });

  it('rejects filters that are not an array', () => {
    for (const filters of [undefined, null, {}, 'x', 1]) {
      assert.strictEqual(isFilterMessage({ ...valid, filters }), false, JSON.stringify(filters));
    }
  });

  it('rejects a malformed entry', () => {
    const bad: unknown[] = [
      null,
      'x',
      {},
      { column: 0 },
      { text: 'a' },
      { column: -1, text: 'a' },
      { column: 1.5, text: 'a' },
      { column: '0', text: 'a' },
      { column: 0, text: 5 },
      { column: 0, text: null },
    ];
    for (const entry of bad) {
      assert.strictEqual(isFilterMessage({ ...valid, filters: [entry] }), false, JSON.stringify(entry));
    }
  });

  it('rejects the same column twice', () => {
    assert.strictEqual(
      isFilterMessage({ ...valid, filters: [{ column: 1, text: 'a' }, { column: 1, text: 'b' }] }),
      false
    );
  });

  it('rejects filter text over the length limit, accepts text at it', () => {
    const limit = filterLimits.maxTextLength;
    assert.strictEqual(isFilterMessage({ ...valid, filters: [{ column: 0, text: 'x'.repeat(limit) }] }), true);
    assert.strictEqual(isFilterMessage({ ...valid, filters: [{ column: 0, text: 'x'.repeat(limit + 1) }] }), false);
  });

  it('rejects other message types and non-objects', () => {
    for (const message of [{ type: 'ready' }, { type: 'get-stats' }, { ...valid, type: 'select-table' }, {}, null, undefined, 'filter', 42]) {
      assert.strictEqual(isFilterMessage(message), false, JSON.stringify(message));
    }
  });

  it('accepts a sort, alone or with filters, on a table or a result', () => {
    assert.strictEqual(isFilterMessage({ ...valid, sort: { column: 0, dir: 'asc' } }), true);
    assert.strictEqual(isFilterMessage({ ...valid, filters: [], sort: { column: 3, dir: 'desc' } }), true);
    assert.strictEqual(isFilterMessage({ ...valid, table: 't', sort: { column: 1, dir: 'asc' } }), true);
    assert.strictEqual(isFilterMessage({ ...valid, result: 2, sort: { column: 1, dir: 'desc' } }), true);
  });

  it('rejects a malformed sort', () => {
    const bad: unknown[] = [
      null,
      'asc',
      {},
      { column: 0 },
      { dir: 'asc' },
      { column: -1, dir: 'asc' },
      { column: 1.5, dir: 'asc' },
      { column: '0', dir: 'asc' },
      { column: 0, dir: 'up' },
      { column: 0, dir: 'ASC' },
      { column: 2 ** 60, dir: 'asc' },
    ];
    for (const sort of bad) {
      assert.strictEqual(isFilterMessage({ ...valid, sort }), false, JSON.stringify(sort));
    }
  });
});

describe('filterDataMessage', () => {
  it('wraps the payload under the filter-data type', () => {
    const payload = { seq: 3, table: 't', rows: [['a']], matchCount: 1 };
    assert.deepStrictEqual(filterDataMessage(payload), { type: 'filter-data', payload });
  });
});
