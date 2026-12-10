import * as assert from 'assert';
import {
  catalogDataMessage,
  isCancelQueryMessage,
  isCloseResultMessage,
  isGetCatalogMessage,
  isRunQueryMessage,
  queryDataMessage,
  queryPayload,
  routeQueryMessage,
  QUERY_CANCELLED_MESSAGE,
  type QueryHandlers,
  type RunQueryMessage,
} from '../../src/queryMessage';

describe('queryMessage', () => {
  describe('isRunQueryMessage', () => {
    const ok = { type: 'run-query', seq: 3, sql: 'SELECT 1' };

    it('accepts a well-formed request, including seq 0 and an empty text (the host answers that itself)', () => {
      assert.strictEqual(isRunQueryMessage(ok), true);
      assert.strictEqual(isRunQueryMessage({ ...ok, seq: 0 }), true);
      assert.strictEqual(isRunQueryMessage({ ...ok, sql: '' }), true);
    });

    it('rejects anything that is not an object, or has another type', () => {
      for (const bad of [undefined, null, 'run-query', 7, [], { ...ok, type: 'filter' }, { ...ok, type: undefined }]) {
        assert.strictEqual(isRunQueryMessage(bad), false, JSON.stringify(bad));
      }
    });

    it('rejects a seq that is not a non-negative safe integer', () => {
      for (const seq of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, '3', null, undefined]) {
        assert.strictEqual(isRunQueryMessage({ ...ok, seq }), false, String(seq));
      }
    });

    it('rejects an sql that is not a string', () => {
      for (const sql of [undefined, null, 1, ['SELECT 1'], { toString: () => 'SELECT 1' }]) {
        assert.strictEqual(isRunQueryMessage({ ...ok, sql }), false, String(sql));
      }
    });
  });

  describe('isCloseResultMessage', () => {
    it('accepts a non-negative integer seq', () => {
      assert.strictEqual(isCloseResultMessage({ type: 'close-result', seq: 0 }), true);
      assert.strictEqual(isCloseResultMessage({ type: 'close-result', seq: 12 }), true);
    });

    it('rejects anything else', () => {
      for (const bad of [undefined, null, 'close-result', { type: 'run-query', seq: 1 }, { type: 'close-result' },
        { type: 'close-result', seq: -1 }, { type: 'close-result', seq: 1.5 }, { type: 'close-result', seq: '1' }]) {
        assert.strictEqual(isCloseResultMessage(bad), false, JSON.stringify(bad));
      }
    });
  });

  describe('isCancelQueryMessage', () => {
    it('accepts a non-negative integer seq', () => {
      assert.strictEqual(isCancelQueryMessage({ type: 'cancel-query', seq: 0 }), true);
      assert.strictEqual(isCancelQueryMessage({ type: 'cancel-query', seq: 7 }), true);
    });

    it('rejects anything else', () => {
      for (const bad of [undefined, null, 'cancel-query', { type: 'close-result', seq: 1 }, { type: 'cancel-query' },
        { type: 'cancel-query', seq: -1 }, { type: 'cancel-query', seq: 1.5 }, { type: 'cancel-query', seq: '1' }]) {
        assert.strictEqual(isCancelQueryMessage(bad), false, JSON.stringify(bad));
      }
    });
  });

  describe('queryPayload', () => {
    it('carries the result address, its row count and the capped flag only when there is a result', () => {
      const m: RunQueryMessage = { type: 'run-query', seq: 4, sql: 'SELECT 1' };
      const d = { headers: ['a'], rows: [['1']], rowCount: 1, columnCount: 1 };
      assert.deepStrictEqual(queryPayload(m, { data: d, truncated: false, elapsedMs: 2, result: 4, materializedRows: 1 }), {
        seq: 4, data: d, truncated: false, elapsedMs: 2, result: 4, materializedRows: 1,
      });
      assert.deepStrictEqual(
        queryPayload(m, { data: d, truncated: true, elapsedMs: 2, result: 4, materializedRows: 100, capped: true }),
        { seq: 4, data: d, truncated: true, elapsedMs: 2, result: 4, materializedRows: 100, capped: true }
      );
      assert.deepStrictEqual(queryPayload(m, { data: d, truncated: false, elapsedMs: 2 }), {
        seq: 4, data: d, truncated: false, elapsedMs: 2,
      });
    });

    const message: RunQueryMessage = { type: 'run-query', seq: 9, sql: 'SELECT 1' };
    const data = { headers: ['a'], rows: [['1']], rowCount: 1, columnCount: 1 };

    it('echoes seq and carries the rows, truncation and timing of a result', () => {
      assert.deepStrictEqual(queryPayload(message, { data, truncated: true, elapsedMs: 12 }), {
        seq: 9,
        data,
        truncated: true,
        elapsedMs: 12,
      });
    });

    it('carries only the error text of a failure', () => {
      assert.deepStrictEqual(queryPayload(message, { error: 'nope' }), { seq: 9, error: 'nope' });
    });

    it('marks a cancellation, so the webview does not show it as a failure', () => {
      assert.deepStrictEqual(queryPayload(message, { error: QUERY_CANCELLED_MESSAGE, cancelled: true }), {
        seq: 9,
        error: QUERY_CANCELLED_MESSAGE,
        cancelled: true,
      });
    });

    it('is JSON-safe, since it crosses postMessage', () => {
      const payload = queryPayload(message, { data, truncated: false, elapsedMs: 0 });
      assert.deepStrictEqual(JSON.parse(JSON.stringify(payload)), payload);
    });
  });

  it('queryDataMessage wraps a payload for the webview', () => {
    assert.deepStrictEqual(queryDataMessage({ seq: 1, error: 'x' }), {
      type: 'query-data',
      payload: { seq: 1, error: 'x' },
    });
  });

  describe('isGetCatalogMessage', () => {
    it('accepts a non-negative integer seq', () => {
      assert.strictEqual(isGetCatalogMessage({ type: 'get-catalog', seq: 0 }), true);
      assert.strictEqual(isGetCatalogMessage({ type: 'get-catalog', seq: 7 }), true);
    });

    it('rejects anything else', () => {
      for (const bad of [undefined, null, 'get-catalog', { type: 'run-query', seq: 1 }, { type: 'get-catalog' },
        { type: 'get-catalog', seq: -1 }, { type: 'get-catalog', seq: 1.5 }, { type: 'get-catalog', seq: '1' }]) {
        assert.strictEqual(isGetCatalogMessage(bad), false, JSON.stringify(bad));
      }
    });
  });

  it('catalogDataMessage wraps a payload for the webview', () => {
    assert.deepStrictEqual(catalogDataMessage({ seq: 2, error: 'x' }), {
      type: 'catalog-data',
      payload: { seq: 2, error: 'x' },
    });
  });

  describe('routeQueryMessage', () => {
    function recorder() {
      const calls: string[] = [];
      const handlers: QueryHandlers = {
        run: async (m) => { calls.push(`run ${m.seq}`); return { seq: m.seq, error: 'e' }; },
        cancel: (seq) => { calls.push(`cancel ${seq}`); },
        close: async (seq) => { calls.push(`close ${seq}`); },
        catalog: async (m) => { calls.push(`catalog ${m.seq}`); return { seq: m.seq, error: 'c' }; },
      };
      const posted: unknown[] = [];
      return { calls, handlers, posted, post: (reply: unknown) => { posted.push(reply); } };
    }

    it('answers get-catalog with a catalog-data message echoing its seq', async () => {
      const r = recorder();
      await routeQueryMessage({ type: 'get-catalog', seq: 5 }, r.handlers, r.post);
      assert.deepStrictEqual(r.calls, ['catalog 5']);
      assert.deepStrictEqual(r.posted, [{ type: 'catalog-data', payload: { seq: 5, error: 'c' } }]);
    });

    it('still routes the other messages, and ignores what it does not know', async () => {
      const r = recorder();
      await routeQueryMessage({ type: 'run-query', seq: 1, sql: 'select 1' }, r.handlers, r.post);
      await routeQueryMessage({ type: 'cancel-query', seq: 2 }, r.handlers, r.post);
      await routeQueryMessage({ type: 'close-result', seq: 3 }, r.handlers, r.post);
      await routeQueryMessage({ type: 'get-catalog', seq: -1 }, r.handlers, r.post);
      await routeQueryMessage({ type: 'nope' }, r.handlers, r.post);
      assert.deepStrictEqual(r.calls, ['run 1', 'cancel 2', 'close 3']);
      assert.deepStrictEqual(r.posted, [{ type: 'query-data', payload: { seq: 1, error: 'e' } }]);
    });
  });
});
