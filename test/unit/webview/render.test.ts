import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { JSDOM } from 'jsdom';
import type { CsvParseOutcome } from '../../../src/csvParser';
import { bucketIndex, planHistogram } from '../../../src/columnStats';
import type { ErdModel, ErdTable } from '../../../src/erd';
import { buildErdPayload, type ErdPayload } from '../../../src/erdMessage';
import type {
  ColumnStats,
  MultiTableData,
  MultiTableParseOutcome,
  ParsedTable,
  TableRef,
  TableStats,
} from '../../../src/tableData';

const webviewMainPath = path.join(process.cwd(), 'src', 'webview', 'main.js');
const webviewMainSource = fs.readFileSync(webviewMainPath, 'utf8');

/**
 * `src/webview/main.js` isn't a CJS/ESM module — in production it runs as a
 * plain `<script>` tag inside the webview, an IIFE with no exports that
 * calls `acquireVsCodeApi()` and wires a `window.addEventListener('message',
 * ...)` listener as a side effect. We test it the same way: build a fresh
 * jsdom document, stub the globals it expects, and execute its source text
 * fresh with `vm.runInThisContext` so each test gets its own listener bound
 * to its own DOM (a `require`/`import` cache would instead hand back the
 * first test's already-executed, already-bound module).
 */
interface VsCodeApiStub {
  postMessage: (msg: unknown) => void;
  getState: () => unknown;
  setState: (state: unknown) => void;
}

interface WebviewGlobals {
  window: unknown;
  document: unknown;
  acquireVsCodeApi: (() => VsCodeApiStub) | undefined;
}

const webviewGlobal = global as unknown as WebviewGlobals;

/**
 * Every page `loadWebview` made. Each test's pages are closed after it (`closeWebviews`), which
 * clears their timers: a debounce or the SQL box's 40 s "still running" notice must not fire into
 * a later test once the globals it reads are gone.
 */
const openDoms: JSDOM[] = [];

function closeWebviews(): void {
  for (const dom of openDoms.splice(0)) {
    dom.window.close();
  }
  webviewGlobal.window = undefined;
  webviewGlobal.document = undefined;
  webviewGlobal.acquireVsCodeApi = undefined;
}

/**
 * `initialState` seeds `vscode.getState()`; every `setState` call is recorded
 * and reflected back through `getState`, like the real webview state store.
 */
/** Statistics the default `get-stats` auto-reply answers with; set by the stats tests' `send`. */
let replyStats: TableStats | undefined;
/** The `seq` of the newest `get-stats` request the webview sent (what a real host would echo). */
let lastStatsRequestSeq: number | undefined;

type StatsReply = (request: { type: string; table?: string; seq?: number }) => unknown;

/**
 * Like a real host, answers a `get-stats` request with a `stats-data` message
 * carrying `replyStats` (echoing the requested table). The reply is delivered
 * synchronously inside `postMessage`, which is the harshest ordering for the
 * webview to cope with. Pass a custom `reply` to answer differently (its
 * return value is the `stats-data` payload; `undefined` = don't answer, so the
 * test can deliver a reply later), or `null` to never answer.
 */
function loadWebview(
  initialState?: unknown,
  reply?: StatsReply | null
): {
  dom: JSDOM;
  postedMessages: unknown[];
  savedStates: unknown[];
} {
  const dom = new JSDOM('<!DOCTYPE html><body><div id="app"></div></body>');
  openDoms.push(dom);
  const postedMessages: unknown[] = [];
  const savedStates: unknown[] = [];
  let state: unknown = initialState;

  webviewGlobal.window = dom.window;
  webviewGlobal.document = dom.window.document;
  webviewGlobal.acquireVsCodeApi = () => ({
    postMessage: (msg: unknown) => {
      postedMessages.push(msg);
      const request = msg as { type: string; table?: string; seq?: number };
      if (request.type === 'get-stats') { lastStatsRequestSeq = request.seq; }
      if (request.type === 'get-stats' && reply !== null) {
        const payload = reply
          ? reply(request)
          : { ...(request.table !== undefined && { table: request.table }), seq: request.seq, stats: replyStats };
        if (payload !== undefined) {
          dom.window.dispatchEvent(
            new dom.window.MessageEvent('message', { data: { type: 'stats-data', payload } })
          );
        }
      }
    },
    getState: () => state,
    setState: (next: unknown) => {
      state = next;
      savedStates.push(next);
    },
  });

  vm.runInThisContext(webviewMainSource, { filename: webviewMainPath });

  return { dom, postedMessages, savedStates };
}

function sendCsvData(dom: JSDOM, payload: CsvParseOutcome): void {
  dom.window.dispatchEvent(
    new dom.window.MessageEvent('message', { data: { type: 'csv-data', payload } })
  );
}

function sendSqliteData(dom: JSDOM, payload: MultiTableParseOutcome): void {
  dom.window.dispatchEvent(
    new dom.window.MessageEvent('message', { data: { type: 'sqlite-data', payload } })
  );
}

function sendDuckdbData(dom: JSDOM, payload: MultiTableParseOutcome): void {
  dom.window.dispatchEvent(
    new dom.window.MessageEvent('message', { data: { type: 'duckdb-data', payload } })
  );
}

// ── Table picker helpers ────────────────────────────────────────────────

function pickerTrigger(app: HTMLElement): HTMLButtonElement | null {
  return app.querySelector('button.table-picker-trigger');
}

/** The name shown on the trigger button (the currently selected table). */
function pickerCurrent(app: HTMLElement): string | null | undefined {
  return pickerTrigger(app)?.querySelector('.picker-name')?.textContent;
}

function openPickerPopup(app: HTMLElement): HTMLElement {
  pickerTrigger(app)!.click();
  const popup = app.querySelector('.table-picker-popup');
  assert.ok(popup, 'the picker popup should be open');
  return popup as HTMLElement;
}

/** Names of the options currently listed in the open popup, in order. */
function listedNames(app: HTMLElement): (string | null | undefined)[] {
  return Array.from(app.querySelectorAll('.table-picker-option')).map(
    (o) => o.querySelector('.picker-name')?.textContent
  );
}

function pickerKey(dom: JSDOM, target: Element, key: string): KeyboardEvent {
  const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function pickerSearch(popup: HTMLElement): HTMLInputElement {
  return popup.querySelector('input.table-picker-search') as HTMLInputElement;
}

function typeInPicker(dom: JSDOM, popup: HTMLElement, text: string): void {
  const search = pickerSearch(popup);
  search.value = text;
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

/** Opens the picker and clicks the option for `name`. */
function pickTable(app: HTMLElement, name: string): void {
  const popup = openPickerPopup(app);
  const option = Array.from(popup.querySelectorAll('.table-picker-option')).find(
    (o) => o.querySelector('.picker-name')?.textContent === name
  ) as HTMLElement;
  assert.ok(option, `option "${name}" should be listed`);
  option.click();
}

describe('webview main.js rendering', () => {
  afterEach(closeWebviews);

  it('posts a ready message on load', () => {
    const { postedMessages } = loadWebview();
    assert.deepStrictEqual(postedMessages, [{ type: 'ready' }]);
  });

  it('renders headers and rows for a successful parse', () => {
    const { dom } = loadWebview();
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: {
        headers: ['name', 'age'],
        rows: [
          ['Alice', '30'],
          ['Bob', '25'],
        ],
        rowCount: 2,
        columnCount: 2,
      },
    });

    const app = dom.window.document.getElementById('app')!;
    const headerCells = Array.from(app.querySelectorAll('thead tr:first-child th')).map((th) => th.textContent);
    assert.deepStrictEqual(headerCells, ['#', 'name', 'age']);

    const bodyRows = app.querySelectorAll('tbody tr');
    assert.strictEqual(bodyRows.length, 2);
    assert.deepStrictEqual(
      Array.from(bodyRows[0].querySelectorAll('td')).map((td) => td.textContent),
      ['1', 'Alice', '30']
    );
    assert.deepStrictEqual(
      Array.from(bodyRows[1].querySelectorAll('td')).map((td) => td.textContent),
      ['2', 'Bob', '25']
    );

    const stats = app.querySelector('.stats-bar');
    assert.strictEqual(stats?.textContent, '2 rows × 2 columns');
  });

  it('keeps table-layout auto (no table-fixed class) for small tables', () => {
    const { dom } = loadWebview();
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: {
        headers: ['name'],
        rows: [['Alice'], ['Bob']],
        rowCount: 2,
        columnCount: 1,
      },
    });

    const app = dom.window.document.getElementById('app')!;
    const table = app.querySelector('#csv-table');
    assert.strictEqual(table?.classList.contains('table-fixed'), false);
  });

  it('switches to table-layout fixed (table-fixed class) once row count is large', () => {
    const { dom } = loadWebview();
    const rows = Array.from({ length: 501 }, (_, i) => [`row${i}`]);
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: { headers: ['name'], rows, rowCount: rows.length, columnCount: 1 },
    });

    const app = dom.window.document.getElementById('app')!;
    const table = app.querySelector('#csv-table');
    assert.strictEqual(table?.classList.contains('table-fixed'), true);
  });

  it('appends a truncation notice to the stats bar when totalRowCount exceeds rowCount', () => {
    const { dom } = loadWebview();
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: {
        headers: ['name'],
        rows: [['Alice']],
        rowCount: 1,
        columnCount: 1,
        totalRowCount: 5,
      },
    });

    const app = dom.window.document.getElementById('app')!;
    const stats = app.querySelector('.stats-bar');
    assert.match(stats?.textContent ?? '', /showing first 1 of 5/i);
  });

  it('omits the truncation notice when totalRowCount equals rowCount', () => {
    const { dom } = loadWebview();
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: {
        headers: ['name'],
        rows: [['Alice']],
        rowCount: 1,
        columnCount: 1,
        totalRowCount: 1,
      },
    });

    const app = dom.window.document.getElementById('app')!;
    const stats = app.querySelector('.stats-bar');
    assert.strictEqual(stats?.textContent, '1 row × 1 column');
  });

  it('shows an empty-file message when columnCount is 0', () => {
    const { dom } = loadWebview();
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: { headers: [], rows: [], rowCount: 0, columnCount: 0 },
    });

    const app = dom.window.document.getElementById('app')!;
    assert.strictEqual(app.querySelector('table'), null);
    assert.match(app.textContent ?? '', /empty file/i);
  });

  it('shows an error message when parsing fails, without touching innerHTML', () => {
    const { dom } = loadWebview();
    sendCsvData(dom, {
      success: false,
      errors: [{ type: 'Abort', code: 'TooManyFields', message: 'Too many fields: expected 2' }],
    });

    const app = dom.window.document.getElementById('app')!;
    const message = app.querySelector('.message.error');
    assert.ok(message, 'error message element should be rendered');
    assert.match(message!.textContent ?? '', /Too many fields: expected 2/);
  });

  it('renders untrusted cell content as inert text, not markup', () => {
    const { dom } = loadWebview();
    const payload = '<img src=x onerror=alert(1)>';
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: {
        headers: [payload],
        rows: [[payload]],
        rowCount: 1,
        columnCount: 1,
      },
    });

    const app = dom.window.document.getElementById('app')!;
    // No element from the injected markup should have been parsed into the DOM.
    assert.strictEqual(app.querySelector('img'), null);
    // The literal string is present as text instead.
    const headerCell = app.querySelector('thead th:not(.row-num)');
    assert.strictEqual(headerCell?.textContent, payload);
  });

  describe('sqlite-data (multi-table sources)', () => {
    it('renders a table picker showing the selected table, plus the table', () => {
      const { dom } = loadWebview();
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'customers', type: 'table' },
            { name: 'customer_totals', type: 'view' },
          ],
          selectedTable: 'customer_totals',
          data: {
            headers: ['name', 'total'],
            rows: [['Acme', '25.49']],
            rowCount: 1,
            columnCount: 2,
          },
        },
      });

      const app = dom.window.document.getElementById('app')!;
      assert.ok(pickerTrigger(app), 'a table picker should be rendered');
      assert.strictEqual(app.querySelector('select'), null, 'no native <select> any more');
      assert.strictEqual(pickerCurrent(app), 'customer_totals');
      assert.ok(pickerTrigger(app)!.querySelector('.picker-tag'), 'a view is tagged on the trigger');

      const popup = openPickerPopup(app);
      assert.deepStrictEqual(listedNames(app), ['customers', 'customer_totals']);
      const selected = popup.querySelector('[aria-selected="true"]');
      assert.strictEqual(selected?.querySelector('.picker-name')?.textContent, 'customer_totals');

      const table = app.querySelector('table');
      assert.ok(table, 'the selected table should also be rendered');
    });

    it('keeps the selector visible when the selected table has zero columns', () => {
      const { dom } = loadWebview();
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'empty_table', type: 'table' },
            { name: 'other', type: 'table' },
          ],
          selectedTable: 'empty_table',
          data: { headers: [], rows: [], rowCount: 0, columnCount: 0 },
        },
      });

      const app = dom.window.document.getElementById('app')!;
      assert.ok(pickerTrigger(app), 'the table picker should survive a zero-column selection');
      assert.strictEqual(pickerCurrent(app), 'empty_table');
      assert.match(app.textContent ?? '', /empty file/i);
    });

    it('drops a stale select-table response superseded by a newer request', () => {
      const { dom } = loadWebview();
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'a', type: 'table' },
            { name: 'b', type: 'table' },
          ],
          selectedTable: 'a',
          data: { headers: ['id'], rows: [['1']], rowCount: 1, columnCount: 1 },
        },
      });

      const app = dom.window.document.getElementById('app')!;
      // The user switches to 'b' before the host has answered.
      pickTable(app, 'b');

      // A late response for the first (now-superseded) request for 'a'
      // should be dropped, not flash 'a' back onto the screen.
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'a', type: 'table' },
            { name: 'b', type: 'table' },
          ],
          selectedTable: 'a',
          data: { headers: ['id'], rows: [['1']], rowCount: 1, columnCount: 1 },
        },
      });

      assert.strictEqual(pickerCurrent(app), 'b', 'a stale response for "a" must not override "b"');

      // The real response for 'b' should still be accepted normally.
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'a', type: 'table' },
            { name: 'b', type: 'table' },
          ],
          selectedTable: 'b',
          data: { headers: ['id'], rows: [['2']], rowCount: 1, columnCount: 1 },
        },
      });

      assert.strictEqual(pickerCurrent(app), 'b');
      const bodyRow = app.querySelector('tbody tr');
      assert.deepStrictEqual(
        Array.from(bodyRow!.querySelectorAll('td')).map((td) => td.textContent),
        ['1', '2']
      );
    });

    it('posts a select-table message when another table is picked', () => {
      const { dom, postedMessages } = loadWebview();
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'customers', type: 'table' },
            { name: 'orders', type: 'table' },
          ],
          selectedTable: 'customers',
          data: { headers: ['id'], rows: [['1']], rowCount: 1, columnCount: 1 },
        },
      });

      const app = dom.window.document.getElementById('app')!;
      pickTable(app, 'orders');

      assert.deepStrictEqual(postedMessages[postedMessages.length - 1], {
        type: 'select-table',
        table: 'orders',
      });
    });

    it('shows a "no tables" message and no selector/table for a table-less database', () => {
      const { dom } = loadWebview();
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [],
          selectedTable: '',
          data: { headers: [], rows: [], rowCount: 0, columnCount: 0 },
        },
      });

      const app = dom.window.document.getElementById('app')!;
      assert.strictEqual(pickerTrigger(app), null);
      assert.strictEqual(app.querySelector('table'), null);
      assert.match(app.textContent ?? '', /no tables found/i);
    });

    it('shows an error message when parsing fails, without touching innerHTML', () => {
      const { dom } = loadWebview();
      sendSqliteData(dom, {
        success: false,
        errors: [{ type: 'SqliteError', code: 'NotASqliteFile', message: 'not a sqlite file' }],
      });

      const app = dom.window.document.getElementById('app')!;
      const message = app.querySelector('.message.error');
      assert.ok(message, 'error message element should be rendered');
      assert.match(message!.textContent ?? '', /not a sqlite file/);
    });

    it('renders untrusted table names as inert text, not markup', () => {
      const { dom } = loadWebview();
      const payload = '<img src=x onerror=alert(1)>';
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [{ name: payload, type: 'table' }],
          selectedTable: payload,
          data: { headers: ['x'], rows: [['1']], rowCount: 1, columnCount: 1 },
        },
      });

      const app = dom.window.document.getElementById('app')!;
      assert.strictEqual(app.querySelector('img'), null);
      assert.strictEqual(pickerCurrent(app), payload);
      openPickerPopup(app);
      assert.strictEqual(app.querySelector('img'), null);
      assert.deepStrictEqual(listedNames(app), [payload]);
    });
  });

  describe('duckdb-data', () => {
    // duckdb-data is routed to the exact same renderMultiTableOutcome as
    // sqlite-data/xlsx-data (see the 'sqlite-data (multi-table sources)'
    // suite above for full coverage of that shared rendering path) -- this
    // just proves the dispatch wiring for the new message type itself.
    it('renders a table selector and the table', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'customers', type: 'table' },
            { name: 'customer_totals', type: 'view' },
          ],
          selectedTable: 'customer_totals',
          data: {
            headers: ['name', 'total'],
            rows: [['Acme', '25.49']],
            rowCount: 1,
            columnCount: 2,
          },
        },
      });

      const app = dom.window.document.getElementById('app')!;
      assert.ok(pickerTrigger(app), 'a table picker should be rendered');
      assert.strictEqual(pickerCurrent(app), 'customer_totals');
      assert.ok(app.querySelector('table'), 'the selected table should also be rendered');
    });

    it('keeps the selector and shows the error when the selected table cannot be read', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'broken_view', type: 'view' },
            { name: 'customers', type: 'table' },
          ],
          selectedTable: 'broken_view',
          data: { headers: [], rows: [], rowCount: 0, columnCount: 0 },
          tableError: 'IO Error: No files found',
        },
      });

      const app = dom.window.document.getElementById('app')!;
      assert.ok(pickerTrigger(app), 'the picker must stay so another table can be picked');
      assert.strictEqual(app.querySelector('table'), null);
      const message = app.querySelector('p.message.error');
      assert.ok(message);
      assert.strictEqual(message!.textContent, 'Could not read "broken_view":\nIO Error: No files found');
    });
  });

  describe('duckdb reload (live refresh)', () => {
    function payload(
      rows: string[][],
      extra: Partial<MultiTableData> = {},
      headers = ['id', 'city']
    ): MultiTableParseOutcome {
      return {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'a', type: 'table' },
            { name: 'b', type: 'table' },
          ],
          selectedTable: 'a',
          data: { headers, rows, rowCount: rows.length, columnCount: headers.length },
          capabilities: { refresh: true },
          ...extra,
        },
      };
    }
    const threeRows = [['1', 'Rome'], ['2', 'Paris'], ['3', 'Oslo']];
    const fiveRows = [...threeRows, ['4', 'Lima'], ['5', 'Rome']];
    const status = (dom: JSDOM) => dom.window.document.querySelector('.reload-status');
    const filterBoxes = (dom: JSDOM) =>
      Array.from(dom.window.document.querySelectorAll<HTMLInputElement>('input.col-filter'));
    const filterRequests = (posted: unknown[]) =>
      posted.filter((m) => (m as { type: string }).type === 'filter') as Array<{
        filters: Array<{ column: number; text: string }>;
      }>;
    const sendStatus = (dom: JSDOM, message: Record<string, unknown>) =>
      dom.window.dispatchEvent(
        new dom.window.MessageEvent('message', { data: { type: 'reload-status', ...message } })
      );

    it('shows a refresh button only when the host advertises refresh', () => {
      const { dom, postedMessages } = loadWebview();
      sendDuckdbData(dom, payload(threeRows, { capabilities: undefined }));
      assert.strictEqual(dom.window.document.querySelector('.toolbar-button'), null);
      assert.strictEqual(status(dom), null);

      sendDuckdbData(dom, payload(threeRows));
      const button = dom.window.document.querySelector<HTMLButtonElement>('.toolbar-button');
      assert.ok(button);
      button.click();
      assert.ok(postedMessages.some((m) => (m as { type: string }).type === 'refresh'));
    });

    it('shows when the data was refreshed and how the row count moved', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      assert.strictEqual(status(dom)?.textContent, '');
      sendDuckdbData(dom, payload(fiveRows, { reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 3 } }));
      assert.match(status(dom)?.textContent ?? '', /^Updated .+ · rows 3 → 5 \(\+2\)$/);
      sendDuckdbData(dom, payload(threeRows, { reload: { at: '2026-11-19T10:01:00.000Z', previousRowCount: 5 } }));
      assert.match(status(dom)?.textContent ?? '', /rows 5 → 3 \(−2\)$/);
      sendDuckdbData(dom, payload(threeRows, { reload: { at: '2026-11-19T10:02:00.000Z', previousRowCount: 3 } }));
      assert.match(status(dom)?.textContent ?? '', /3 rows, count unchanged$/);
    });

    it('reports a writer being waited for, an unchanged file and a change left unread, without redrawing', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      const row = dom.window.document.querySelector('#csv-table tbody tr');
      sendStatus(dom, { state: 'writing' });
      assert.match(status(dom)?.textContent ?? '', /^The file is being written/);
      sendStatus(dom, { state: 'unchanged' });
      assert.match(status(dom)?.textContent ?? '', /^No changes · checked /);
      sendStatus(dom, { state: 'stale' });
      assert.match(status(dom)?.textContent ?? '', /press ↻ to refresh/);
      assert.ok(!status(dom)?.classList.contains('error'));
      assert.strictEqual(dom.window.document.querySelector('#csv-table tbody tr'), row, 'the grid is left alone');
      const before = status(dom)?.textContent;
      sendStatus(dom, { state: 'refreshing' });
      sendStatus(dom, { state: 'idle' });
      assert.strictEqual(status(dom)?.textContent, before);
    });

    it('reports refresh progress and failure from reload-status', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      sendStatus(dom, { state: 'refreshing' });
      assert.strictEqual(status(dom)?.textContent, 'Refreshing…');
      sendStatus(dom, { state: 'building' });
      assert.match(status(dom)?.textContent ?? '', /^Build in progress/);
      sendStatus(dom, { state: 'failed', message: 'file is locked\nsecond line' });
      assert.strictEqual(status(dom)?.textContent, 'Refresh failed: file is locked');
      assert.ok(status(dom)?.classList.contains('error'));
      assert.strictEqual(status(dom)?.getAttribute('title'), 'file is locked\nsecond line');
      // The table that was on screen is untouched by a failed refresh.
      assert.strictEqual(dom.window.document.querySelectorAll('#csv-table tbody tr').length, 3);
    });

    describe('when the file has nothing to show yet', () => {
      const emptyFile = (extra: Partial<MultiTableData> = {}): MultiTableParseOutcome => ({
        success: true,
        errors: [],
        data: {
          tables: [],
          selectedTable: '',
          data: { headers: [], rows: [], rowCount: 0, columnCount: 0 },
          capabilities: { refresh: true, query: false },
          ...extra,
        },
      });
      const failedOpen = (capabilities?: { refresh?: boolean }): MultiTableParseOutcome => ({
        success: false,
        errors: [{ type: 'DuckdbError', code: 'OpenFailed', message: 'not a DuckDB file' }],
        ...(capabilities && { capabilities }),
      });
      const refreshButton = (dom: JSDOM) =>
        dom.window.document.querySelector<HTMLButtonElement>('button.refresh-button');

      it('keeps the refresh button for an empty file, without a picker or a SQL button', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, emptyFile());
        const app = dom.window.document.getElementById('app')!;
        assert.match(app.textContent ?? '', /no tables found/i);
        assert.strictEqual(pickerTrigger(app), null);
        assert.strictEqual(app.querySelector('.sql-toggle'), null);
        refreshButton(dom)!.click();
        assert.ok(postedMessages.some((m) => (m as { type: string }).type === 'refresh'));
      });

      it('keeps the refresh button when the file could not be opened', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, failedOpen({ refresh: true }));
        const app = dom.window.document.getElementById('app')!;
        assert.match(app.querySelector('.message.error')?.textContent ?? '', /not a DuckDB file/);
        refreshButton(dom)!.click();
        assert.ok(postedMessages.some((m) => (m as { type: string }).type === 'refresh'));
      });

      it('shows a failed refresh in that state, where it used to go unseen', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, emptyFile());
        sendStatus(dom, { state: 'failed', message: 'The file is empty right now (it may still be being written).' });
        assert.strictEqual(status(dom)?.textContent, 'Refresh failed: The file is empty right now (it may still be being written).');
        assert.ok(status(dom)?.classList.contains('error'));
      });

      it('says when a refresh found the file still without tables', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, emptyFile());
        sendDuckdbData(dom, emptyFile({ reload: { at: '2026-11-19T10:00:00.000Z' } }));
        assert.match(status(dom)?.textContent ?? '', /^Updated /);
      });

      it('shows the tables once a refresh finds them, and keeps focus on the refresh button', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, failedOpen({ refresh: true }));
        refreshButton(dom)!.focus();
        sendDuckdbData(dom, payload(threeRows, { reload: { at: '2026-11-19T10:00:00.000Z' } }));
        const app = dom.window.document.getElementById('app')!;
        assert.strictEqual(pickerCurrent(app), 'a');
        assert.strictEqual(app.querySelectorAll('#csv-table tbody tr').length, 3);
        assert.strictEqual(dom.window.document.activeElement, refreshButton(dom));
      });

      it('accepts the next table after a failed pick, instead of waiting for the failed one', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        const app = dom.window.document.getElementById('app')!;
        pickTable(dom, 'b');
        sendDuckdbData(dom, failedOpen({ refresh: true }));
        // The refresh after it shows the table the host has: there is no pick to wait for any more.
        sendDuckdbData(dom, payload(fiveRows, { reload: { at: '2026-11-19T10:00:00.000Z' } }));
        assert.strictEqual(pickerCurrent(app), 'a');
        assert.strictEqual(app.querySelectorAll('#csv-table tbody tr').length, 5);
      });

      it('has no toolbar when the host cannot refresh (SQLite, Excel)', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, failedOpen());
        assert.strictEqual(dom.window.document.querySelector('.table-toolbar'), null);
        assert.ok(dom.window.document.querySelector('.message.error'));
      });
    });

    it('keeps the filter text and asks the host to filter the new data', () => {
      const { dom, postedMessages } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      filterBoxes(dom)[1].value = 'Rome';
      sendDuckdbData(dom, payload(fiveRows, { reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 3 } }));
      assert.strictEqual(filterBoxes(dom)[1].value, 'Rome');
      const requests = filterRequests(postedMessages);
      assert.deepStrictEqual(requests[requests.length - 1].filters, [{ column: 1, text: 'Rome' }]);
    });

    it('drops the filters when the columns changed', () => {
      const { dom, postedMessages } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      filterBoxes(dom)[1].value = 'Rome';
      const before = filterRequests(postedMessages).length;
      sendDuckdbData(
        dom,
        payload(
          [['1', 'Rome', 'x']],
          { reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 3 } },
          ['id', 'city', 'extra']
        )
      );
      assert.ok(filterBoxes(dom).every((box) => box.value === ''));
      assert.strictEqual(
        filterRequests(postedMessages).slice(before).filter((r) => r.filters.length > 0).length,
        0
      );
    });

    it('keeps focus in the filter box the user was typing in', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      const box = filterBoxes(dom)[0];
      box.focus();
      box.value = '1';
      sendDuckdbData(dom, payload(fiveRows, { reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 3 } }));
      assert.strictEqual(dom.window.document.activeElement, filterBoxes(dom)[0]);
      assert.strictEqual(filterBoxes(dom)[0].value, '1');
    });

    it('ignores a reload that still shows the previous table while a pick is pending', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      const app = dom.window.document.getElementById('app')!;
      openPickerPopup(app);
      const option = Array.from(app.querySelectorAll<HTMLElement>('.table-picker-option')).find(
        (o) => o.querySelector('.picker-name')?.textContent === 'b'
      )!;
      option.click();
      sendDuckdbData(dom, payload(fiveRows, { reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 3 } }));
      assert.strictEqual(pickerCurrent(app), 'b', 'the pick must not be overwritten');
      assert.strictEqual(app.querySelectorAll('#csv-table tbody tr').length, 3);
    });

    /** Picks `name` in the open picker, like a user would. */
    function pickTable(dom: JSDOM, name: string): void {
      const app = dom.window.document.getElementById('app')!;
      openPickerPopup(app);
      Array.from(app.querySelectorAll<HTMLElement>('.table-picker-option'))
        .find((o) => o.querySelector('.picker-name')?.textContent === name)!
        .click();
    }
    const reloadMeta = { reload: { at: '2026-11-19T10:00:00.000Z' } };
    const rowCount = (dom: JSDOM) => dom.window.document.querySelectorAll('#csv-table tbody tr').length;

    it('follows the host when the shown table disappeared in the reload', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      pickTable(dom, 'b');
      sendDuckdbData(dom, payload(threeRows, { selectedTable: 'b' }));
      // The rebuild dropped 'b': the host falls back to 'a'.
      sendDuckdbData(dom, payload(fiveRows, { ...reloadMeta, tables: [{ name: 'a', type: 'table' }] }));
      const app = dom.window.document.getElementById('app')!;
      assert.strictEqual(pickerCurrent(app), 'a');
      assert.strictEqual(rowCount(dom), 5);
    });

    it('drops a slow reload for the old table that lands after a completed pick', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      pickTable(dom, 'b');
      sendDuckdbData(dom, payload(threeRows, { selectedTable: 'b' }));
      // The reload started on 'a' and only now arrives, though 'b' still exists.
      sendDuckdbData(dom, payload(fiveRows, { ...reloadMeta }));
      const app = dom.window.document.getElementById('app')!;
      assert.strictEqual(pickerCurrent(app), 'b', 'the user stays on the table they picked');
      assert.strictEqual(rowCount(dom), 3);
    });

    it('shows the host fallback when the picked table is gone, and keeps accepting reloads after it', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      pickTable(dom, 'b');
      // 'b' was dropped by a rebuild meanwhile: the host answers with 'a'.
      sendDuckdbData(dom, payload(threeRows, { selectedTable: 'a', tables: [{ name: 'a', type: 'table' }] }));
      const app = dom.window.document.getElementById('app')!;
      assert.strictEqual(pickerCurrent(app), 'a');
      sendDuckdbData(dom, payload(fiveRows, { ...reloadMeta, tables: [{ name: 'a', type: 'table' }] }));
      assert.strictEqual(rowCount(dom), 5, 'later reloads are not stuck behind the dropped pick');
    });

    it('still drops an older select reply that a newer pick superseded', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      pickTable(dom, 'b');
      sendDuckdbData(dom, payload(fiveRows, { selectedTable: 'a' }));
      const app = dom.window.document.getElementById('app')!;
      assert.strictEqual(rowCount(dom), 3, 'a reply for a table other than the pick is dropped');
      assert.strictEqual(pickerCurrent(app), 'b');
    });

    it('keeps keyboard focus on the refresh button across the reload it triggers', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      dom.window.document.querySelector<HTMLButtonElement>('.toolbar-button')!.focus();
      sendDuckdbData(dom, payload(fiveRows, { ...reloadMeta }));
      assert.strictEqual(
        dom.window.document.activeElement,
        dom.window.document.querySelector('.toolbar-button')
      );
    });

    it('does not rewrite an identical status, so the live region is not re-announced', () => {
      const { dom } = loadWebview();
      sendDuckdbData(dom, payload(threeRows));
      sendStatus(dom, { state: 'building' });
      const node = status(dom)!.firstChild;
      assert.ok(node);
      sendStatus(dom, { state: 'building' });
      sendStatus(dom, { state: 'building' });
      assert.strictEqual(status(dom)!.firstChild, node);
    });

    describe('order and cost of the requests a reload makes', () => {
      const types = (posted: unknown[]) => posted.map((m) => (m as { type: string }).type);
      const meta = { reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 3 } };

      it('asks for the filter before the statistics, so the filtered rows are not queued behind the scan', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        filterBoxes(dom)[1].value = 'Rome';
        const before = postedMessages.length;
        sendDuckdbData(dom, payload(fiveRows, meta));
        const after = types(postedMessages.slice(before));
        assert.deepStrictEqual(after, ['filter', 'get-stats']);
      });

      it('still asks for statistics once when there is no filter to re-apply', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        const before = postedMessages.length;
        sendDuckdbData(dom, payload(fiveRows, meta));
        assert.deepStrictEqual(types(postedMessages.slice(before)), ['get-stats']);
      });

      it('asks for statistics when the filters were dropped because the columns changed', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        filterBoxes(dom)[1].value = 'Rome';
        const before = postedMessages.length;
        sendDuckdbData(dom, payload([['1', 'Rome', 'x']], meta, ['id', 'city', 'extra']));
        assert.deepStrictEqual(types(postedMessages.slice(before)), ['get-stats']);
      });

      it('does not draw the unfiltered table while the re-applied filter is pending', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        filterBoxes(dom)[1].value = 'Rome';
        sendDuckdbData(dom, payload(fiveRows, meta));
        const rows = () => dom.window.document.querySelectorAll('#csv-table tbody tr').length;
        assert.strictEqual(rows(), 0, 'nothing is shown that the filter would hide');
        const seq = (filterRequests(postedMessages) as unknown as Array<{ seq: number }>).at(-1)!.seq;
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: { type: 'filter-data', payload: { seq, table: 'a', rows: [['1', 'Rome'], ['5', 'Rome']], matchCount: 2 } },
          })
        );
        assert.strictEqual(rows(), 2);
      });

      it('brings the table back when the re-applied filter text does not parse', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        filterBoxes(dom)[1].value = '>';
        sendDuckdbData(dom, payload(fiveRows, meta));
        const seq = (filterRequests(postedMessages) as unknown as Array<{ seq: number }>).at(-1)!.seq;
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: { type: 'filter-data', payload: { seq, table: 'a', errors: [{ column: 1, message: 'bad' }] } },
          })
        );
        assert.strictEqual(dom.window.document.querySelectorAll('#csv-table tbody tr').length, 5);
      });

      it('brings the table back when the re-applied filter fails', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        filterBoxes(dom)[1].value = 'Rome';
        sendDuckdbData(dom, payload(fiveRows, meta));
        const seq = (filterRequests(postedMessages) as unknown as Array<{ seq: number }>).at(-1)!.seq;
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: { type: 'filter-data', payload: { seq, table: 'a', failedReason: 'too big' } },
          })
        );
        assert.strictEqual(dom.window.document.querySelectorAll('#csv-table tbody tr').length, 5);
      });

      it('re-applies a sort, with no filter, before asking for statistics', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        dom.window.document.querySelectorAll<HTMLButtonElement>('button.col-sort')[1].click();
        const before = postedMessages.length;
        sendDuckdbData(dom, payload(fiveRows, meta));
        // The old view's request is released first (as for a filter that was sent), then re-applied.
        assert.deepStrictEqual(types(postedMessages.slice(before)), ['filter', 'filter', 'get-stats']);
        const request = postedMessages.at(-2) as { filters: unknown[]; sort?: unknown; table?: string };
        assert.deepStrictEqual(request.filters, []);
        assert.deepStrictEqual(request.sort, { column: 1, dir: 'asc' });
        assert.strictEqual(request.table, 'a');
        const th = dom.window.document.querySelectorAll('#csv-table thead tr:first-child th')[2];
        assert.strictEqual(th.getAttribute('aria-sort'), 'ascending', 'the new header shows the sort at once');
        assert.strictEqual(dom.window.document.querySelectorAll('#csv-table tbody tr').length, 0, 'unsorted rows are not drawn meanwhile');
      });

      it('keeps the re-applied filter, without the sort, when the sort fails after a reload', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        filterBoxes(dom)[1].value = 'Rome';
        dom.window.document.querySelectorAll<HTMLButtonElement>('button.col-sort')[0].click();
        sendDuckdbData(dom, payload(fiveRows, meta));
        const rows = () => dom.window.document.querySelectorAll('#csv-table tbody tr').length;
        const lastFilter = () => (filterRequests(postedMessages) as unknown as Array<{ seq: number; sort?: unknown }>).at(-1)!;
        const reapplied = lastFilter();
        assert.ok(reapplied.sort);
        const send = (p: Record<string, unknown>) =>
          dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'filter-data', payload: { table: 'a', ...p } } }));
        send({ seq: reapplied.seq, failedReason: 'Sorting timed out.' });
        const retry = lastFilter();
        assert.ok(retry.seq > reapplied.seq && !('sort' in retry));
        assert.strictEqual(rows(), 0, 'still nothing the filter would hide');
        send({ seq: retry.seq, rows: [['1', 'Rome'], ['5', 'Rome']], matchCount: 2 });
        assert.strictEqual(rows(), 2);
        assert.match(dom.window.document.querySelector('.stats-bar')?.textContent ?? '', /2 of 5 rows match — sort unavailable: Sorting timed out\./);
      });

      it('drops the sort when the columns changed', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, payload(threeRows));
        dom.window.document.querySelectorAll<HTMLButtonElement>('button.col-sort')[1].click();
        const before = postedMessages.length;
        sendDuckdbData(dom, payload([['1', 'Rome', 'x']], meta, ['id', 'city', 'extra']));
        assert.deepStrictEqual(types(postedMessages.slice(before)), ['filter', 'get-stats']);
        assert.ok(!('sort' in (postedMessages.at(-2) as object)), 'only the release of the old view');
        assert.strictEqual(dom.window.document.querySelector('#csv-table th[aria-sort]'), null);
      });
    });

    describe('scroll position after a reload with a filter', () => {
      const wrapper = (dom: JSDOM) => dom.window.document.querySelector<HTMLElement>('.scroll-wrapper')!;
      const lastFilterSeq = (posted: unknown[]) =>
        (filterRequests(posted) as unknown as Array<{ seq: number }>).at(-1)!.seq;
      const filterReply = (dom: JSDOM, seq: number, rest: Record<string, unknown>) =>
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', { data: { type: 'filter-data', payload: { seq, table: 'a', ...rest } } })
        );
      /** A filtered view scrolled to (120, 30), then a reload that re-applies the filter. */
      function reloadWithFilterScrolled() {
        const loaded = loadWebview();
        sendDuckdbData(loaded.dom, payload(threeRows));
        filterBoxes(loaded.dom)[1].value = 'Rome';
        wrapper(loaded.dom).scrollTop = 120;
        wrapper(loaded.dom).scrollLeft = 30;
        sendDuckdbData(loaded.dom, payload(fiveRows, { ...reloadMeta }));
        return loaded;
      }

      it('is restored when the re-applied filter answers', () => {
        const { dom, postedMessages } = reloadWithFilterScrolled();
        filterReply(dom, lastFilterSeq(postedMessages), { rows: [['1', 'Rome']], matchCount: 1 });
        assert.strictEqual(wrapper(dom).scrollTop, 120);
        assert.strictEqual(wrapper(dom).scrollLeft, 30);
      });

      it('is restored even when the re-applied filter fails', () => {
        const { dom, postedMessages } = reloadWithFilterScrolled();
        filterReply(dom, lastFilterSeq(postedMessages), { failedReason: 'too big' });
        assert.strictEqual(wrapper(dom).scrollTop, 120);
      });

      it('is restored even when the re-applied filter text is invalid', () => {
        const { dom, postedMessages } = reloadWithFilterScrolled();
        filterReply(dom, lastFilterSeq(postedMessages), { errors: [{ column: 1, message: 'bad' }] });
        assert.strictEqual(wrapper(dom).scrollTop, 120);
      });

      it('is not applied to a later filter the user changes', () => {
        const { dom, postedMessages } = reloadWithFilterScrolled();
        // The user edits the filter before the reload's own request is answered.
        filterBoxes(dom)[1].value = 'Paris';
        filterBoxes(dom)[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        filterReply(dom, lastFilterSeq(postedMessages), { rows: [['2', 'Paris']], matchCount: 1 });
        assert.strictEqual(wrapper(dom).scrollTop, 0);
      });
    });
  });

  describe('sql box', () => {
    function warehouse(extra: Partial<MultiTableData> = {}, selectedTable = 'a'): MultiTableParseOutcome {
      return {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'a', type: 'table' },
            { name: 'b', type: 'table' },
          ],
          selectedTable,
          data: {
            headers: ['id', 'city'],
            rows: [['1', 'Rome'], ['2', 'Paris']],
            rowCount: 2,
            columnCount: 2,
          },
          capabilities: { refresh: true, query: true },
          querySuggestion: `select * from "${selectedTable}" limit 5`,
          ...extra,
        },
      };
    }
    const doc = (dom: JSDOM) => dom.window.document;
    const sqlButton = (dom: JSDOM) => doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!;
    const panel = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.query-panel')!;
    const queryInput = (dom: JSDOM) => doc(dom).querySelector<HTMLTextAreaElement>('.query-input')!;
    const runButton = (dom: JSDOM) => doc(dom).querySelector<HTMLButtonElement>('.query-run')!;
    const queryStatus = (dom: JSDOM) => doc(dom).querySelector('.query-status')?.textContent;
    const queryMessage = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.query-message')!;
    const chip = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.result-chip');
    const closeChip = (dom: JSDOM) => doc(dom).querySelector<HTMLButtonElement>('.result-chip-close')!;
    const cellText = (dom: JSDOM) => doc(dom).querySelector('#csv-table tbody td:not(.row-num)')?.textContent;
    const filterBoxIn = (dom: JSDOM, scope: string) => doc(dom).querySelector<HTMLInputElement>(`${scope} input.col-filter`)!;
    const runQueries = (posted: unknown[]) =>
      posted.filter((m) => (m as { type: string }).type === 'run-query') as Array<{ seq: number; sql: string }>;
    const sentOf = (posted: unknown[], type: string) =>
      posted.filter((m) => (m as { type: string }).type === type) as Array<Record<string, unknown>>;
    const countOf = (posted: unknown[], type: string) => sentOf(posted, type).length;
    const sendQueryData = (dom: JSDOM, payload: Record<string, unknown>) =>
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'query-data', payload } }));
    /** An answer with a result the host keeps as a table (`result` = the run's seq), unless `rest` says otherwise. */
    const resultOk = (seq: number, data: Partial<ParsedTable> = {}, rest: Record<string, unknown> = {}) => ({
      seq,
      data: { headers: ['n'], rows: [['1'], ['2'], ['3']], rowCount: 3, columnCount: 1, ...data },
      truncated: false,
      elapsedMs: 42,
      result: seq,
      materializedRows: 3,
      ...rest,
    });
    const ctrlEnter = (dom: JSDOM, target: Element) =>
      target.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
      );
    const type = (dom: JSDOM, text: string) => {
      queryInput(dom).value = text;
      queryInput(dom).dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    const reloadMeta = { reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 2 } };
    const pickTable = (dom: JSDOM, name: string) => {
      const app = doc(dom).getElementById('app')!;
      openPickerPopup(app);
      Array.from(app.querySelectorAll<HTMLElement>('.table-picker-option'))
        .find((o) => o.querySelector('.picker-name')?.textContent === name)!
        .click();
    };

    /** The page with the panel open. */
    function inPanel(extra: Partial<MultiTableData> = {}) {
      const loaded = loadWebview();
      sendDuckdbData(loaded.dom, warehouse(extra));
      sqlButton(loaded.dom).click();
      return loaded;
    }
    /** Runs the suggestion and answers it: a result is on screen, as a table the host keeps. */
    function withResult(data: Partial<ParsedTable> = {}, rest: Record<string, unknown> = {}) {
      const loaded = inPanel();
      runButton(loaded.dom).click();
      const seq = runQueries(loaded.postedMessages).at(-1)!.seq;
      sendQueryData(loaded.dom, resultOk(seq, data, rest));
      return { ...loaded, seq };
    }

    describe('the panel', () => {
      it('has a button only when the host can run queries, and no Table | SQL switch', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, warehouse({ capabilities: { refresh: true } }));
        assert.strictEqual(doc(dom).querySelector('.sql-toggle'), null);
        assert.strictEqual(doc(dom).querySelector('.query-panel'), null);
        sendDuckdbData(dom, warehouse());
        assert.ok(sqlButton(dom));
        assert.strictEqual(doc(dom).querySelector('.mode-toggle'), null);
        assert.strictEqual(doc(dom).querySelector('.mode-button'), null);
      });

      it('starts closed: the box exists but is hidden, and the button says so', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, warehouse());
        assert.strictEqual(sqlButton(dom).getAttribute('aria-expanded'), 'false');
        assert.strictEqual(sqlButton(dom).getAttribute('aria-controls'), panel(dom).id);
        assert.strictEqual(panel(dom).hidden, true);
      });

      it('opens beside the table, which and whose picker stay where they are', () => {
        const { dom, postedMessages } = inPanel();
        assert.strictEqual(sqlButton(dom).getAttribute('aria-expanded'), 'true');
        assert.strictEqual(panel(dom).hidden, false);
        assert.strictEqual(queryInput(dom).value, 'select * from "a" limit 5');
        assert.strictEqual(doc(dom).activeElement, queryInput(dom), 'the box is ready to type in');
        assert.ok(doc(dom).querySelector('#csv-table'), 'the table is still there');
        assert.ok(doc(dom).querySelector('.table-picker-trigger'), 'so is the picker');
        assert.strictEqual(chip(dom), null);
        assert.strictEqual(runQueries(postedMessages).length, 0, 'opening runs nothing');
      });

      it('opening and closing leaves the table, its filters and scroll alone, and returns focus to the button', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, warehouse());
        const box = filterBoxIn(dom, '.table-area');
        box.value = 'Rome';
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        const table = doc(dom).querySelector('#csv-table');
        const filtersBefore = countOf(postedMessages, 'filter');
        sqlButton(dom).click();
        sqlButton(dom).click();
        assert.strictEqual(panel(dom).hidden, true);
        assert.strictEqual(doc(dom).querySelector('#csv-table'), table, 'the same table element');
        assert.strictEqual(filterBoxIn(dom, '.table-area').value, 'Rome');
        assert.strictEqual(countOf(postedMessages, 'filter'), filtersBefore, 'nothing was re-sent');
        assert.strictEqual(doc(dom).activeElement, sqlButton(dom));
      });

      it('follows the table being viewed until the user edits the box, then keeps their text', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, warehouse());
        sqlButton(dom).click();
        assert.strictEqual(queryInput(dom).value, 'select * from "a" limit 5');

        // On another table, the untouched box offers that table's suggestion.
        sendDuckdbData(dom, warehouse({}, 'b'));
        assert.strictEqual(queryInput(dom).value, 'select * from "b" limit 5');

        // Once edited, the text is theirs, whatever table is shown later.
        type(dom, 'select count(*) from b');
        sendDuckdbData(dom, warehouse({}, 'a'));
        assert.strictEqual(queryInput(dom).value, 'select count(*) from b');
      });

      it('keeps a box the user emptied empty, instead of refilling the suggestion', () => {
        const { dom } = inPanel();
        type(dom, '');
        sendDuckdbData(dom, warehouse({}, 'b'));
        assert.strictEqual(queryInput(dom).value, '');
      });

      it('keeps the panel open and the text through a table switch', () => {
        const { dom } = inPanel();
        type(dom, 'select 7');
        sendDuckdbData(dom, warehouse({}, 'b'));
        assert.strictEqual(panel(dom).hidden, false);
        assert.strictEqual(sqlButton(dom).getAttribute('aria-expanded'), 'true');
        assert.strictEqual(queryInput(dom).value, 'select 7');
      });

      it('falls back to a plain table when the host can no longer query (e.g. the file became empty)', () => {
        const { dom } = withResult();
        assert.ok(chip(dom));
        sendDuckdbData(dom, warehouse({ capabilities: { refresh: true, query: false }, ...reloadMeta }));
        assert.strictEqual(doc(dom).querySelector('.query-panel'), null);
        assert.strictEqual(doc(dom).querySelector('.sql-toggle'), null);
        assert.strictEqual(chip(dom), null);
        assert.strictEqual(cellText(dom), '1');
      });
    });

    describe('running', () => {
      it('runs the text with the Run button and with Ctrl+Enter, numbering each request', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        type(dom, 'SELECT 2');
        ctrlEnter(dom, queryInput(dom));
        const sent = runQueries(postedMessages);
        assert.deepStrictEqual(sent.map((q) => q.sql), ['select * from "a" limit 5', 'SELECT 2']);
        assert.ok(sent[1].seq > sent[0].seq);
        assert.strictEqual(queryStatus(dom), 'Running…');
      });

      it('does not run an empty query', () => {
        const { dom, postedMessages } = inPanel({ querySuggestion: undefined });
        assert.strictEqual(queryInput(dom).value, '');
        assert.strictEqual(runButton(dom).disabled, true);
        ctrlEnter(dom, queryInput(dom));
        assert.strictEqual(runQueries(postedMessages).length, 0);
      });

      it('keeps the box, its focus and the table while the query runs', () => {
        const { dom } = inPanel();
        runButton(dom).click();
        assert.ok(doc(dom).querySelector('#csv-table'), 'the table stays until the answer');
        assert.strictEqual(chip(dom), null);
      });

      it('ignores a reply that a newer run overtook', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        runButton(dom).click();
        const [first, second] = runQueries(postedMessages);
        sendQueryData(dom, resultOk(first.seq, { rows: [['old']], rowCount: 1 }));
        assert.strictEqual(chip(dom), null, 'the older answer is not shown');
        assert.strictEqual(cellText(dom), '1', 'the table is still there');
        assert.strictEqual(queryStatus(dom), 'Running…');
        sendQueryData(dom, resultOk(second.seq, { rows: [['new']], rowCount: 1 }));
        assert.strictEqual(cellText(dom), 'new');
      });
    });

    describe('cancelling a run', () => {
      const cancelButton = (dom: JSDOM) => doc(dom).querySelector<HTMLButtonElement>('.query-cancel')!;

      it('shows Cancel only while a run is in flight', () => {
        const { dom, postedMessages } = inPanel();
        assert.strictEqual(cancelButton(dom).hidden, true);
        runButton(dom).click();
        assert.strictEqual(cancelButton(dom).hidden, false);
        sendQueryData(dom, resultOk(runQueries(postedMessages)[0].seq));
        assert.strictEqual(cancelButton(dom).hidden, true);
      });

      it('tells the host which run to stop, and stops waiting for it at once', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        const { seq } = runQueries(postedMessages)[0];
        cancelButton(dom).click();
        assert.deepStrictEqual(sentOf(postedMessages, 'cancel-query'), [{ type: 'cancel-query', seq }]);
        // A run that finished anyway must not leave its table on the host.
        assert.deepStrictEqual(sentOf(postedMessages, 'close-result'), [{ type: 'close-result', seq }]);
        assert.strictEqual(queryStatus(dom), 'Cancelled');
        assert.strictEqual(cancelButton(dom).hidden, true);
        // The answer that still comes (the rows, or the host's "cancelled") is not applied.
        sendQueryData(dom, resultOk(seq, { rows: [['late']], rowCount: 1 }));
        assert.strictEqual(chip(dom), null);
        assert.strictEqual(cellText(dom), '1', 'the table stays');
        assert.strictEqual(queryStatus(dom), 'Cancelled');
      });

      it('keeps the result that was on screen, and runs the next query normally', () => {
        const { dom, postedMessages, seq: shown } = withResult({ rows: [['shown']], rowCount: 1 });
        type(dom, 'select 2');
        runButton(dom).click();
        const cancelled = runQueries(postedMessages).at(-1)!.seq;
        cancelButton(dom).click();
        assert.ok(chip(dom), 'the previous result stays');
        assert.strictEqual(cellText(dom), 'shown');
        const closed = sentOf(postedMessages, 'close-result').map((m) => m.seq);
        assert.deepStrictEqual(closed, [cancelled], 'only the cancelled run is closed; the shown result is still wanted');
        assert.ok(!closed.includes(shown));

        runButton(dom).click();
        const next = runQueries(postedMessages).at(-1)!;
        sendQueryData(dom, resultOk(next.seq, { rows: [['next']], rowCount: 1 }));
        assert.strictEqual(cellText(dom), 'next');
      });

      it('returns focus to the box when the button it was on goes away', () => {
        const { dom } = inPanel();
        runButton(dom).click();
        cancelButton(dom).focus();
        cancelButton(dom).click();
        assert.strictEqual(doc(dom).activeElement, queryInput(dom));
      });

      it('shows a cancellation by the host as cancelled, not as a failure', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        const { seq } = runQueries(postedMessages)[0];
        sendQueryData(dom, { seq, error: 'The query was cancelled.', cancelled: true });
        assert.strictEqual(queryStatus(dom), 'Cancelled');
        assert.strictEqual(doc(dom).querySelector('.query-status')!.classList.contains('error'), false);
        assert.strictEqual(queryMessage(dom).hidden, true);
        assert.strictEqual(cancelButton(dom).hidden, true);
      });

      it('cancels the run when the result is closed with ✕ while it runs', () => {
        const { dom, postedMessages, seq: shown } = withResult();
        type(dom, 'select 2');
        runButton(dom).click();
        const run = runQueries(postedMessages).at(-1)!.seq;
        closeChip(dom).click();
        assert.deepStrictEqual(sentOf(postedMessages, 'cancel-query'), [{ type: 'cancel-query', seq: run }]);
        assert.deepStrictEqual(sentOf(postedMessages, 'close-result').map((m) => m.seq), [shown, run]);
        assert.strictEqual(cancelButton(dom).hidden, true);
      });

      it('cancels the run when another table is shown', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        const { seq } = runQueries(postedMessages)[0];
        pickTable(dom, 'b');
        sendDuckdbData(dom, warehouse({}, 'b'));
        assert.deepStrictEqual(sentOf(postedMessages, 'cancel-query'), [{ type: 'cancel-query', seq }]);
        assert.strictEqual(cancelButton(dom).hidden, true);
      });

      it('keeps Cancel (and its focus) through a refresh while the run goes on', () => {
        const { dom } = withResult();
        runButton(dom).click();
        cancelButton(dom).focus();
        sendDuckdbData(dom, warehouse(reloadMeta));
        assert.strictEqual(cancelButton(dom).hidden, false);
        assert.strictEqual(doc(dom).activeElement, cancelButton(dom));
        assert.strictEqual(queryStatus(dom), 'Running…');
      });
    });

    describe('a run that gets no answer', () => {
      /** The page with the panel open and the webview's timers under the test's control. */
      function withTimers() {
        const loaded = inPanel();
        const timers = new Map<number, () => void>();
        let nextId = 1;
        const win = loaded.dom.window as unknown as {
          setTimeout: (fn: () => void, ms?: number) => number;
          clearTimeout: (id: number) => void;
        };
        const delays = new Map<number, number | undefined>();
        win.setTimeout = (fn, ms) => {
          timers.set(nextId, fn);
          delays.set(nextId, ms);
          return nextId++;
        };
        win.clearTimeout = (id) => {
          timers.delete(id);
        };
        const fire = () => {
          const pending = Array.from(timers.values());
          timers.clear();
          pending.forEach((fn) => fn());
        };
        return { ...loaded, fire, pending: () => timers.size, delays: () => Array.from(delays.values()) };
      }

      it('says it is still running after a long wait, without giving up on the answer', () => {
        const { dom, postedMessages, fire, delays } = withTimers();
        runButton(dom).click();
        assert.ok(delays().includes(40000));
        fire();
        assert.strictEqual(queryStatus(dom), 'Still running — no answer after 40 s');
        assert.strictEqual(doc(dom).querySelector<HTMLButtonElement>('.query-cancel')!.hidden, false);
        // A late answer is still applied.
        sendQueryData(dom, resultOk(runQueries(postedMessages)[0].seq));
        assert.ok(chip(dom));
        assert.strictEqual(queryStatus(dom), '3 rows · 42 ms');
      });

      it('stops the notice timer when the answer comes, or the run is cancelled', () => {
        const answered = withTimers();
        runButton(answered.dom).click();
        sendQueryData(answered.dom, resultOk(runQueries(answered.postedMessages)[0].seq));
        assert.strictEqual(answered.pending(), 0);

        const cancelled = withTimers();
        runButton(cancelled.dom).click();
        doc(cancelled.dom).querySelector<HTMLButtonElement>('.query-cancel')!.click();
        assert.strictEqual(cancelled.pending(), 0);
        assert.strictEqual(queryStatus(cancelled.dom), 'Cancelled');
      });

      it('restarts the wait for a newer run', () => {
        const { dom, fire, pending } = withTimers();
        runButton(dom).click();
        type(dom, 'select 2');
        runButton(dom).click(); // replaces the first run's timer with its own
        assert.strictEqual(pending(), 1);
        fire();
        assert.strictEqual(queryStatus(dom), 'Still running — no answer after 40 s');
      });
    });

    describe('a result', () => {
      it('replaces the grid under a "Result of query" chip, with the picker and the box still there', () => {
        const { dom } = withResult();
        assert.strictEqual(chip(dom)?.querySelector('.result-chip-label')?.textContent, 'Result of query');
        assert.strictEqual(doc(dom).querySelectorAll('#csv-table').length, 1, 'one grid: the result replaced the table');
        assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody tr').length, 3);
        assert.strictEqual(doc(dom).querySelector('.stats-bar')?.textContent, '3 rows × 1 column');
        assert.ok(doc(dom).querySelector('.table-picker-trigger'));
        assert.ok(queryInput(dom));
        assert.strictEqual(queryStatus(dom), '3 rows · 42 ms');
        assert.strictEqual(queryMessage(dom).hidden, true);
      });

      it('does not move focus out of the box when it arrives', () => {
        const { dom, postedMessages } = inPanel();
        queryInput(dom).focus();
        ctrlEnter(dom, queryInput(dom));
        sendQueryData(dom, resultOk(runQueries(postedMessages)[0].seq));
        assert.strictEqual(doc(dom).activeElement, queryInput(dom));
      });

      it('says when the query returned more rows than are shown', () => {
        const { dom } = withResult({}, { result: undefined, truncated: true });
        assert.match(doc(dom).querySelector('.stats-bar')?.textContent ?? '', /returned more — showing the first 3 rows/);
        assert.strictEqual(queryStatus(dom), '3+ rows · 42 ms');
      });

      it('treats cell text as text, never markup', () => {
        const { dom } = withResult({ rows: [['<img src=x onerror=alert(1)>']], rowCount: 1 });
        assert.strictEqual(doc(dom).querySelector('img'), null);
        assert.strictEqual(cellText(dom), '<img src=x onerror=alert(1)>');
      });

      it('does not decorate it with the table\'s column descriptions', () => {
        const loaded = loadWebview();
        sendDuckdbData(loaded.dom, warehouse({ columnDescriptions: { id: 'Primary key.' } }));
        assert.strictEqual(doc(loaded.dom).querySelectorAll('th.has-description').length, 1);
        sqlButton(loaded.dom).click();
        runButton(loaded.dom).click();
        sendQueryData(loaded.dom, resultOk(runQueries(loaded.postedMessages)[0].seq, { headers: ['id'], rows: [['1']], rowCount: 1 }));
        assert.ok(chip(loaded.dom));
        assert.strictEqual(doc(loaded.dom).querySelectorAll('th.has-description').length, 0);
      });
    });

    describe('what is not a result', () => {
      it('shows an error under the box, keeps the box and the table, and fails the status', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        sendQueryData(dom, { seq: runQueries(postedMessages)[0].seq, error: 'Catalog Error: Table "x" does not exist' });
        assert.strictEqual(queryMessage(dom).hidden, false);
        assert.strictEqual(queryMessage(dom).textContent, 'Catalog Error: Table "x" does not exist');
        assert.strictEqual(queryMessage(dom).getAttribute('role'), 'alert');
        assert.ok(queryMessage(dom).classList.contains('error'));
        assert.strictEqual(queryStatus(dom), 'Failed');
        assert.strictEqual(queryInput(dom).value, 'select * from "a" limit 5');
        assert.strictEqual(chip(dom), null);
        assert.strictEqual(cellText(dom), '1', 'the table is still there');
      });

      it('keeps the previous result when a later run fails, and clears the message on the next success', () => {
        const { dom, postedMessages } = withResult({ rows: [['kept']], rowCount: 1 });
        runButton(dom).click();
        sendQueryData(dom, { seq: runQueries(postedMessages).at(-1)!.seq, error: 'Parser Error: nope' });
        assert.strictEqual(cellText(dom), 'kept');
        assert.ok(chip(dom));
        assert.strictEqual(queryMessage(dom).textContent, 'Parser Error: nope');
        runButton(dom).click();
        sendQueryData(dom, resultOk(runQueries(postedMessages).at(-1)!.seq, { rows: [['fresh']], rowCount: 1 }));
        assert.strictEqual(cellText(dom), 'fresh');
        assert.strictEqual(queryMessage(dom).hidden, true);
      });

      it('explains a statement that returned no columns, under the box, and leaves the grid', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        sendQueryData(dom, resultOk(runQueries(postedMessages)[0].seq, { headers: [], rows: [], rowCount: 0, columnCount: 0 }, { result: undefined }));
        assert.strictEqual(queryMessage(dom).textContent, 'The statement ran and returned no columns.');
        assert.ok(!queryMessage(dom).classList.contains('error'));
        assert.strictEqual(chip(dom), null);
        assert.strictEqual(cellText(dom), '1');
        assert.strictEqual(queryStatus(dom), 'Done · 42 ms');
      });
    });

    describe('going back to the table', () => {
      it('the ✕ restores the table with its filter and its scroll, and tells the host to drop the result', () => {
        const { dom, postedMessages } = loadWebview();
        sendDuckdbData(dom, warehouse());
        const box = filterBoxIn(dom, '.table-area');
        box.value = 'Rome';
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        doc(dom).querySelector<HTMLElement>('.scroll-wrapper')!.scrollTop = 33;
        sqlButton(dom).click();
        runButton(dom).click();
        const seq = runQueries(postedMessages)[0].seq;
        sendQueryData(dom, resultOk(seq));
        assert.deepStrictEqual(sentOf(postedMessages, 'filter').at(-1)!.filters, [], 'leaving the table releases its filter on the host');

        closeChip(dom).click();

        assert.strictEqual(chip(dom), null);
        assert.ok(doc(dom).querySelector('#csv-table .filter-row'), 'the table is back (its rows wait for the filter\'s answer)');
        assert.strictEqual(filterBoxIn(dom, '.table-area').value, 'Rome');
        assert.deepStrictEqual(sentOf(postedMessages, 'filter').at(-1)!.filters, [{ column: 0, text: 'Rome' }]);
        // The scroll comes back with the filter's rows, like after a refresh.
        const refilter = sentOf(postedMessages, 'filter').at(-1)!;
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: { type: 'filter-data', payload: { seq: refilter.seq, table: 'a', rows: [['1', 'Rome']], matchCount: 1 } },
          })
        );
        assert.strictEqual(doc(dom).querySelector<HTMLElement>('.scroll-wrapper')!.scrollTop, 33);
        assert.deepStrictEqual(sentOf(postedMessages, 'close-result'), [{ type: 'close-result', seq }]);
        assert.strictEqual(queryInput(dom).value, 'select * from "a" limit 5', 'the box keeps its text');
        assert.strictEqual(panel(dom).hidden, false);
        assert.strictEqual(queryStatus(dom), '');
        assert.strictEqual(doc(dom).activeElement, doc(dom).querySelector('.scroll-wrapper'));
      });

      it('has an accessible name for the ✕', () => {
        const { dom } = withResult();
        assert.match(closeChip(dom).getAttribute('aria-label') ?? '', /Close the result/);
      });

      it('a result without a table has nothing to tell the host', () => {
        const { dom, postedMessages } = withResult({}, { result: undefined });
        closeChip(dom).click();
        assert.strictEqual(countOf(postedMessages, 'close-result'), 0);
        assert.strictEqual(chip(dom), null);
      });

      it('forgets a run still in flight, so its answer cannot bring a result back', () => {
        const { dom, postedMessages, seq } = withResult();
        runButton(dom).click();
        const second = runQueries(postedMessages).at(-1)!.seq;
        closeChip(dom).click();
        assert.deepStrictEqual(
          sentOf(postedMessages, 'close-result').map((m) => m.seq),
          [seq, second],
          'the shown result and the one the run will make'
        );
        sendQueryData(dom, resultOk(second, { rows: [['late']], rowCount: 1 }));
        assert.strictEqual(chip(dom), null);
        assert.strictEqual(cellText(dom), '1');
      });

      it('is what a pick of another table does: the table replaces the result, which is not re-run', () => {
        const { dom, postedMessages } = withResult();
        pickTable(dom, 'b');
        sendDuckdbData(dom, warehouse({}, 'b'));
        assert.strictEqual(chip(dom), null);
        assert.strictEqual(cellText(dom), '1');
        const sentBefore = runQueries(postedMessages).length;
        sendDuckdbData(dom, warehouse({ ...reloadMeta }, 'b'));
        assert.strictEqual(runQueries(postedMessages).length, sentBefore, 'nothing left to re-run');
      });

      it('is what the host choosing a table does (dbt Preview Model, the same table, show-table)', () => {
        const first = withResult();
        sendDuckdbData(first.dom, warehouse({ hostSelected: true }, 'b'));
        assert.strictEqual(chip(first.dom), null);
        assert.strictEqual(pickerCurrent(doc(first.dom).getElementById('app')!), 'b');

        const second = withResult();
        second.dom.window.dispatchEvent(new second.dom.window.MessageEvent('message', { data: { type: 'show-table' } }));
        assert.strictEqual(chip(second.dom), null);
        assert.ok(doc(second.dom).querySelector('#csv-table'));
        // With nothing to give way, a no-op.
        second.dom.window.dispatchEvent(new second.dom.window.MessageEvent('message', { data: { type: 'show-table' } }));
        assert.ok(doc(second.dom).querySelector('#csv-table'));
      });

      it('show-table during a first run in flight keeps the table (and its filter), and the late answer is ignored', () => {
        const { dom, postedMessages } = inPanel();
        const box = filterBoxIn(dom, '.table-area');
        box.value = 'Rome';
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        runButton(dom).click();
        const run = runQueries(postedMessages).at(-1)!.seq;
        const table = doc(dom).querySelector('#csv-table');

        dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'show-table' } }));
        assert.strictEqual(doc(dom).querySelector('#csv-table'), table, 'the table is not redrawn (its filter stays)');
        assert.strictEqual(filterBoxIn(dom, '.table-area').value, 'Rome');
        assert.deepStrictEqual(sentOf(postedMessages, 'close-result').map((m) => m.seq), [run], 'the run\'s result is closed on the host');

        sendQueryData(dom, resultOk(run, { rows: [['late']], rowCount: 1 }));
        assert.strictEqual(chip(dom), null, 'the answer must not cover the table');
      });

      it('shows the refreshed table when the file was refreshed while the result was on screen', () => {
        const { dom } = withResult();
        sendDuckdbData(
          dom,
          warehouse({ ...reloadMeta, data: { headers: ['id', 'city'], rows: [['9', 'Oslo']], rowCount: 1, columnCount: 2 } })
        );
        closeChip(dom).click();
        assert.strictEqual(cellText(dom), '9');
      });
    });

    describe('when the file is refreshed', () => {
      it('keeps the result on screen and re-runs the query behind it, not unsent edits', () => {
        const { dom, postedMessages } = withResult();
        const grid = doc(dom).querySelector('#csv-table');
        type(dom, 'SELECT 99 -- not run yet');

        sendDuckdbData(dom, warehouse({ ...reloadMeta }));

        const sent = runQueries(postedMessages);
        assert.strictEqual(sent.length, 2);
        assert.strictEqual(sent[1].sql, 'select * from "a" limit 5', 'the query behind the result, not the unsent edit');
        assert.strictEqual(queryInput(dom).value, 'SELECT 99 -- not run yet');
        assert.ok(chip(dom), 'still the result');
        assert.strictEqual(doc(dom).querySelector('#csv-table'), grid, 'the old result stays as it is until the new one arrives');
        assert.strictEqual(queryStatus(dom), 'Running…');
        sendQueryData(dom, resultOk(sent[1].seq, { rows: [['9']], rowCount: 1 }));
        assert.strictEqual(cellText(dom), '9');
      });

      it('puts the result\'s filter and scroll back on the new answer', () => {
        const { dom, postedMessages } = withResult();
        const box = filterBoxIn(dom, '.table-area');
        box.value = '>1';
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        assert.strictEqual(filterBoxIn(dom, '.table-area').value, '>1', 'kept while the re-run is pending');

        const second = runQueries(postedMessages)[1].seq;
        sendQueryData(dom, resultOk(second, { rows: [['5'], ['6']], rowCount: 2 }));
        assert.strictEqual(filterBoxIn(dom, '.table-area').value, '>1');
        const filter = sentOf(postedMessages, 'filter').at(-1)!;
        assert.strictEqual(filter.result, second, 'asked of the new result');
        assert.deepStrictEqual(filter.filters, [{ column: 0, text: '>1' }]);
      });

      it('keeps the scroll of the result through the refresh and the new answer', () => {
        const { dom, postedMessages } = withResult();
        const wrapper = () => doc(dom).querySelector<HTMLElement>('.scroll-wrapper')!;
        wrapper().scrollTop = 120;
        wrapper().scrollLeft = 30;
        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        assert.strictEqual(wrapper().scrollTop, 120);
        sendQueryData(dom, resultOk(runQueries(postedMessages)[1].seq, { rows: [['9']], rowCount: 1 }));
        assert.strictEqual(wrapper().scrollTop, 120);
        assert.strictEqual(wrapper().scrollLeft, 30);
      });

      it('keeps focus, caret and scroll in the box through a refresh', () => {
        const { dom } = withResult();
        const before = queryInput(dom);
        before.focus();
        before.setSelectionRange(3, 7);
        before.scrollTop = 11;

        sendDuckdbData(dom, warehouse({ ...reloadMeta }));

        const after = queryInput(dom);
        assert.notStrictEqual(after, before, 'the page is rebuilt');
        assert.strictEqual(doc(dom).activeElement, after, 'typing can go on');
        assert.deepStrictEqual([after.selectionStart, after.selectionEnd], [3, 7]);
        assert.strictEqual(after.scrollTop, 11);
      });

      it('does not move focus into the box on a refresh when the user was elsewhere', () => {
        const { dom } = inPanel();
        (doc(dom).activeElement as HTMLElement).blur();
        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        assert.notStrictEqual(doc(dom).activeElement, queryInput(dom));
      });

      it('does not start a second run on top of a running one, but runs once more after its answer', () => {
        const { dom, postedMessages } = withResult();
        runButton(dom).click();
        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        assert.strictEqual(runQueries(postedMessages).length, 2, 'refreshes during a run add no runs');

        sendQueryData(dom, resultOk(runQueries(postedMessages)[1].seq));
        const sent = runQueries(postedMessages);
        assert.strictEqual(sent.length, 3, 'one re-run for all of them, after the answer');
        assert.strictEqual(sent[2].sql, sent[1].sql);
        assert.ok(chip(dom), 'the answer that did arrive is shown meanwhile');
      });

      it('a manual run cancels a pending re-run', () => {
        const { dom, postedMessages } = withResult();
        runButton(dom).click();
        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        runButton(dom).click();
        sendQueryData(dom, resultOk(runQueries(postedMessages)[2].seq));
        assert.strictEqual(runQueries(postedMessages).length, 3, 'no extra run after the manual one answered');
      });

      it('runs nothing when no result is on screen, and nothing after the result was closed', () => {
        const { dom, postedMessages } = inPanel();
        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        assert.strictEqual(runQueries(postedMessages).length, 0);
        assert.ok(queryInput(dom), 'the panel is still there after the refresh');

        const withOne = withResult();
        closeChip(withOne.dom).click();
        const before = runQueries(withOne.postedMessages).length;
        sendDuckdbData(withOne.dom, warehouse({ ...reloadMeta }));
        assert.strictEqual(runQueries(withOne.postedMessages).length, before);
      });

      it('does not re-run a query whose run failed (the result on screen came from another one)', () => {
        const { dom, postedMessages } = withResult();
        type(dom, 'SELECT nope');
        runButton(dom).click();
        sendQueryData(dom, { seq: runQueries(postedMessages).at(-1)!.seq, error: 'Binder Error' });
        sendDuckdbData(dom, warehouse({ ...reloadMeta }));
        const sent = runQueries(postedMessages);
        assert.strictEqual(sent.at(-1)!.sql, 'select * from "a" limit 5', 'the SQL behind the result on screen');
      });
    });

    describe('a result served as a table by the host', () => {
      const intStats = { columns: [{ type: 'integer', nullCount: 0, distinctCount: 3, min: '1', max: '3', mean: 2, nativeType: 'BIGINT' }] };
      const sendStats = (dom: JSDOM, payload: Record<string, unknown>) =>
        dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'stats-data', payload } }));
      const sendFilterData = (dom: JSDOM, payload: Record<string, unknown>) =>
        dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'filter-data', payload } }));
      const last = (posted: unknown[], type: string) =>
        posted.filter((m) => (m as { type: string }).type === type).at(-1) as Record<string, unknown>;

      const withServedResult = (rest: Record<string, unknown> = {}, data: Partial<ParsedTable> = {}) => withResult(data, rest);

      it('gets the filter row, and asks for statistics by result, never by table', () => {
        const { dom, postedMessages, seq } = withServedResult();
        assert.strictEqual(doc(dom).querySelectorAll('.table-area input.col-filter').length, 1);
        assert.strictEqual(doc(dom).querySelectorAll('.table-area thead tr').length, 2);
        const request = last(postedMessages, 'get-stats');
        assert.strictEqual(request.result, seq);
        assert.ok(!('table' in request), 'a result has no table name');
      });

      it('draws the profile strip and the type badge from the statistics answer', () => {
        const { dom, postedMessages, seq } = withServedResult();
        sendStats(dom, { result: seq, seq: last(postedMessages, 'get-stats').seq, stats: intStats });
        const strip = doc(dom).querySelector('.table-area button.col-profile');
        assert.ok(strip, 'the strip is attached');
        assert.match(doc(dom).querySelector('.table-area .type-badge')?.getAttribute('aria-label') ?? '', /integer · BIGINT/);
      });

      it('drops statistics and filter answers that belong to another result or to a table', () => {
        const { dom, postedMessages, seq } = withServedResult();
        const statsSeq = last(postedMessages, 'get-stats').seq;
        sendStats(dom, { result: seq + 1, seq: statsSeq, stats: intStats });
        sendStats(dom, { table: 'a', seq: statsSeq, stats: intStats });
        assert.strictEqual(doc(dom).querySelector('.table-area button.col-profile'), null);

        const box = doc(dom).querySelector<HTMLInputElement>('.table-area input.col-filter')!;
        box.value = '>1';
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        const filter = last(postedMessages, 'filter');
        assert.strictEqual(filter.result, seq);
        assert.ok(!('table' in filter));
        const rows = [['2'], ['3']];
        sendFilterData(dom, { seq: filter.seq, result: seq + 1, rows, matchCount: 2 });
        assert.strictEqual(doc(dom).querySelectorAll('.table-area tbody tr').length, 3, 'a stale result address is ignored');
        sendFilterData(dom, { seq: filter.seq, result: seq, rows, matchCount: 2 });
        assert.strictEqual(doc(dom).querySelectorAll('.table-area tbody tr').length, 2);
        assert.strictEqual(doc(dom).querySelector('.table-area .stats-bar')?.textContent, '2 of 3 rows match');
      });

      it('says when a failed answer is because the result is gone', () => {
        const { dom, postedMessages, seq } = withServedResult();
        const box = doc(dom).querySelector<HTMLInputElement>('.table-area input.col-filter')!;
        box.value = '>1';
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        sendFilterData(dom, {
          seq: last(postedMessages, 'filter').seq,
          result: seq,
          failedReason: 'This result is no longer available; run the query again.',
        });
        assert.match(doc(dom).querySelector('.table-area .stats-bar')?.textContent ?? '', /no longer available/);
        assert.strictEqual(doc(dom).querySelectorAll('.table-area tbody tr').length, 3, 'the rows stay');
      });

      it('says the statistics and filters cover the first N rows when the query had more', () => {
        const { dom } = withServedResult({ capped: true, truncated: true, materializedRows: 100000 }, { totalRowCount: 100000 });
        const bar = doc(dom).querySelector('.table-area .stats-bar')?.textContent ?? '';
        assert.match(bar, /the query returned more than 100,000 rows — statistics and filters cover the first 100,000; showing 3/);
        assert.strictEqual(queryStatus(dom), '3+ rows · 42 ms');
      });

      it('has no note about a cap when the whole result is held', () => {
        const { dom } = withServedResult();
        assert.strictEqual(doc(dom).querySelector('.table-area .stats-bar')?.textContent, '3 rows × 1 column');
      });

      it('explains a result without a table: rows only, no filter boxes', () => {
        const { dom, postedMessages } = inPanel();
        runButton(dom).click();
        sendQueryData(dom, resultOk(runQueries(postedMessages)[0].seq, {}, { result: undefined }));
        assert.strictEqual(doc(dom).querySelectorAll('.table-area input.col-filter').length, 0);
        assert.strictEqual(doc(dom).querySelectorAll('.table-area button.col-sort').length, 0, 'nor sort buttons');
        assert.strictEqual(doc(dom).querySelector('.table-area .stats-status')?.textContent, 'Statistics and filters are not available for this result.');
      });

      it('sorts a result the host keeps as a table, addressing it by its result', () => {
        const { dom, postedMessages, seq } = withServedResult();
        doc(dom).querySelector<HTMLButtonElement>('.table-area button.col-sort')!.click();
        const request = last(postedMessages, 'filter');
        assert.strictEqual(request.result, seq);
        assert.deepStrictEqual(request.sort, { column: 0, dir: 'asc' });
        const rows = [['3'], ['2'], ['1']];
        sendFilterData(dom, { seq: request.seq, result: seq, rows, matchCount: 3 });
        assert.deepStrictEqual(
          Array.from(doc(dom).querySelectorAll('.table-area tbody tr td:not(.row-num)')).map((td) => td.textContent),
          ['3', '2', '1']
        );
      });
    });

  });

  describe('sql box for a single-table source (CSV, Parquet)', () => {
    const doc = (dom: JSDOM) => dom.window.document;
    const rows = [['1', 'Rome'], ['2', 'Paris']];
    function csvWithSql(extra: Record<string, unknown> = {}): CsvParseOutcome {
      return {
        success: true,
        errors: [],
        data: { headers: ['id', 'city'], rows, rowCount: 2, columnCount: 2 },
        capabilities: { query: true },
        querySuggestion: 'select * from "sales-2024" limit 5',
        queryNote: 'Types are detected by DuckDB.',
        ...extra,
      } as CsvParseOutcome;
    }
    const posted = (messages: unknown[], type: string) =>
      messages.filter((m) => (m as { type: string }).type === type) as Array<Record<string, unknown>>;
    const sendQueryData = (dom: JSDOM, payload: Record<string, unknown>) =>
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'query-data', payload } }));
    const filterBox = (dom: JSDOM) => doc(dom).querySelector<HTMLInputElement>('.table-area input.col-filter')!;

    it('offers nothing without the capability', () => {
      const { dom } = loadWebview();
      sendCsvData(dom, { success: true, errors: [], data: { headers: ['a'], rows: [['1']], rowCount: 1, columnCount: 1 } });
      assert.strictEqual(doc(dom).querySelector('.sql-toggle'), null);
      assert.strictEqual(doc(dom).querySelector('.query-panel'), null);
      assert.ok(doc(dom).querySelector('#csv-table'));
    });

    it('has the SQL button and a closed panel, with the table in the grid area and no picker', () => {
      const { dom } = loadWebview();
      sendCsvData(dom, csvWithSql());
      assert.ok(doc(dom).querySelector('.table-toolbar .sql-toggle'));
      assert.strictEqual(doc(dom).querySelector('.table-picker-trigger'), null, 'one table: nothing to pick');
      assert.strictEqual(doc(dom).querySelector<HTMLElement>('.query-panel')!.hidden, true);
      assert.strictEqual(doc(dom).querySelectorAll('.table-area #csv-table tbody tr').length, 2);
      assert.strictEqual(doc(dom).querySelector('.reload-status'), null, 'a CSV has no refresh');
    });

    it('opens on the file\'s view, as the host wrote it, and shows the host\'s note under the box', () => {
      const { dom } = loadWebview();
      sendCsvData(dom, csvWithSql());
      doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      assert.strictEqual(doc(dom).querySelector<HTMLTextAreaElement>('.query-input')!.value, 'select * from "sales-2024" limit 5');
      assert.strictEqual(doc(dom).querySelector('.query-note')?.textContent, 'Types are detected by DuckDB.');
    });

    it('shows no note when the host has none (Parquet)', () => {
      const { dom } = loadWebview();
      sendCsvData(dom, csvWithSql({ queryNote: undefined }));
      assert.strictEqual(doc(dom).querySelector('.query-note'), null);
    });

    it('asks for the table\'s statistics with no table name, as before', () => {
      const { dom, postedMessages } = loadWebview();
      sendCsvData(dom, csvWithSql());
      const request = posted(postedMessages, 'get-stats').at(-1)!;
      assert.ok(!('table' in request) && !('result' in request));
    });

    it('runs a query, shows its result as a table, and ✕ brings the table back with its filter', () => {
      const { dom, postedMessages } = loadWebview();
      sendCsvData(dom, csvWithSql());
      filterBox(dom).value = 'Ro';
      filterBox(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const tableFilter = posted(postedMessages, 'filter').at(-1)!;
      assert.ok(!('table' in tableFilter) && !('result' in tableFilter), 'the file\'s own filter carries no address');

      doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      doc(dom).querySelector<HTMLButtonElement>('.query-run')!.click();
      const run = posted(postedMessages, 'run-query').at(-1) as { seq: number; sql: string };
      assert.strictEqual(run.sql, 'select * from "sales-2024" limit 5');
      sendQueryData(dom, {
        seq: run.seq, result: run.seq, materializedRows: 1, truncated: false, elapsedMs: 5,
        data: { headers: ['n'], rows: [['7']], rowCount: 1, columnCount: 1 },
      });
      assert.ok(doc(dom).querySelector('.result-chip'));
      assert.strictEqual(posted(postedMessages, 'get-stats').at(-1)!.result, run.seq);
      assert.strictEqual(doc(dom).querySelectorAll('.table-area input.col-filter').length, 1);

      doc(dom).querySelector<HTMLButtonElement>('.result-chip-close')!.click();
      assert.strictEqual(doc(dom).querySelector('.result-chip'), null);
      assert.strictEqual(filterBox(dom).value, 'Ro');
      assert.deepStrictEqual(posted(postedMessages, 'close-result'), [{ type: 'close-result', seq: run.seq }]);
      assert.deepStrictEqual(posted(postedMessages, 'filter').at(-1)!.filters, [{ column: 0, text: 'Ro' }]);
    });

    it('keeps an error under the box and the table in place', () => {
      const { dom, postedMessages } = loadWebview();
      sendCsvData(dom, csvWithSql());
      doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      doc(dom).querySelector<HTMLButtonElement>('.query-run')!.click();
      const run = posted(postedMessages, 'run-query').at(-1) as { seq: number };
      sendQueryData(dom, { seq: run.seq, error: 'Could not read the file with DuckDB 2.0.0: nope' });
      assert.match(doc(dom).querySelector('.query-message')?.textContent ?? '', /Could not read the file/);
      assert.strictEqual(doc(dom).querySelectorAll('.table-area #csv-table tbody tr').length, 2);
    });
  });

  describe('dbt awareness', () => {
    function payload(extra: Partial<MultiTableData> = {}, selectedTable = 'a'): MultiTableParseOutcome {
      return {
        success: true,
        errors: [],
        data: {
          tables: [
            { name: 'a', type: 'table' },
            { name: 'b', type: 'table' },
            { name: 'c', type: 'table' },
          ],
          selectedTable,
          data: {
            headers: ['id', 'Status', 'plain'],
            rows: [['1', 'new', 'x']],
            rowCount: 1,
            columnCount: 3,
          },
          capabilities: { refresh: true, query: true },
          ...extra,
        },
      };
    }
    const doc = (dom: JSDOM) => dom.window.document;
    const headerTh = (dom: JSDOM, name: string) =>
      Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table thead tr:first-child th')).find(
        (th) => th.querySelector('.col-name')?.textContent === name
      )!;

    describe('column descriptions', () => {
      const descriptions = { id: 'Primary key of the order.', STATUS: 'new | paid' };

      it('puts them in the header tooltip (matching column names ignoring case) and marks the header', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload({ columnDescriptions: descriptions }));
        assert.strictEqual(headerTh(dom, 'id').title, 'id\nPrimary key of the order.');
        assert.strictEqual(headerTh(dom, 'Status').title, 'Status\nnew | paid');
        assert.ok(headerTh(dom, 'id').classList.contains('has-description'));
        assert.strictEqual(headerTh(dom, 'plain').title, 'plain');
        assert.ok(!headerTh(dom, 'plain').classList.contains('has-description'));
      });

      it('leaves the header text itself untouched', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload({ columnDescriptions: descriptions }));
        assert.strictEqual(headerTh(dom, 'id').querySelector('.col-name')?.textContent, 'id');
      });

      it('shows the description in the detail card', () => {
        const { dom } = loadWebview();
        replyStats = {
          columns: [
            { type: 'integer', nullCount: 0, distinctCount: 1, min: '1', max: '1', mean: 1 },
            { type: 'text', nullCount: 0, distinctCount: 1 },
            { type: 'text', nullCount: 0, distinctCount: 1 },
          ],
        };
        sendDuckdbData(dom, payload({ columnDescriptions: descriptions }));
        const strips = doc(dom).querySelectorAll<HTMLButtonElement>('button.col-profile');
        assert.strictEqual(strips.length, 3);
        strips[0].click();
        assert.strictEqual(doc(dom).querySelector('.stats-card .card-description')?.textContent, 'Primary key of the order.');
        strips[2].click();
        assert.strictEqual(doc(dom).querySelector('.stats-card .card-description'), null, 'no description, no paragraph');
      });

      it('treats the text as text, never markup', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload({ columnDescriptions: { id: '<img src=x onerror=alert(1)>' } }));
        assert.strictEqual(doc(dom).querySelector('#csv-table img'), null);
        assert.strictEqual(headerTh(dom, 'id').title, 'id\n<img src=x onerror=alert(1)>');
      });

      it('shows none for a table without descriptions', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload());
        assert.strictEqual(doc(dom).querySelectorAll('th.has-description').length, 0);
      });

    });

    describe('a table chosen by the host (Preview Model)', () => {
      const pick = (dom: JSDOM, name: string) => {
        const app = doc(dom).getElementById('app')!;
        openPickerPopup(app);
        Array.from(app.querySelectorAll<HTMLElement>('.table-picker-option'))
          .find((o) => o.querySelector('.picker-name')?.textContent === name)!
          .click();
      };
      const shown = (dom: JSDOM) => pickerCurrent(doc(dom).getElementById('app')!);

      it('is shown even though it differs from the last pick still in flight, which then counts as stale', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload());
        pick(dom, 'b'); // the user's pick is on its way...
        sendDuckdbData(dom, payload({ hostSelected: true }, 'c')); // ...when the command pushes c
        assert.strictEqual(shown(dom), 'c');
        sendDuckdbData(dom, payload({}, 'b')); // the reply to the pick arrives late
        assert.strictEqual(shown(dom), 'c', 'the late reply must not undo the host choice');
      });

      it('is shown when the user had picked another table before, and later replies for that one are stale', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload());
        pick(dom, 'b');
        sendDuckdbData(dom, payload({}, 'b'));
        sendDuckdbData(dom, payload({ hostSelected: true }, 'a'));
        assert.strictEqual(shown(dom), 'a');
      });

      it('does not change how an ordinary stale reply is dropped', () => {
        const { dom } = loadWebview();
        sendDuckdbData(dom, payload());
        pick(dom, 'b');
        sendDuckdbData(dom, payload({}, 'a')); // not host-selected, not the pick
        assert.strictEqual(shown(dom), 'b');
      });
    });
  });

  describe('table picker', () => {
    const tableData = { headers: ['id'], rows: [['1']], rowCount: 1, columnCount: 1 };

    function sendTables(
      dom: JSDOM,
      tables: TableRef[],
      selectedTable = tables[0].name
    ): HTMLElement {
      sendDuckdbData(dom, { success: true, errors: [], data: { tables, selectedTable, data: tableData } });
      return dom.window.document.getElementById('app')!;
    }

    const mixed: TableRef[] = [
      { name: 'raw_invoices', type: 'table' },
      { name: 'stg_invoice', type: 'view' },
      { name: 'stg_payment', type: 'view' },
    ];

    it('toggles aria-expanded and the popup when the trigger is clicked', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      const trigger = pickerTrigger(app)!;
      assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false');
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);

      trigger.click();
      assert.strictEqual(trigger.getAttribute('aria-expanded'), 'true');
      assert.ok(app.querySelector('.table-picker-popup'));

      trigger.click();
      assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false');
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);
    });

    it('groups tables and views with counts only when both kinds exist', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      openPickerPopup(app);
      assert.deepStrictEqual(
        Array.from(app.querySelectorAll('.table-picker-group')).map((g) => g.textContent),
        ['Tables (1)', 'Views (2)']
      );
      assert.deepStrictEqual(listedNames(app), ['raw_invoices', 'stg_invoice', 'stg_payment']);
    });

    it('lists a source with only tables (e.g. XLSX sheets) flat, without group headers', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, [
        { name: 'Sheet1', type: 'table' },
        { name: 'Sheet2', type: 'table' },
      ]);
      openPickerPopup(app);
      assert.strictEqual(app.querySelector('.table-picker-group'), null);
      assert.deepStrictEqual(listedNames(app), ['Sheet1', 'Sheet2']);
    });

    describe('tables in several schemas', () => {
      const warehouse: TableRef[] = [
        { name: 'raw_events', type: 'table', approxRows: 2 },
        { name: 'main_marts.orders', type: 'table', schema: 'main_marts', table: 'orders', approxRows: 1500 },
        { name: 'main_staging.orders', type: 'table', schema: 'main_staging', table: 'orders', approxRows: 3 },
        { name: 'main_staging.stg_events', type: 'view', schema: 'main_staging', table: 'stg_events' },
      ];
      const groupTexts = (app: HTMLElement) =>
        Array.from(app.querySelectorAll('.table-picker-group')).map((g) => g.textContent);

      it('groups by schema with counts (main first) and shows the short table name', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, warehouse);
        openPickerPopup(app);
        assert.deepStrictEqual(groupTexts(app), ['main (1)', 'main_marts (1)', 'main_staging (2)']);
        assert.deepStrictEqual(listedNames(app), ['raw_events', 'orders', 'orders', 'stg_events']);
      });

      it('picks the table by its qualified name, so same-named tables stay apart', () => {
        const { dom, postedMessages } = loadWebview();
        const app = sendTables(dom, warehouse);
        openPickerPopup(app);
        app.querySelectorAll<HTMLElement>('.table-picker-option')[2].click();
        assert.deepStrictEqual(postedMessages.filter((m) => (m as { type: string }).type === 'select-table'), [
          { type: 'select-table', table: 'main_staging.orders' },
        ]);
      });

      it('shows the qualified name on the trigger', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, warehouse, 'main_marts.orders');
        assert.strictEqual(pickerCurrent(app), 'main_marts.orders');
      });

      it('searches the schema part too', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, warehouse);
        const popup = openPickerPopup(app);
        typeInPicker(dom, popup, 'staging');
        assert.deepStrictEqual(groupTexts(app), ['main_staging (2)']);
        assert.deepStrictEqual(listedNames(app), ['orders', 'stg_events']);
      });

      it('finds the main tables under the "main" header by that name', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, warehouse);
        const popup = openPickerPopup(app);
        typeInPicker(dom, popup, 'main.');
        assert.deepStrictEqual(groupTexts(app), ['main (1)']);
        assert.deepStrictEqual(listedNames(app), ['raw_events']);
        typeInPicker(dom, popup, 'main.raw');
        assert.deepStrictEqual(listedNames(app), ['raw_events']);
        typeInPicker(dom, popup, 'raw_ev');
        assert.deepStrictEqual(listedNames(app), ['raw_events'], 'the plain name still works');
      });

      it('shows the plain name of a main table whose id is quoted, and picks it by that id', () => {
        const { dom, postedMessages } = loadWebview();
        const app = sendTables(dom, [
          { name: 'other', type: 'table' },
          { name: '"a.b"', type: 'table', table: 'a.b' },
          { name: 'a.b', type: 'table', schema: 'a', table: 'b' },
        ]);
        openPickerPopup(app);
        assert.deepStrictEqual(listedNames(app), ['other', 'a.b', 'b']);
        app.querySelectorAll<HTMLElement>('.table-picker-option')[1].click();
        assert.deepStrictEqual(postedMessages.at(-1), { type: 'select-table', table: '"a.b"' });
      });

      it('searches a quoted id by its plain names, and labels the trigger with them', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, [
          { name: '"a.b"', type: 'table', table: 'a.b' },
          { name: 'marts."c.d"', type: 'table', schema: 'marts', table: 'c.d' },
        ]);
        assert.strictEqual(pickerCurrent(app), 'a.b');
        const popup = openPickerPopup(app);
        typeInPicker(dom, popup, 'main.a');
        assert.deepStrictEqual(listedNames(app), ['a.b']);
        typeInPicker(dom, popup, 'marts.c');
        assert.deepStrictEqual(listedNames(app), ['c.d']);
      });

      it('keeps the quoted id on the trigger when the plain name would name two tables', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, [
          { name: '"a.b"', type: 'table', table: 'a.b' },
          { name: 'a.b', type: 'table', schema: 'a', table: 'b' },
        ]);
        assert.strictEqual(pickerCurrent(app), '"a.b"');
      });

      it('lists a single non-main schema flat, with qualified names', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, [
          { name: 'staging.a', type: 'table', schema: 'staging', table: 'a' },
          { name: 'staging.b', type: 'table', schema: 'staging', table: 'b' },
        ]);
        openPickerPopup(app);
        assert.strictEqual(app.querySelector('.table-picker-group'), null);
        assert.deepStrictEqual(listedNames(app), ['staging.a', 'staging.b']);
      });
    });

    describe('row-count hints', () => {
      it('shows an approximate count for tables that have one, and none for views', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, [
          { name: 'small', type: 'table', approxRows: 3 },
          { name: 'big', type: 'table', approxRows: 1500 },
          { name: 'v', type: 'view' },
        ]);
        openPickerPopup(app);
        const options = Array.from(app.querySelectorAll('.table-picker-option'));
        const meta = options.map((o) => o.querySelector('.picker-meta')?.textContent ?? null);
        assert.strictEqual(meta[0], '~3');
        assert.match(meta[1] ?? '', /^~1[.,]5/);
        assert.strictEqual(meta[2], null);
        assert.strictEqual(options[0].getAttribute('title'), 'small · about 3 rows');
        assert.strictEqual(options[2].getAttribute('title'), 'v');
      });

      it('says "1 row", not "1 rows"', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, [{ name: 'one', type: 'table', approxRows: 1 }]);
        openPickerPopup(app);
        assert.strictEqual(app.querySelector('.table-picker-option')?.getAttribute('title'), 'one · about 1 row');
      });

      it('leaves sources without estimates (SQLite, Excel) untouched', () => {
        const { dom } = loadWebview();
        const app = sendTables(dom, mixed);
        openPickerPopup(app);
        assert.strictEqual(app.querySelector('.picker-meta'), null);
      });
    });

    it('filters case-insensitively, updates group counts and highlights the match', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      const popup = openPickerPopup(app);

      typeInPicker(dom, popup, 'STG_');
      assert.deepStrictEqual(listedNames(app), ['stg_invoice', 'stg_payment']);
      assert.deepStrictEqual(
        Array.from(app.querySelectorAll('.table-picker-group')).map((g) => g.textContent),
        ['Views (2)']
      );
      assert.strictEqual(app.querySelector('.table-picker-option mark')?.textContent, 'stg_');

      typeInPicker(dom, popup, 'nothing like this');
      assert.deepStrictEqual(listedNames(app), []);
      assert.match(app.querySelector('.table-picker-empty')?.textContent ?? '', /no matching tables/i);
    });

    it('filters non-ASCII names case-insensitively', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, [
        { name: 'Überweisung', type: 'table' },
        { name: 'orders', type: 'table' },
      ]);
      const popup = openPickerPopup(app);
      typeInPicker(dom, popup, 'ü');
      assert.deepStrictEqual(listedNames(app), ['Überweisung']);
    });

    it('moves with ArrowDown and picks with Enter, posting select-table', () => {
      const { dom, postedMessages } = loadWebview();
      const app = sendTables(dom, mixed);
      const popup = openPickerPopup(app);
      const search = pickerSearch(popup);

      // Opens on the current table (raw_invoices); one ArrowDown lands on stg_invoice.
      pickerKey(dom, search, 'ArrowDown');
      const activeId = search.getAttribute('aria-activedescendant');
      assert.strictEqual(
        popup.querySelector('.table-picker-option.active')?.id,
        activeId
      );
      pickerKey(dom, search, 'Enter');

      assert.deepStrictEqual(postedMessages[postedMessages.length - 1], {
        type: 'select-table',
        table: 'stg_invoice',
      });
      assert.strictEqual(app.querySelector('.table-picker-popup'), null, 'picking closes the popup');
      assert.strictEqual(pickerCurrent(app), 'stg_invoice');
    });

    it('posts nothing when the already-selected table is picked', () => {
      const { dom, postedMessages } = loadWebview();
      const app = sendTables(dom, mixed);
      const before = postedMessages.length;
      pickTable(app, 'raw_invoices');
      assert.strictEqual(postedMessages.length, before);
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);
    });

    it('closes on Escape without posting, returning focus to the trigger', () => {
      const { dom, postedMessages } = loadWebview();
      const app = sendTables(dom, mixed);
      const before = postedMessages.length;
      const popup = openPickerPopup(app);
      const event = pickerKey(dom, pickerSearch(popup), 'Escape');

      assert.ok(event.defaultPrevented);
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);
      assert.strictEqual(postedMessages.length, before);
      assert.strictEqual(dom.window.document.activeElement, pickerTrigger(app));
    });

    it('closes when the user presses outside the picker', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      openPickerPopup(app);
      app.querySelector('table')!.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);
    });

    it('opens with ArrowDown on the trigger', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      pickerKey(dom, pickerTrigger(app)!, 'ArrowDown');
      assert.ok(app.querySelector('.table-picker-popup'));
    });

    it('exposes each group to assistive tech as a labelled role=group', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      openPickerPopup(app);
      const groups = Array.from(app.querySelectorAll('[role="group"]'));
      assert.deepStrictEqual(groups.map((g) => g.getAttribute('aria-label')), ['Tables (1)', 'Views (2)']);
      assert.deepStrictEqual(
        groups.map((g) => g.querySelectorAll('[role="option"]').length),
        [1, 2]
      );
    });

    it('ignores Enter while an IME composition is open', () => {
      const { dom, postedMessages } = loadWebview();
      const app = sendTables(dom, mixed);
      const popup = openPickerPopup(app);
      const before = postedMessages.length;
      pickerSearch(popup).dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
      );
      assert.strictEqual(postedMessages.length, before);
      assert.ok(app.querySelector('.table-picker-popup'), 'the popup stays open');
    });

    it('closes on Tab and leaves focus on the trigger', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      const popup = openPickerPopup(app);
      pickerKey(dom, pickerSearch(popup), 'Tab');
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);
      assert.strictEqual(dom.window.document.activeElement, pickerTrigger(app));
    });

    it('moves focus to the new trigger when the reply re-renders while focus is in the picker', () => {
      const { dom } = loadWebview();
      const app = sendTables(dom, mixed);
      pickTable(app, 'stg_invoice');
      assert.strictEqual(dom.window.document.activeElement, pickerTrigger(app));

      // The host's reply replaces the whole picker; focus must follow it.
      const oldTrigger = pickerTrigger(app);
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: { tables: mixed, selectedTable: 'stg_invoice', data: tableData },
      });
      assert.notStrictEqual(pickerTrigger(app), oldTrigger, 'the picker was re-rendered');
      assert.strictEqual(dom.window.document.activeElement, pickerTrigger(app));

      // Same when the user has already reopened it and is typing in the search box.
      openPickerPopup(app);
      pickerSearch(app.querySelector('.table-picker-popup') as HTMLElement).focus();
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: { tables: mixed, selectedTable: 'stg_invoice', data: tableData },
      });
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);
      assert.strictEqual(dom.window.document.activeElement, pickerTrigger(app));
    });

    it('is not rendered for single-table sources', () => {
      const { dom } = loadWebview();
      sendCsvData(dom, {
        success: true,
        errors: [],
        data: { headers: ['a'], rows: [['1']], rowCount: 1, columnCount: 1 },
      });
      assert.strictEqual(pickerTrigger(dom.window.document.getElementById('app')!), null);
    });

    it('renders hostile names as inert text, including the match highlight', () => {
      const { dom } = loadWebview();
      const payload = '<img src=x onerror=alert(1)>';
      const app = sendTables(dom, [{ name: payload, type: 'view' }]);
      const popup = openPickerPopup(app);
      typeInPicker(dom, popup, 'img');
      assert.strictEqual(app.querySelector('img'), null);
      assert.strictEqual(app.querySelector('.table-picker-option mark')?.textContent, 'img');
      assert.deepStrictEqual(listedNames(app), [payload]);
    });
  });
});

describe('webview main.js statistics', () => {
  afterEach(closeWebviews);

  const twoColumnStats: TableStats = {
    columns: [
      {
        type: 'integer',
        nullCount: 0,
        distinctCount: 2,
        min: '1',
        max: '2',
        mean: 1.5,
        histogram: { lo: 1, hi: 2, counts: [1, 2] },
      },
      { type: 'text', nullCount: 1, distinctCount: 1, min: 'a', max: 'a' },
    ],
  };

  /** Rows as the host posts them, plus the stats the host will answer `get-stats` with. */
  interface TableFixture extends ParsedTable {
    stats?: TableStats;
  }

  function table(overrides: Partial<TableFixture> = {}): TableFixture {
    return {
      headers: ['n', 'label'],
      rows: [
        ['1', 'a'],
        ['2', ''],
      ],
      rowCount: 2,
      columnCount: 2,
      stats: twoColumnStats,
      ...overrides,
    };
  }

  /** A table whose columns are exactly `columns`, with `rows` (default 4) data rows. */
  function tableOf(columns: ColumnStats[], headers?: string[], rows = 4): TableFixture {
    return {
      headers: headers ?? columns.map((_, i) => `c${i}`),
      rows: Array.from({ length: rows }, () => columns.map(() => 'x')),
      rowCount: rows,
      columnCount: columns.length,
      stats: { columns },
    };
  }

  /** Splits a fixture into the row message (no stats -- rows never carry them) and the stats the host will serve. */
  function splitFixture(fixture: TableFixture): ParsedTable {
    replyStats = fixture.stats;
    const rows: TableFixture = { ...fixture };
    delete rows.stats;
    return rows;
  }

  function send(dom: JSDOM, data: TableFixture): void {
    sendCsvData(dom, { success: true, errors: [], data: splitFixture(data) });
  }

  function sendMulti(dom: JSDOM, selectedTable: string, data: TableFixture, tables = [selectedTable]): void {
    sendSqliteData(dom, {
      success: true,
      errors: [],
      data: {
        tables: tables.map((name) => ({ name, type: 'table' as const })),
        selectedTable,
        data: splitFixture(data),
      },
    });
  }

  const doc = (dom: JSDOM) => dom.window.document;
  const cardOf = (dom: JSDOM): HTMLElement | null => doc(dom).getElementById('stats-card');
  const tableEl = (dom: JSDOM): HTMLElement | null => doc(dom).getElementById('csv-table');
  /** Which kind a strip's badge shows (the badge carries it as `data-kind`; its icon has no text). */
  const badgeKind = (strip: Element): string | null | undefined =>
    strip.querySelector('.type-badge')?.getAttribute('data-kind');
  const profile = (dom: JSDOM, col: number): HTMLButtonElement | null =>
    doc(dom).querySelector(`#csv-table thead button.col-profile[data-col="${col}"]`);
  const text = (node: Element | null | undefined): string | null | undefined => node?.textContent;

  function press(dom: JSDOM, key: string, target?: EventTarget): void {
    (target ?? doc(dom)).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true }));
  }

  function pointerDownOutside(dom: JSDOM): void {
    doc(dom).body.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
  }

  describe('always-on statistics', () => {
    const getStats = (postedMessages: unknown[]) =>
      postedMessages.filter((m) => (m as { type: string }).type === 'get-stats');

    /** A `get-stats` answer the test delivers by hand, when it wants control over timing. */
    function deliver(dom: JSDOM, payload: unknown): void {
      // Answers the newest request, like a host would, unless the test names a seq itself.
      const answer =
        typeof payload === 'object' && payload !== null && !('seq' in payload)
          ? { ...payload, seq: lastStatsRequestSeq }
          : payload;
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'stats-data', payload: answer } }));
    }

    const strips = (dom: JSDOM) => doc(dom).querySelectorAll('#csv-table thead button.col-profile');

    it('renders no mode control and no overview panel', () => {
      const { dom } = loadWebview();
      send(dom, table());
      assert.strictEqual(doc(dom).querySelector('.stats-mode'), null);
      assert.strictEqual(doc(dom).querySelector('.stats-mode-btn'), null);
      assert.strictEqual(doc(dom).getElementById('stats-panel'), null);
    });

    it('shows a profile strip in every header without any click, leaving the stats bar text unchanged', () => {
      const { dom } = loadWebview();
      send(dom, table());
      assert.strictEqual(text(doc(dom).querySelector('.stats-bar')), '2 rows × 2 columns');
      assert.strictEqual(strips(dom).length, 2);
    });

    it('requests stats as soon as a table renders, naming no table for CSV/Parquet', () => {
      const { dom, postedMessages } = loadWebview();
      send(dom, table());
      assert.deepStrictEqual(postedMessages, [{ type: 'ready' }, { type: 'get-stats', seq: 1 }]);
    });

    it('names the selected table for a multi-table source', () => {
      const { dom, postedMessages } = loadWebview();
      sendMulti(dom, 'orders', table(), ['customers', 'orders']);
      assert.deepStrictEqual(getStats(postedMessages), [{ type: 'get-stats', seq: 1, table: 'orders' }]);
      assert.strictEqual(strips(dom).length, 2);
    });

    it('asks again for each newly shown table', () => {
      const { dom, postedMessages } = loadWebview();
      sendMulti(dom, 'a', table(), ['a', 'b']);
      sendMulti(dom, 'b', table(), ['a', 'b']);
      assert.deepStrictEqual(getStats(postedMessages), [
        { type: 'get-stats', seq: 1, table: 'a' },
        { type: 'get-stats', seq: 2, table: 'b' },
      ]);
    });

    it('ignores a legacy saved Off mode and never writes webview state', () => {
      const { dom, savedStates } = loadWebview({ statsMode: 'off' });
      send(dom, table());
      assert.strictEqual(strips(dom).length, 2);
      assert.deepStrictEqual(savedStates, []);
    });

    describe('while the answer is pending', () => {
      it('says so and has no strips yet', () => {
        const { dom } = loadWebview(undefined, () => undefined);
        send(dom, table());
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), 'Computing…');
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null);
        assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody tr').length, 2, 'the rows never wait for stats');
      });

      it('fills in the strips when the answer arrives, without re-rendering the table', () => {
        const { dom } = loadWebview(undefined, () => undefined);
        send(dom, table());
        const before = tableEl(dom);
        deliver(dom, { stats: twoColumnStats });

        assert.strictEqual(tableEl(dom), before);
        assert.strictEqual(strips(dom).length, 2);
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), '');
      });
    });

    describe('answers that do not belong', () => {
      it("drops an answer for a table that is no longer shown, and accepts the current table's", () => {
        const { dom } = loadWebview(undefined, () => undefined);
        sendMulti(dom, 'a', table(), ['a', 'b']);
        sendMulti(dom, 'b', table(), ['a', 'b']);

        deliver(dom, { table: 'a', stats: twoColumnStats });
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null, 'the stale answer must be ignored');
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), 'Computing…');

        deliver(dom, { table: 'b', stats: twoColumnStats });
        assert.strictEqual(doc(dom).querySelectorAll('.col-profile').length, 2);
      });

      it("drops a slower answer for the same table's previous view (a refresh re-rendered it meanwhile)", () => {
        const { dom, postedMessages } = loadWebview(undefined, () => undefined);
        sendMulti(dom, 'a', table(), ['a', 'b']);
        const oldSeq = (postedMessages.filter((m) => (m as { type: string }).type === 'get-stats').at(-1) as { seq: number }).seq;
        sendMulti(dom, 'a', table(), ['a', 'b']); // the reload's render of the same table
        const newSeq = (postedMessages.filter((m) => (m as { type: string }).type === 'get-stats').at(-1) as { seq: number }).seq;
        assert.notStrictEqual(newSeq, oldSeq);

        deliver(dom, { table: 'a', seq: oldSeq, stats: twoColumnStats });
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null, 'pre-refresh numbers must not land on the new view');
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), 'Computing…');

        deliver(dom, { table: 'a', seq: newSeq, stats: twoColumnStats });
        assert.strictEqual(doc(dom).querySelectorAll('.col-profile').length, 2);
      });

      it('drops an answer that carries no seq at all', () => {
        const { dom } = loadWebview(undefined, () => undefined);
        send(dom, table());
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', { data: { type: 'stats-data', payload: { stats: twoColumnStats } } })
        );
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null);
      });

      it('numbers requests so that no two share a seq, across tables', () => {
        const { dom, postedMessages } = loadWebview(undefined, () => undefined);
        sendMulti(dom, 'a', table(), ['a', 'b']);
        sendMulti(dom, 'b', table(), ['a', 'b']);
        const seqs = postedMessages
          .filter((m) => (m as { type: string }).type === 'get-stats')
          .map((m) => (m as { seq: number }).seq);
        assert.strictEqual(new Set(seqs).size, seqs.length);
      });

      it('ignores an answer that arrives before any table is shown', () => {
        const { dom } = loadWebview();
        deliver(dom, { stats: twoColumnStats });
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null);
      });

      it('ignores a duplicate answer once one has been applied', () => {
        const { dom } = loadWebview();
        send(dom, table());
        deliver(dom, { stats: { columns: [] } });
        assert.strictEqual(doc(dom).querySelectorAll('.col-profile').length, 2);
      });

      it('ignores an empty payload', () => {
        const { dom } = loadWebview(undefined, () => undefined);
        send(dom, table());
        deliver(dom, undefined);
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), 'Computing…');
      });
    });

    describe('when the stats are skipped', () => {
      it("shows the host's reason in the status, with no strips", () => {
        const { dom } = loadWebview();
        send(dom, table({ stats: { columns: [], skippedReason: 'Table is too large.' } }));
        const status = doc(dom).querySelector('.stats-status');
        assert.strictEqual(text(status), 'Table is too large.');
        assert.strictEqual(status?.getAttribute('title'), 'Table is too large.');
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null);
        assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody tr').length, 2);
      });

      it('clears the reason once a later table has stats', () => {
        const { dom } = loadWebview();
        send(dom, table({ stats: { columns: [], skippedReason: 'Table is too large.' } }));
        send(dom, table());
        const status = doc(dom).querySelector('.stats-status');
        assert.strictEqual(text(status), '');
        assert.strictEqual(status?.hasAttribute('title'), false);
        assert.strictEqual(strips(dom).length, 2);
      });
    });

    describe('when the stats cannot be had', () => {
      it('says so, shows no strips, and keeps the table', () => {
        const { dom } = loadWebview();
        send(dom, table({ stats: undefined })); // the host answers a failure with no stats
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), 'Statistics unavailable for this table');
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null);
        assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody tr').length, 2);
      });

      it('treats a column count that does not match the headers as a failure', () => {
        const { dom } = loadWebview();
        send(dom, table({ stats: { columns: [twoColumnStats.columns[0]] } }));
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), 'Statistics unavailable for this table');
        assert.strictEqual(doc(dom).querySelector('.col-profile'), null);
      });

      it('tries again the next time the table is rendered', () => {
        const { dom, postedMessages } = loadWebview();
        send(dom, table({ stats: undefined }));
        send(dom, table());
        assert.strictEqual(getStats(postedMessages).length, 2);
        assert.strictEqual(text(doc(dom).querySelector('.stats-status')), '');
        assert.strictEqual(strips(dom).length, 2);
      });
    });
  });

  describe('type icons', () => {
    const badge = (strip: Element) => strip.querySelector<HTMLElement>('.type-badge')!;

    it('draws every kind as its own SVG icon, with no text in the badge', () => {
      const { dom } = loadWebview();
      const kinds = ['integer', 'float', 'boolean', 'date', 'text', 'mixed', 'other', 'empty'] as const;
      send(dom, tableOf(kinds.map((type) => ({ type, nullCount: 0, distinctCount: 1 }))));
      const shapes = kinds.map((_, i) => {
        const b = badge(profile(dom, i)!);
        assert.strictEqual(b.textContent, '', 'the icon is not a text glyph');
        const svg = b.querySelector('svg.type-icon');
        assert.ok(svg, `${kinds[i]} has an icon`);
        assert.strictEqual(svg.getAttribute('aria-hidden'), 'true');
        return svg.innerHTML;
      });
      assert.strictEqual(new Set(shapes).size, kinds.length, 'no two kinds share a drawing');
    });

    it('names the type for assistive technology and the tooltip', () => {
      const { dom } = loadWebview();
      send(dom, table());
      const b = badge(profile(dom, 0)!);
      assert.strictEqual(b.getAttribute('role'), 'img');
      assert.strictEqual(b.getAttribute('aria-label'), 'integer');
      assert.strictEqual(b.title, 'integer');
    });

    it("adds the source's own type to the badge, the summary and the card when the host sent one", () => {
      const { dom } = loadWebview();
      send(dom, tableOf([
        { type: 'integer', nullCount: 0, distinctCount: 2, nativeType: 'BIGINT' },
        { type: 'float', nullCount: 0, distinctCount: 2, nativeType: 'DECIMAL(10,2)' },
      ]));
      const strip = profile(dom, 0)!;
      assert.strictEqual(badge(strip).title, 'integer · BIGINT');
      assert.strictEqual(badge(strip).getAttribute('aria-label'), 'integer · BIGINT');
      assert.match(strip.getAttribute('aria-label') ?? '', /^Details for c0: integer, BIGINT, /);
      strip.click();
      assert.strictEqual(text(doc(dom).querySelector('.card-sub')), 'integer · BIGINT');
    });

    it('treats the native type as text, never markup', () => {
      const { dom } = loadWebview();
      send(dom, tableOf([{ type: 'text', nullCount: 0, distinctCount: 1, nativeType: '<img src=x onerror=alert(1)>' }]));
      assert.strictEqual(doc(dom).querySelector('img'), null);
      assert.strictEqual(badge(profile(dom, 0)!).title, 'text · <img src=x onerror=alert(1)>');
    });
  });

  describe('header profile strips', () => {
    it('adds one strip per column to thead, and none to the body', () => {
      const { dom } = loadWebview();
      send(dom, table());
      assert.strictEqual(doc(dom).querySelectorAll('#csv-table thead button.col-profile').length, 2);
      assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody button').length, 0);
    });

    it('does the same for a large (table-fixed) table', () => {
      const { dom } = loadWebview();
      const rows = Array.from({ length: 501 }, () => ['1', 'a']);
      send(dom, table({ rows, rowCount: 501 }));
      assert.strictEqual(tableEl(dom)?.classList.contains('table-fixed'), true);
      assert.strictEqual(doc(dom).querySelectorAll('#csv-table thead button.col-profile').length, 2);
    });

    it('keeps the column name separate from the strip', () => {
      const { dom } = loadWebview();
      send(dom, table());
      const names = Array.from(doc(dom).querySelectorAll('#csv-table thead .col-name')).map((n) => n.textContent);
      assert.deepStrictEqual(names, ['n', 'label']);
    });

    it('shows a type badge, a null bar and a mini histogram for a numeric column', () => {
      const { dom } = loadWebview();
      send(dom, table());
      const strip = profile(dom, 0)!;
      assert.strictEqual(badgeKind(strip), 'integer');
      assert.strictEqual(strip.querySelector('.nullbar-valid')?.getAttribute('width'), '100');
      assert.strictEqual(strip.querySelector('.null-pct'), null, 'no nulls, no percentage');
      assert.strictEqual(strip.querySelectorAll('svg.hist-mini rect').length, 2);
      assert.strictEqual(strip.querySelector('svg.hist-mini title'), null, 'tooltips live in the card');
    });

    it('sizes the valid part of the null bar and shows the null percentage', () => {
      const { dom } = loadWebview();
      send(dom, table());
      const strip = profile(dom, 1)!; // 1 null in 2 rows
      assert.strictEqual(badgeKind(strip), 'text');
      assert.strictEqual(strip.querySelector('.nullbar-valid')?.getAttribute('width'), '50');
      assert.strictEqual(text(strip.querySelector('.null-pct')), '50%');
    });

    it('keeps a sliver of the bar for a tiny null share, and none valid for all-null', () => {
      const { dom } = loadWebview();
      send(
        dom,
        tableOf(
          [
            { type: 'integer', nullCount: 1, distinctCount: 3 },
            { type: 'empty', nullCount: 4 },
          ],
          undefined,
          1000
        )
      );
      assert.strictEqual(profile(dom, 0)!.querySelector('.nullbar-valid')?.getAttribute('width'), '99');
      assert.strictEqual(text(profile(dom, 0)!.querySelector('.null-pct')), '0.1%');
      assert.strictEqual(profile(dom, 1)!.querySelector('.nullbar-valid')?.getAttribute('width'), '99');

      const all = loadWebview();
      send(all.dom, tableOf([{ type: 'empty', nullCount: 4 }]));
      assert.strictEqual(profile(all.dom, 0)!.querySelector('.nullbar-valid')?.getAttribute('width'), '0');
      assert.strictEqual(text(profile(all.dom, 0)!.querySelector('.null-pct')), '100%');
    });

    it('shows distinct-ratio treatment for text columns, tagging unique and constant ones', () => {
      const { dom } = loadWebview();
      send(
        dom,
        tableOf([
          { type: 'text', nullCount: 0, distinctCount: 4 }, // all unique
          { type: 'text', nullCount: 0, distinctCount: 1 }, // constant
          { type: 'text', nullCount: 0, distinctCount: 2 }, // neither
          { type: 'text', nullCount: 0, distinctCount: 100000, distinctIsLowerBound: true },
        ])
      );
      const dist = (i: number) => profile(dom, i)!.querySelector('.profile-dist')!;
      assert.strictEqual(text(dist(0).querySelector('.dist-text')), '4 distinct');
      assert.strictEqual(text(dist(0).querySelector('.dist-tag')), 'unique');
      assert.strictEqual(dist(0).querySelector('.distbar-fill')?.getAttribute('width'), '100');
      assert.strictEqual(text(dist(1).querySelector('.dist-tag')), 'constant');
      assert.strictEqual(dist(1).querySelector('.distbar-fill')?.getAttribute('width'), '25');
      assert.strictEqual(dist(2).querySelector('.dist-tag'), null);
      assert.strictEqual(text(dist(3).querySelector('.dist-text')), '≥ 100,000 distinct');
      assert.strictEqual(dist(3).querySelector('.dist-tag'), null, 'a lower bound proves neither');
    });

    it('shows the range for dates, distinct for booleans and mixed, and nothing for other/empty', () => {
      const { dom } = loadWebview();
      send(
        dom,
        tableOf([
          { type: 'date', nullCount: 0, distinctCount: 3, min: '2019-01-01', max: '2021-01-01' },
          { type: 'boolean', nullCount: 0, distinctCount: 2 },
          { type: 'mixed', nullCount: 0, distinctCount: 3 },
          { type: 'other', nullCount: 1 },
          { type: 'empty', nullCount: 4 },
          { type: 'integer', nullCount: 0, distinctCount: 1, min: '4', max: '4', mean: 4 },
        ])
      );
      const dist = (i: number) => profile(dom, i)!.querySelector('.profile-dist')!;
      assert.strictEqual(text(dist(0).querySelector('.range-text')), '2019-01-01 → 2021-01-01');
      assert.strictEqual(text(dist(1)), '2 distinct');
      assert.strictEqual(text(dist(2)), '3 distinct');
      assert.strictEqual(dist(3).textContent, '');
      assert.strictEqual(dist(4).textContent, '');
      assert.strictEqual(text(dist(5)), 'constant');
      assert.deepStrictEqual(
        [0, 1, 2, 3, 4].map((i) => badgeKind(profile(dom, i)!)),
        ['date', 'boolean', 'mixed', 'other', 'empty']
      );
    });

    it('gives each strip an accessible summary', () => {
      const { dom } = loadWebview();
      send(dom, table());
      assert.strictEqual(
        profile(dom, 1)!.getAttribute('aria-label'),
        'Details for label: text, 1 (50%) nulls, 1 distinct'
      );
      assert.strictEqual(profile(dom, 0)!.getAttribute('aria-label'), 'Details for n: integer, no nulls, 2 distinct');
      assert.strictEqual(profile(dom, 0)!.getAttribute('aria-haspopup'), 'dialog');
      assert.strictEqual(profile(dom, 0)!.getAttribute('aria-expanded'), 'false');
    });
  });

  describe('detail card', () => {
    it('opens on click with the full stats, focus, and ARIA wiring', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();

      const card = cardOf(dom)!;
      assert.ok(card);
      assert.strictEqual(card.getAttribute('role'), 'dialog');
      assert.strictEqual(card.getAttribute('aria-labelledby'), 'stats-card-title');
      assert.strictEqual(text(doc(dom).getElementById('stats-card-title')), 'n');
      assert.strictEqual(doc(dom).activeElement, card);
      assert.strictEqual(profile(dom, 0)!.getAttribute('aria-expanded'), 'true');
      assert.strictEqual(profile(dom, 0)!.getAttribute('aria-controls'), 'stats-card');
      assert.strictEqual(card.parentElement?.id, 'app');

      const rows = Array.from(card.querySelectorAll('dt')).map((dt) => [dt.textContent, text(dt.nextElementSibling)]);
      assert.deepStrictEqual(rows, [
        ['Nulls', '0'],
        ['Distinct', '2 · 100% of non-null'],
        ['Min', '1'],
        ['Max', '2'],
        ['Mean', '1.5'],
      ]);
      assert.strictEqual(text(card.querySelector('.card-sub')), 'integer');
    });

    it('omits stats the column does not have', () => {
      const { dom } = loadWebview();
      send(dom, tableOf([{ type: 'other', nullCount: 1 }]));
      profile(dom, 0)!.click();
      const labels = Array.from(cardOf(dom)!.querySelectorAll('dt')).map((dt) => dt.textContent);
      assert.deepStrictEqual(labels, ['Nulls', 'Distinct']);
      assert.strictEqual(cardOf(dom)!.querySelector('.card-hist'), null);
      assert.strictEqual(text(cardOf(dom)!.querySelectorAll('dd')[1]), '—');
    });

    it('draws a large histogram with axis labels and a hoverable group per bin', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      const card = cardOf(dom)!;
      assert.strictEqual(card.querySelectorAll('svg.hist-large g.bin').length, 2);
      assert.strictEqual(card.querySelectorAll('svg.hist-large g.bin rect.bin-hit').length, 2);
      assert.deepStrictEqual(
        Array.from(card.querySelectorAll('.hist-axis span')).map((s) => s.textContent),
        ['1', '2']
      );
      assert.deepStrictEqual(
        Array.from(card.querySelectorAll('svg.hist-large title')).map((t) => t.textContent),
        ['1: 1 value (33.3%)', '2: 2 values (66.7%)']
      );
      assert.strictEqual(
        card.querySelector('svg.hist-large')!.getAttribute('aria-label'),
        'Distribution from 1 to 2. Most values: 2 (2)'
      );
    });

    it('closes on the same trigger, swaps for another, and only ever shows one card', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      profile(dom, 1)!.click();
      assert.strictEqual(doc(dom).querySelectorAll('#stats-card').length, 1);
      assert.strictEqual(text(doc(dom).getElementById('stats-card-title')), 'label');
      assert.strictEqual(profile(dom, 0)!.getAttribute('aria-expanded'), 'false');
      assert.strictEqual(profile(dom, 1)!.getAttribute('aria-expanded'), 'true');
      profile(dom, 1)!.click();
      assert.strictEqual(cardOf(dom), null);
      assert.strictEqual(profile(dom, 1)!.getAttribute('aria-expanded'), 'false');
      assert.strictEqual(profile(dom, 1)!.hasAttribute('aria-controls'), false);
    });

    it('closes on Escape and returns focus to the trigger', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      press(dom, 'Escape');
      assert.strictEqual(cardOf(dom), null);
      assert.strictEqual(doc(dom).activeElement, profile(dom, 0));
    });

    it('closes from its close button and returns focus', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 1)!.click();
      (cardOf(dom)!.querySelector('.card-close') as HTMLButtonElement).click();
      assert.strictEqual(cardOf(dom), null);
      assert.strictEqual(doc(dom).activeElement, profile(dom, 1));
    });

    it('closes on an outside pointerdown but not on one inside the card', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      cardOf(dom)!.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
      assert.ok(cardOf(dom), 'a press inside the card must keep it open');
      pointerDownOutside(dom);
      assert.strictEqual(cardOf(dom), null);
    });

    it('closes when Tab leaves it, handing focus back to the trigger', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 1)!.click(); // a text column: the close button is the card's last control
      const close = cardOf(dom)!.querySelector('.card-close') as HTMLButtonElement;
      close.focus();
      press(dom, 'Tab', close);
      assert.strictEqual(cardOf(dom), null);
      assert.strictEqual(doc(dom).activeElement, profile(dom, 1));
    });

    it('counts the numeric-format checkbox as the last control of a numeric column\'s card', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      const close = cardOf(dom)!.querySelector('.card-close') as HTMLButtonElement;
      const box = cardOf(dom)!.querySelector('.card-format input') as HTMLInputElement;
      close.focus();
      press(dom, 'Tab', close);
      assert.ok(cardOf(dom), 'Tab from the close button moves on to the checkbox');
      box.focus();
      press(dom, 'Tab', box);
      assert.strictEqual(cardOf(dom), null);
      assert.strictEqual(doc(dom).activeElement, profile(dom, 0));
    });

    it('keeps the card open on other keys', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      press(dom, 'a');
      assert.ok(cardOf(dom));
    });

    it('closes when the table re-renders', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      assert.ok(cardOf(dom));
      send(dom, table());
      assert.strictEqual(cardOf(dom), null);
    });

    it('closes when the page is hidden', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      Object.defineProperty(doc(dom), 'hidden', { configurable: true, get: () => true });
      doc(dom).dispatchEvent(new dom.window.Event('visibilitychange'));
      assert.strictEqual(cardOf(dom), null);
    });

    it('says the stats cover the whole table when rows were truncated', () => {
      const { dom } = loadWebview();
      send(dom, table({ totalRowCount: 50 }));
      profile(dom, 1)!.click();
      assert.strictEqual(
        text(cardOf(dom)!.querySelector('.card-note')),
        'Statistics cover all 50 rows, not just the 2 shown.'
      );
      // and percentages are relative to the whole table: 1 null in 50 rows
      assert.strictEqual(text(cardOf(dom)!.querySelector('dd')), '1 (2%)');
    });

    describe('positioning', () => {
      function stubLayout(dom: JSDOM, opts: { viewportWidth: number; cardWidth: number; anchor: number }) {
        const window = dom.window;
        Object.defineProperty(doc(dom).documentElement, 'clientWidth', { configurable: true, value: opts.viewportWidth });
        Object.defineProperty(doc(dom).documentElement, 'clientHeight', { configurable: true, value: 600 });
        Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => opts.cardWidth });
        const rect = (left: number, width: number) =>
          ({ left, right: left + width, top: 0, bottom: 50, width, height: 50, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
        const ths = doc(dom).querySelectorAll('#csv-table thead th');
        ths[0].getBoundingClientRect = () => rect(0, 40); // row-number gutter
        ths[1].getBoundingClientRect = () => rect(opts.anchor, 100);
        (doc(dom).querySelector('.scroll-wrapper') as HTMLElement).getBoundingClientRect = () =>
          rect(0, opts.viewportWidth);
        return { ths, rect };
      }

      it('anchors the card under its header', () => {
        const { dom } = loadWebview();
        send(dom, table());
        stubLayout(dom, { viewportWidth: 1000, cardWidth: 300, anchor: 200 });
        profile(dom, 0)!.click();
        assert.strictEqual(cardOf(dom)!.style.left, '200px');
        assert.strictEqual(cardOf(dom)!.style.top, '54px');
        assert.strictEqual(cardOf(dom)!.style.maxHeight, '538px');
      });

      it('clamps the card inside the right edge of the viewport', () => {
        const { dom } = loadWebview();
        send(dom, table());
        stubLayout(dom, { viewportWidth: 1000, cardWidth: 300, anchor: 900 });
        profile(dom, 0)!.click();
        assert.strictEqual(cardOf(dom)!.style.left, '692px');
      });

      it('keeps the card clear of the row-number gutter', () => {
        const { dom } = loadWebview();
        send(dom, table());
        stubLayout(dom, { viewportWidth: 1000, cardWidth: 300, anchor: 10 });
        profile(dom, 0)!.click();
        assert.strictEqual(cardOf(dom)!.style.left, '44px');
      });

      it('follows its header on horizontal scroll', () => {
        const { dom } = loadWebview();
        send(dom, table());
        const { ths, rect } = stubLayout(dom, { viewportWidth: 1000, cardWidth: 300, anchor: 200 });
        profile(dom, 0)!.click();
        ths[1].getBoundingClientRect = () => rect(120, 100);
        doc(dom).dispatchEvent(new dom.window.Event('scroll'));
        assert.strictEqual(cardOf(dom)!.style.left, '120px');
      });

      it('closes when its column scrolls out of view', () => {
        const { dom } = loadWebview();
        send(dom, table());
        const { ths, rect } = stubLayout(dom, { viewportWidth: 1000, cardWidth: 300, anchor: 200 });
        profile(dom, 0)!.click();
        ths[1].getBoundingClientRect = () => rect(-80, 100); // right edge (20) is under the 40px gutter
        doc(dom).dispatchEvent(new dom.window.Event('scroll'));
        assert.strictEqual(cardOf(dom), null);

        profile(dom, 0)!.click();
        assert.ok(cardOf(dom));
        ths[1].getBoundingClientRect = () => rect(1200, 100); // off the right edge of the wrapper
        doc(dom).defaultView!.dispatchEvent(new dom.window.Event('resize'));
        assert.strictEqual(cardOf(dom), null);
      });

      it('ignores scrolling inside the card itself', () => {
        const { dom } = loadWebview();
        send(dom, table());
        const { ths, rect } = stubLayout(dom, { viewportWidth: 1000, cardWidth: 300, anchor: 200 });
        profile(dom, 0)!.click();
        ths[1].getBoundingClientRect = () => rect(-80, 100);
        cardOf(dom)!.dispatchEvent(new dom.window.Event('scroll'));
        assert.ok(cardOf(dom));
      });

      it('does not treat an unmeasurable (all-zero) rect as scrolled out of view', () => {
        const { dom } = loadWebview();
        send(dom, table());
        profile(dom, 0)!.click();
        doc(dom).dispatchEvent(new dom.window.Event('scroll'));
        assert.ok(cardOf(dom));
      });
    });
  });

  describe('histogram bin labels', () => {
    /** Opens the card of a one-column table and returns its bin tooltip labels. */
    function labelsFor(type: 'integer' | 'float', lo: number, hi: number, bins: number): string[] {
      const { dom } = loadWebview();
      send(
        dom,
        tableOf([
          {
            type,
            nullCount: 0,
            distinctCount: bins,
            min: String(lo),
            max: String(hi),
            histogram: { lo, hi, counts: Array.from({ length: bins }, () => 1) },
          },
        ])
      );
      profile(dom, 0)!.click();
      return Array.from(cardOf(dom)!.querySelectorAll('svg.hist-large title')).map(
        (t) => t.textContent!.slice(0, t.textContent!.lastIndexOf(': '))
      );
    }

    const parseInt10 = (s: string) => Number(s.replace(/,/g, ''));

    it('labels a bin that holds exactly one integer with that value', () => {
      assert.deepStrictEqual(labelsFor('integer', 0, 1, 2), ['0', '1']);
      assert.deepStrictEqual(labelsFor('integer', 1, 3, 3), ['1', '2', '3']);
    });

    it('labels wider integer bins as ranges that tile [lo, hi] exactly (mirrors planHistogram)', () => {
      const ranges: Array<[number, number]> = [[1, 3], [0, 1], [1, 100], [0, 14], [-5, 5], [1, 1000000], [10, 60]];
      for (const [lo, hi] of ranges) {
        const plan = planHistogram(lo, hi, true)!;
        const labels = labelsFor('integer', lo, hi, plan.bins);
        assert.strictEqual(labels.length, plan.bins, `${lo}..${hi}`);

        const spans = labels.map((label) => {
          const m = /^(-?[\d,]+)(?:–(-?[\d,]+))?$/.exec(label);
          assert.ok(m, `unparseable label "${label}" for ${lo}..${hi}`);
          const first = parseInt10(m![1]);
          return [first, m![2] !== undefined ? parseInt10(m![2]) : first] as const;
        });
        assert.strictEqual(spans[0][0], lo, `${lo}..${hi} starts at lo`);
        assert.strictEqual(spans[spans.length - 1][1], hi, `${lo}..${hi} ends at hi`);
        for (let i = 1; i < spans.length; i++) {
          assert.strictEqual(spans[i][0], spans[i - 1][1] + 1, `${lo}..${hi} bins ${i - 1}/${i} must be contiguous`);
        }
        // Every integer must land in the bin whose label claims it.
        const step = Math.max(1, Math.floor((hi - lo) / 997));
        for (let x = lo; x <= hi; x += step) {
          const [first, last] = spans[bucketIndex(plan, x)];
          assert.ok(first <= x && x <= last, `${x} is in bin ${bucketIndex(plan, x)} (${first}–${last}) for ${lo}..${hi}`);
        }
        const [first, last] = spans[bucketIndex(plan, hi)];
        assert.ok(first <= hi && hi <= last);
      }
    });

    it('labels float bins as half-open intervals, the last one closed', () => {
      const labels = labelsFor('float', 0, 1, 10);
      assert.strictEqual(labels[0], '[0, 0.1)');
      assert.strictEqual(labels[2], '[0.2, 0.3)');
      assert.strictEqual(labels[9], '[0.9, 1]');
    });

    it('places every float in the bin whose interval contains it', () => {
      const [lo, hi] = [1.5, 10];
      const plan = planHistogram(lo, hi, false)!;
      const labels = labelsFor('float', lo, hi, plan.bins);
      for (let k = 0; k <= 200; k++) {
        const x = lo + ((hi - lo) * k) / 200;
        const m = /^[[(]([\d.,-]+), ([\d.,-]+)[\])]$/.exec(labels[bucketIndex(plan, x)]);
        assert.ok(m);
        assert.ok(parseInt10(m![1]) - 1e-4 <= x && x <= parseInt10(m![2]) + 1e-4, `${x} in ${labels[bucketIndex(plan, x)]}`);
      }
    });
  });

  describe('histograms and distinct counts', () => {
    it('draws one mini-histogram bar per bin in the strip, scaled to the tallest', () => {
      const { dom } = loadWebview();
      send(dom, table());
      const rects = profile(dom, 0)!.querySelectorAll('svg.hist-mini rect');
      assert.strictEqual(rects.length, 2);
      assert.deepStrictEqual(Array.from(rects).map((r) => r.getAttribute('height')), ['11', '22']);
    });

    it('keeps a non-empty but tiny bin at least 1px tall and an empty bin flat', () => {
      const { dom } = loadWebview();
      send(
        dom,
        tableOf([{ type: 'integer', nullCount: 0, distinctCount: 3, histogram: { lo: 0, hi: 2, counts: [1, 0, 1000] } }])
      );
      const heights = Array.from(profile(dom, 0)!.querySelectorAll('svg.hist-mini rect')).map((r) => r.getAttribute('height'));
      assert.deepStrictEqual(heights, ['1', '0', '22']);
    });

    it('titles each bin in the card with its range, count and share', () => {
      const { dom } = loadWebview();
      send(dom, table());
      profile(dom, 0)!.click();
      const titles = Array.from(cardOf(dom)!.querySelectorAll('svg.hist-large title')).map((t) => t.textContent);
      assert.deepStrictEqual(titles, ['1: 1 value (33.3%)', '2: 2 values (66.7%)']);
    });

    it('prefixes a capped distinct count with ≥, in the strip and the card', () => {
      const { dom } = loadWebview();
      send(dom, tableOf([{ type: 'text', nullCount: 0, distinctCount: 100000, distinctIsLowerBound: true }]));
      assert.strictEqual(text(profile(dom, 0)!.querySelector('.dist-text')), '≥ 100,000 distinct');
      profile(dom, 0)!.click();
      const values = Array.from(cardOf(dom)!.querySelectorAll('dd')).map((dd) => dd.textContent);
      assert.ok(values.some((v) => v!.startsWith('≥ 100,000')), `card distinct row in ${JSON.stringify(values)}`);
    });
  });

  describe('untrusted content', () => {
    const evil = '<img src=x onerror=alert(1)>';

    function evilTable(): ParsedTable {
      return tableOf(
        [
          { type: 'text', nullCount: 0, distinctCount: 2, min: '<script>x</script>', max: '<i>y</i>' },
          { type: 'date', nullCount: 0, distinctCount: 2, min: '<b>a</b>', max: '<u>z</u>' },
        ],
        [evil, '<b>bold</b>']
      );
    }

    function assertInert(dom: JSDOM): void {
      const body = doc(dom).body;
      for (const tag of ['img', 'script', 'b', 'i', 'u']) {
        assert.strictEqual(body.querySelector(`#app ${tag}`), null, `no <${tag}> element may be created from file content`);
      }
    }

    it('renders column names and min/max as inert text in the strip and the card', () => {
      const { dom } = loadWebview();
      send(dom, evilTable());

      assert.strictEqual(text(doc(dom).querySelector('#csv-table thead .col-name')), evil);
      assert.ok(profile(dom, 0)!.getAttribute('aria-label')!.includes(evil));
      assert.strictEqual(text(profile(dom, 1)!.querySelector('.range-text')), '<b>a</b> → <u>z</u>');
      assertInert(dom);

      profile(dom, 0)!.click();
      assert.strictEqual(text(doc(dom).getElementById('stats-card-title')), evil);
      const values = Array.from(cardOf(dom)!.querySelectorAll('dd')).map((dd) => dd.textContent);
      assert.ok(values.includes('<script>x</script>'));
      assertInert(dom);
    });
  });

  it('leaves the plain data table alone', () => {
    const { dom } = loadWebview();
    send(dom, table());
    const dataHeaders = Array.from(doc(dom).querySelectorAll('#csv-table thead .col-name')).map((n) => n.textContent);
    assert.deepStrictEqual(dataHeaders, ['n', 'label']);
    assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody tr').length, 2);
  });
});

describe('webview main.js column filtering', () => {
  afterEach(closeWebviews);

  const peopleStats: TableStats = {
    columns: [
      { type: 'text', nullCount: 0, distinctCount: 3, min: 'Alice', max: 'Carol' },
      { type: 'text', nullCount: 0, distinctCount: 3, min: 'Paris', max: 'rome' },
    ],
  };

  function people(overrides: Partial<ParsedTable> = {}): ParsedTable {
    return {
      headers: ['name', 'city'],
      rows: [
        ['Alice', 'Rome'],
        ['Bob', 'Paris'],
        ['Carol', 'rome'],
      ],
      rowCount: 3,
      columnCount: 2,
      ...overrides,
    };
  }

  const doc = (dom: JSDOM) => dom.window.document;
  const inputs = (dom: JSDOM): HTMLInputElement[] =>
    Array.from(doc(dom).querySelectorAll<HTMLInputElement>('#csv-table thead input.col-filter'));
  const bodyRows = (dom: JSDOM): string[][] =>
    Array.from(doc(dom).querySelectorAll('#csv-table tbody tr')).map((tr) =>
      Array.from(tr.querySelectorAll('td:not(.row-num)')).map((td) => td.textContent ?? '')
    );
  const statsBarText = (dom: JSDOM) => doc(dom).querySelector('.stats-bar')?.textContent;
  const filterMessages = (postedMessages: unknown[]) =>
    postedMessages.filter((m) => (m as { type: string }).type === 'filter') as Array<{
      type: 'filter';
      seq: number;
      table?: string;
      filters: Array<{ column: number; text: string }>;
    }>;

  /** Loads the webview with the debounce timer under the test's control. */
  function load() {
    const loaded = loadWebview();
    const timers = new Map<number, () => void>();
    let nextId = 1;
    const win = loaded.dom.window as unknown as {
      setTimeout: (fn: () => void) => number;
      clearTimeout: (id: number) => void;
    };
    win.setTimeout = (fn) => {
      timers.set(nextId, fn);
      return nextId++;
    };
    win.clearTimeout = (id) => {
      timers.delete(id);
    };
    const runTimers = () => {
      const pending = Array.from(timers.values());
      timers.clear();
      pending.forEach((fn) => fn());
    };
    return { ...loaded, pendingTimers: () => timers.size, runTimers };
  }

  function show(dom: JSDOM, data: ParsedTable = people()): void {
    replyStats = peopleStats;
    sendCsvData(dom, { success: true, errors: [], data });
  }

  function showMulti(dom: JSDOM, selectedTable: string, data: ParsedTable = people()): void {
    replyStats = peopleStats;
    sendSqliteData(dom, {
      success: true,
      errors: [],
      data: {
        tables: ['a', 'b'].map((name) => ({ name, type: 'table' as const })),
        selectedTable,
        data,
      },
    });
  }

  function reply(dom: JSDOM, payload: unknown): void {
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'filter-data', payload } }));
  }

  function typeInto(dom: JSDOM, column: number, value: string): HTMLInputElement {
    const input = inputs(dom)[column];
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return input;
  }

  function press(dom: JSDOM, target: EventTarget, key: string): KeyboardEvent {
    const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  /** Types into a box and presses Enter, so the request goes out immediately. */
  function filterNow(dom: JSDOM, column: number, value: string): void {
    press(dom, typeInto(dom, column, value), 'Enter');
  }

  const lastSeq = (postedMessages: unknown[]) => filterMessages(postedMessages).at(-1)!.seq;

  describe('the filter row', () => {
    it('adds a second header row with one labelled box per column, after the header row', () => {
      const { dom } = load();
      show(dom);
      const rows = doc(dom).querySelectorAll('#csv-table thead tr');
      assert.strictEqual(rows.length, 2);
      assert.ok(rows[1].classList.contains('filter-row'));
      assert.deepStrictEqual(inputs(dom).map((i) => i.getAttribute('aria-label')), ['Filter name', 'Filter city']);
      assert.ok(inputs(dom).every((i) => i.type === 'search' && i.placeholder === 'Filter…'));
      assert.ok(inputs(dom).every((i) => i.title.includes('Esc clears')));
    });

    it('keeps the boxes in the same column order as the header cells', () => {
      const { dom } = load();
      show(dom);
      const headerCells = doc(dom).querySelectorAll('#csv-table thead tr:first-child th');
      const filterCells = doc(dom).querySelectorAll('#csv-table thead tr.filter-row th');
      assert.strictEqual(headerCells.length, filterCells.length);
      inputs(dom).forEach((input, i) => assert.strictEqual(input.parentElement, filterCells[i + 1]));
    });

    it('starts with the clear-all button hidden and nothing sent', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const clear = doc(dom).querySelector<HTMLButtonElement>('.filter-clear')!;
      assert.strictEqual(clear.hidden, true);
      assert.strictEqual(clear.getAttribute('aria-label'), 'Clear all filters');
      assert.deepStrictEqual(filterMessages(postedMessages), []);
    });

    it('makes the stats bar a polite live region, with its text unchanged', () => {
      const { dom } = load();
      show(dom);
      const bar = doc(dom).querySelector('.stats-bar')!;
      assert.strictEqual(bar.getAttribute('aria-live'), 'polite');
      assert.strictEqual(bar.textContent, '3 rows × 2 columns');
    });

    it('limits the length of a box to what the host accepts', () => {
      const { dom } = load();
      show(dom);
      assert.ok(inputs(dom).every((i) => i.getAttribute('maxlength') === '1000'));
    });
  });

  describe('sending a filter', () => {
    it('sends the boxes on Enter, omitting blank ones, with no table for CSV/Parquet', () => {
      const { dom, postedMessages } = load();
      show(dom);
      typeInto(dom, 1, 'rome');
      press(dom, inputs(dom)[0], 'Enter');
      const sent = filterMessages(postedMessages);
      assert.strictEqual(sent.length, 1);
      assert.deepStrictEqual(sent[0].filters, [{ column: 1, text: 'rome' }]);
      assert.ok(!('table' in sent[0]));
      assert.ok(Number.isInteger(sent[0].seq));
    });

    it('names the selected table for a multi-table source', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'b');
      filterNow(dom, 0, 'a');
      assert.strictEqual(filterMessages(postedMessages)[0].table, 'b');
    });

    it('waits for a pause in typing, then sends once', () => {
      const { dom, postedMessages, runTimers, pendingTimers } = load();
      show(dom);
      typeInto(dom, 0, 'a');
      typeInto(dom, 0, 'al');
      typeInto(dom, 0, 'ali');
      assert.deepStrictEqual(filterMessages(postedMessages), [], 'nothing goes out while typing');
      assert.strictEqual(pendingTimers(), 1, 'each keystroke restarts one timer');
      runTimers();
      const sent = filterMessages(postedMessages);
      assert.strictEqual(sent.length, 1);
      assert.deepStrictEqual(sent[0].filters, [{ column: 0, text: 'ali' }]);
    });

    it('sends immediately on Enter and cancels the pending timer', () => {
      const { dom, postedMessages, pendingTimers } = load();
      show(dom);
      filterNow(dom, 0, 'ali');
      assert.strictEqual(filterMessages(postedMessages).length, 1);
      assert.strictEqual(pendingTimers(), 0);
    });

    it('gives every request a higher seq than the one before', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      filterNow(dom, 0, 'al');
      const [first, second] = filterMessages(postedMessages);
      assert.ok(second.seq > first.seq);
    });

    it('shows the clear-all button while any box has text', () => {
      const { dom } = load();
      show(dom);
      const clear = doc(dom).querySelector<HTMLButtonElement>('.filter-clear')!;
      typeInto(dom, 1, 'x');
      assert.strictEqual(clear.hidden, false);
      typeInto(dom, 1, '');
      assert.strictEqual(clear.hidden, true);
    });
  });

  describe('applying a reply', () => {
    it('swaps in the matching rows and reports the count', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome'], ['Carol', 'rome']], matchCount: 2 });
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome'], ['Carol', 'rome']]);
      assert.strictEqual(statsBarText(dom), '2 of 3 rows match');
      // gutter numbers restart at 1 for the rows shown
      const gutter = Array.from(doc(dom).querySelectorAll('#csv-table tbody td.row-num')).map((td) => td.textContent);
      assert.deepStrictEqual(gutter, ['1', '2']);
    });

    it('uses the true total when the file was truncated by tablas.maxRows', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ totalRowCount: 50000 }));
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.strictEqual(statsBarText(dom), '1 of 50,000 rows match');
    });

    it('says when there are more matches than rows shown', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1234 });
      assert.ok(statsBarText(dom)!.startsWith('1,234 of 3 rows match (showing first 1'));
      assert.ok(statsBarText(dom)!.includes('tablas.maxRows'));
    });

    it('shows no rows, not the old ones, when nothing matches', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'zzz');
      reply(dom, { seq: lastSeq(postedMessages), rows: [], matchCount: 0 });
      assert.deepStrictEqual(bodyRows(dom), []);
      assert.strictEqual(statsBarText(dom), '0 of 3 rows match');
    });

    it('re-renders only the body: header, strips and the focused box are the same elements', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const thead = doc(dom).querySelector('#csv-table thead')!;
      const headerCells = Array.from(thead.querySelectorAll('th'));
      const strips = Array.from(thead.querySelectorAll('button.col-profile'));
      assert.strictEqual(strips.length, 2, 'stats arrived');
      const input = typeInto(dom, 1, 'rome');
      input.focus();
      press(dom, input, 'Enter');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.strictEqual(doc(dom).querySelector('#csv-table thead'), thead);
      assert.deepStrictEqual(Array.from(thead.querySelectorAll('th')), headerCells);
      assert.deepStrictEqual(Array.from(thead.querySelectorAll('button.col-profile')), strips);
      assert.strictEqual(inputs(dom)[1], input);
      assert.strictEqual(doc(dom).activeElement, input);
      assert.strictEqual(input.value, 'rome');
    });

    it('keeps the table layout chosen for the full table', () => {
      const { dom, postedMessages } = load();
      const rows = Array.from({ length: 600 }, (_, i) => [`n${i}`, `c${i}`]);
      show(dom, { headers: ['name', 'city'], rows, rowCount: 600, columnCount: 2 });
      const table = doc(dom).getElementById('csv-table')!;
      assert.ok(table.classList.contains('table-fixed'));
      filterNow(dom, 0, 'n1');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['n1', 'c1']], matchCount: 1 });
      assert.ok(table.classList.contains('table-fixed'), 'a short result must not flip the layout');
    });

    it('renders untrusted cell text as inert text', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const evil = '<img src=x onerror=alert(1)><script>x</script>';
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), rows: [[evil, '<b>y</b>']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom), [[evil, '<b>y</b>']]);
      for (const tag of ['img', 'script', 'b']) {
        assert.strictEqual(doc(dom).querySelector(`#app ${tag}`), null, `no <${tag}> may be created from a cell`);
      }
    });
  });

  describe('replies that do not belong', () => {
    it('drops a reply overtaken by a newer request', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      const stale = lastSeq(postedMessages);
      filterNow(dom, 0, 'al');
      reply(dom, { seq: stale, rows: [['STALE', 'x']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol'], 'rows unchanged');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome']]);
    });

    it('drops a reply for another table', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'a');
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), table: 'b', rows: [['WRONG', 'x']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      reply(dom, { seq: lastSeq(postedMessages), table: 'a', rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome']]);
    });

    it('drops a reply that arrives after the box was cleared', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      const stale = lastSeq(postedMessages);
      filterNow(dom, 0, '');
      reply(dom, { seq: stale, rows: [['STALE', 'x']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.strictEqual(statsBarText(dom), '3 rows × 2 columns');
    });

    it('ignores a reply when nothing was asked, and an empty or malformed payload', () => {
      const { dom, postedMessages } = load();
      show(dom);
      reply(dom, { seq: 1, rows: [['X', 'x']], matchCount: 1 });
      reply(dom, undefined);
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      filterNow(dom, 0, 'a');
      reply(dom, undefined);
      reply(dom, { rows: [['X', 'x']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome']]);
    });

    it('ignores a second reply to the same request', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      const seq = lastSeq(postedMessages);
      reply(dom, { seq, rows: [['Alice', 'Rome']], matchCount: 1 });
      reply(dom, { seq, rows: [['DUP', 'x']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome']]);
    });
  });

  describe('invalid filter text', () => {
    it('marks the offending boxes, explains why, and leaves the rows alone', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 1, '>');
      reply(dom, { seq: lastSeq(postedMessages), errors: [{ column: 1, message: '">" needs a value after it.' }] });
      assert.strictEqual(inputs(dom)[1].getAttribute('aria-invalid'), 'true');
      assert.strictEqual(inputs(dom)[1].title, '">" needs a value after it.');
      assert.strictEqual(inputs(dom)[0].hasAttribute('aria-invalid'), false);
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
    });

    it('clears the mark on the next request and restores the help text', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 1, '>');
      reply(dom, { seq: lastSeq(postedMessages), errors: [{ column: 1, message: 'bad' }] });
      filterNow(dom, 1, '>1');
      assert.strictEqual(inputs(dom)[1].hasAttribute('aria-invalid'), false);
      assert.ok(inputs(dom)[1].title.includes('Esc clears'));
    });

    it('keeps the previous matches on screen while a typo is pending', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      filterNow(dom, 1, '>');
      reply(dom, { seq: lastSeq(postedMessages), errors: [{ column: 1, message: 'bad' }] });
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome']]);
    });
  });

  describe('when the host cannot filter', () => {
    it('puts the original rows back and says why', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      filterNow(dom, 0, 'al');
      reply(dom, { seq: lastSeq(postedMessages), failedReason: 'Filtering timed out.' });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.ok(statsBarText(dom)!.startsWith('3 rows × 2 columns'));
      assert.ok(statsBarText(dom)!.includes('Filtering timed out.'));
    });

    it('treats a reply with neither rows nor a reason as a failure', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages) });
      assert.ok(statsBarText(dom)!.includes('filter unavailable'));
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
    });

    it('tries again on the next request', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), failedReason: 'nope' });
      filterNow(dom, 0, 'al');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome']]);
      assert.strictEqual(statsBarText(dom), '1 of 3 rows match');
    });
  });

  describe('clearing', () => {
    it('restores the original rows locally, and tells the host only to release its cache', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      const before = filterMessages(postedMessages).length;
      filterNow(dom, 0, '');
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.strictEqual(statsBarText(dom), '3 rows × 2 columns');
      const sent = filterMessages(postedMessages);
      assert.strictEqual(sent.length, before + 1);
      assert.deepStrictEqual(sent.at(-1)!.filters, []);
    });

    it('treats a box of only spaces as blank', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      filterNow(dom, 0, '   ');
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, []);
    });

    it('sends nothing when there was nothing to clear', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, '');
      typeInto(dom, 1, '   ');
      press(dom, inputs(dom)[1], 'Enter');
      assert.deepStrictEqual(filterMessages(postedMessages), []);
    });

    it('also clears while a request is still in flight', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 0, 'a');
      const inFlight = lastSeq(postedMessages);
      filterNow(dom, 0, '');
      reply(dom, { seq: inFlight, rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, []);
    });

    it('clears every box from the clear-all button and puts focus in the first one', () => {
      const { dom, postedMessages } = load();
      show(dom);
      typeInto(dom, 0, 'a');
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      const clear = doc(dom).querySelector<HTMLButtonElement>('.filter-clear')!;
      clear.click();
      assert.deepStrictEqual(inputs(dom).map((i) => i.value), ['', '']);
      assert.strictEqual(clear.hidden, true);
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, []);
      assert.strictEqual(doc(dom).activeElement, inputs(dom)[0]);
    });

    it('clears a box with Escape, immediately, and consumes the key', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const input = typeInto(dom, 0, 'ali');
      press(dom, input, 'Enter');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      const event = press(dom, input, 'Escape');
      assert.strictEqual(input.value, '');
      assert.strictEqual(event.defaultPrevented, true);
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, []);
    });

    it('leaves Escape alone in an empty box', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const event = press(dom, inputs(dom)[0], 'Escape');
      assert.strictEqual(event.defaultPrevented, false);
      assert.deepStrictEqual(filterMessages(postedMessages), []);
    });
  });

  describe('Alt+click on a cell', () => {
    const cellAt = (dom: JSDOM, row: number, column: number) =>
      doc(dom).querySelectorAll('#csv-table tbody tr')[row].querySelectorAll('td')[column + 1] as HTMLElement;

    function click(dom: JSDOM, target: Element, altKey: boolean): MouseEvent {
      const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, altKey });
      target.dispatchEvent(event);
      return event;
    }

    it('filters that column to exactly the cell value, at once', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const event = click(dom, cellAt(dom, 1, 1), true);
      assert.strictEqual(inputs(dom)[1].value, '=Paris');
      assert.strictEqual(event.defaultPrevented, true);
      const sent = filterMessages(postedMessages);
      assert.strictEqual(sent.length, 1);
      assert.deepStrictEqual(sent[0].filters, [{ column: 1, text: '=Paris' }]);
    });

    it('turns a NULL cell into the "is empty" filter', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ rows: [['Alice', null], ['Bob', 'Paris']] as unknown as string[][], rowCount: 2 }));
      click(dom, cellAt(dom, 0, 1), true);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, [{ column: 1, text: '=' }]);
    });

    it('filters by the value, not by the glyphs drawn for a tab', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ rows: [['Alice', 'a\tb'], ['Bob', 'Paris']], rowCount: 2 }));
      click(dom, cellAt(dom, 0, 1), true);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, [{ column: 1, text: '=a\tb' }]);
    });

    it('turns an empty cell into the "is empty" filter', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ rows: [['Alice', ''], ['Bob', 'Paris']] , rowCount: 2 }));
      click(dom, cellAt(dom, 0, 1), true);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, [{ column: 1, text: '=' }]);
    });

    it('adds to the filters already set on other columns', () => {
      const { dom, postedMessages } = load();
      show(dom);
      typeInto(dom, 0, 'a');
      click(dom, cellAt(dom, 1, 1), true);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, [
        { column: 0, text: 'a' },
        { column: 1, text: '=Paris' },
      ]);
    });

    it('does nothing without Alt', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const event = click(dom, cellAt(dom, 1, 1), false);
      assert.strictEqual(event.defaultPrevented, false);
      assert.strictEqual(inputs(dom)[1].value, '');
      assert.deepStrictEqual(filterMessages(postedMessages), []);
    });

    it('ignores the row-number gutter', () => {
      const { dom, postedMessages } = load();
      show(dom);
      click(dom, doc(dom).querySelector('#csv-table tbody td.row-num')!, true);
      assert.deepStrictEqual(filterMessages(postedMessages), []);
    });

    it('ignores a cell that a one-line box cannot hold', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ rows: [['two\nlines', 'x'], [`${'z'.repeat(1000)}`, 'y']], rowCount: 2 }));
      click(dom, cellAt(dom, 0, 0), true);
      click(dom, cellAt(dom, 1, 0), true);
      assert.strictEqual(inputs(dom)[0].value, '');
      assert.deepStrictEqual(filterMessages(postedMessages), []);
    });

    it('ignores a cell with trailing spaces, which the host would trim into a filter that matches nothing', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ rows: [['abc ', 'x'], ['  lead', 'y']], rowCount: 2 }));
      click(dom, cellAt(dom, 0, 0), true);
      assert.strictEqual(inputs(dom)[0].value, '');
      assert.deepStrictEqual(filterMessages(postedMessages), []);
      // leading spaces survive the trim, so those cells still work
      click(dom, cellAt(dom, 1, 0), true);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, [{ column: 0, text: '=  lead' }]);
    });

    it('still turns a whitespace-only cell into the "is empty" filter', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ rows: [['   ', 'x']], rowCount: 1 }));
      click(dom, cellAt(dom, 0, 0), true);
      // Sent as typed; the host trims "=   " to "=", which means "is empty".
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, [{ column: 0, text: '=   ' }]);
    });

    it('works on the rows a filter returned', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome'], ['Carol', 'rome']], matchCount: 2 });
      click(dom, cellAt(dom, 1, 0), true);
      assert.deepStrictEqual(filterMessages(postedMessages).at(-1)!.filters, [
        { column: 0, text: '=Carol' },
        { column: 1, text: 'rome' },
      ]);
    });
  });

  describe('switching tables', () => {
    it('starts the new table with empty boxes', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'a');
      filterNow(dom, 0, 'a');
      reply(dom, { seq: lastSeq(postedMessages), table: 'a', rows: [['Alice', 'Rome']], matchCount: 1 });
      showMulti(dom, 'b');
      assert.deepStrictEqual(inputs(dom).map((i) => i.value), ['', '']);
      assert.strictEqual(doc(dom).querySelector<HTMLButtonElement>('.filter-clear')!.hidden, true);
      assert.strictEqual(statsBarText(dom), '3 rows × 2 columns');
      assert.strictEqual(bodyRows(dom).length, 3);
    });

    it('tells the host to drop the old table\'s filters, naming that table', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'a');
      filterNow(dom, 0, 'a');
      showMulti(dom, 'b');
      const released = filterMessages(postedMessages).at(-1)!;
      assert.strictEqual(released.table, 'a');
      assert.deepStrictEqual(released.filters, []);
    });

    it('sends nothing extra when the old table had no filters', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'a');
      showMulti(dom, 'b');
      assert.deepStrictEqual(filterMessages(postedMessages), []);
    });

    it('drops the old table\'s late reply', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'a');
      filterNow(dom, 0, 'a');
      const stale = lastSeq(postedMessages);
      showMulti(dom, 'b');
      reply(dom, { seq: stale, table: 'a', rows: [['STALE', 'x']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
    });

    it('cancels a debounce still waiting when the table is replaced', () => {
      const { dom, postedMessages, runTimers } = load();
      showMulti(dom, 'a');
      typeInto(dom, 0, 'a');
      showMulti(dom, 'b');
      runTimers();
      assert.deepStrictEqual(filterMessages(postedMessages).filter((m) => m.filters.length > 0), []);
    });

    it('keeps the other tables\' filters independent: boxes belong to the table they were typed in', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'a');
      filterNow(dom, 0, 'a');
      showMulti(dom, 'b');
      filterNow(dom, 1, 'rome');
      const last = filterMessages(postedMessages).at(-1)!;
      assert.strictEqual(last.table, 'b');
      assert.deepStrictEqual(last.filters, [{ column: 1, text: 'rome' }]);
    });
  });

  describe('sorting', () => {
    const sortButtons = (dom: JSDOM) => Array.from(doc(dom).querySelectorAll<HTMLButtonElement>('#csv-table thead button.col-sort'));
    const headerCells = (dom: JSDOM) => Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table thead tr:first-child th:not(.row-num)'));
    const ariaSorts = (dom: JSDOM) => headerCells(dom).map((th) => th.getAttribute('aria-sort'));
    type Sent = { filters: Array<{ column: number; text: string }>; sort?: { column: number; dir: string }; table?: string; seq: number };
    const lastSent = (postedMessages: unknown[]) => filterMessages(postedMessages).at(-1) as Sent | undefined;
    const sorted = [['Carol', 'rome'], ['Alice', 'Rome'], ['Bob', 'Paris']];

    it('gives every column a labelled sort button that adds no text to the header', () => {
      const { dom } = load();
      show(dom);
      const buttons = sortButtons(dom);
      assert.strictEqual(buttons.length, 2);
      assert.deepStrictEqual(buttons.map((b) => b.getAttribute('aria-label')), ['Sort by name, ascending', 'Sort by city, ascending']);
      assert.ok(buttons.every((b) => b.type === 'button' && b.textContent === '' && b.querySelector('svg.sort-icon')));
      assert.deepStrictEqual(ariaSorts(dom), [null, null]);
      assert.deepStrictEqual(Array.from(doc(dom).querySelectorAll('#csv-table thead .col-name')).map((n) => n.textContent), ['name', 'city']);
    });

    it('sorts ascending on the first click, asking the host with no filters, then shows its rows', () => {
      const { dom, postedMessages } = load();
      show(dom);
      sortButtons(dom)[1].click();
      const sent = lastSent(postedMessages)!;
      assert.deepStrictEqual(sent.filters, []);
      assert.deepStrictEqual(sent.sort, { column: 1, dir: 'asc' });
      assert.ok(!('table' in sent));
      assert.deepStrictEqual(ariaSorts(dom), [null, 'ascending']);
      assert.ok(sortButtons(dom)[1].classList.contains('is-active'));
      assert.strictEqual(sortButtons(dom)[1].getAttribute('aria-label'), 'Sorted by city, ascending. Sort descending');
      reply(dom, { seq: sent.seq, rows: sorted, matchCount: 3 });
      assert.deepStrictEqual(bodyRows(dom), sorted);
      assert.strictEqual(statsBarText(dom), '3 rows × 2 columns', 'a sort alone is not a filter: no "N of M match"');
    });

    it('cycles ascending, descending, then the table\'s own order, put back locally', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const button = sortButtons(dom)[0];
      button.click();
      reply(dom, { seq: lastSent(postedMessages)!.seq, rows: sorted, matchCount: 3 });
      button.click();
      assert.deepStrictEqual(lastSent(postedMessages)!.sort, { column: 0, dir: 'desc' });
      assert.deepStrictEqual(ariaSorts(dom), ['descending', null]);
      assert.strictEqual(button.getAttribute('aria-label'), 'Sorted by name, descending. Stop sorting');
      reply(dom, { seq: lastSent(postedMessages)!.seq, rows: [...sorted].reverse(), matchCount: 3 });
      const before = filterMessages(postedMessages).length;
      button.click();
      assert.deepStrictEqual(ariaSorts(dom), [null, null]);
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol'], 'original order, without a round trip');
      const released = filterMessages(postedMessages);
      assert.strictEqual(released.length, before + 1, 'the host is only told to release its cache');
      assert.deepStrictEqual(released.at(-1)!.filters, []);
      assert.ok(!('sort' in released.at(-1)!));
      assert.ok(!button.classList.contains('is-active'));
    });

    it('starts another column at ascending, and the first one is no longer marked', () => {
      const { dom, postedMessages } = load();
      show(dom);
      sortButtons(dom)[0].click();
      sortButtons(dom)[0].click();
      sortButtons(dom)[1].click();
      assert.deepStrictEqual(lastSent(postedMessages)!.sort, { column: 1, dir: 'asc' });
      assert.deepStrictEqual(ariaSorts(dom), [null, 'ascending']);
    });

    it('sends the sort with the filters, and keeps it when the filters are cleared', () => {
      const { dom, postedMessages } = load();
      show(dom);
      sortButtons(dom)[0].click();
      filterNow(dom, 1, 'rome');
      const both = lastSent(postedMessages)!;
      assert.deepStrictEqual(both.filters, [{ column: 1, text: 'rome' }]);
      assert.deepStrictEqual(both.sort, { column: 0, dir: 'asc' });
      reply(dom, { seq: both.seq, rows: [['Alice', 'Rome'], ['Carol', 'rome']], matchCount: 2 });
      assert.strictEqual(statsBarText(dom), '2 of 3 rows match');
      filterNow(dom, 1, '');
      const sortOnly = lastSent(postedMessages)!;
      assert.deepStrictEqual(sortOnly.filters, []);
      assert.deepStrictEqual(sortOnly.sort, { column: 0, dir: 'asc' });
      reply(dom, { seq: sortOnly.seq, rows: [['Alice', 'Rome'], ['Bob', 'Paris'], ['Carol', 'rome']], matchCount: 3 });
      assert.strictEqual(statsBarText(dom), '3 rows × 2 columns');
    });

    it('keeps the filter boxes when the sort is turned off, and asks for the filter alone', () => {
      const { dom, postedMessages } = load();
      show(dom);
      typeInto(dom, 1, 'rome');
      sortButtons(dom)[0].click();
      sortButtons(dom)[0].click();
      sortButtons(dom)[0].click();
      const sent = lastSent(postedMessages)!;
      assert.deepStrictEqual(sent.filters, [{ column: 1, text: 'rome' }]);
      assert.ok(!('sort' in sent));
      assert.strictEqual(inputs(dom)[1].value, 'rome');
    });

    it('does not select the column when its sort button is pressed', () => {
      const { dom } = load();
      show(dom);
      const button = sortButtons(dom)[1];
      button.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      button.click();
      assert.strictEqual(doc(dom).querySelector('#csv-table .is-selected'), null);
    });

    it('says the sort is unavailable, and shows the table in its own order, when the host cannot sort', () => {
      const { dom, postedMessages } = load();
      show(dom);
      sortButtons(dom)[1].click();
      reply(dom, { seq: lastSent(postedMessages)!.seq, failedReason: 'Table is too large to sort.' });
      assert.strictEqual(statsBarText(dom), '3 rows × 2 columns — sort unavailable: Table is too large to sort.');
      assert.deepStrictEqual(ariaSorts(dom), [null, null]);
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      sortButtons(dom)[1].click();
      assert.deepStrictEqual(lastSent(postedMessages)!.sort, { column: 1, dir: 'asc' }, 'a click tries again from the start');
    });

    it('keeps the filter when a sort with it fails: asks for the filter alone and says why the sort went', () => {
      const { dom, postedMessages } = load();
      show(dom);
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSent(postedMessages)!.seq, rows: [['Alice', 'Rome'], ['Carol', 'rome']], matchCount: 2 });
      sortButtons(dom)[0].click();
      const both = lastSent(postedMessages)!;
      assert.deepStrictEqual(both.sort, { column: 0, dir: 'asc' });
      reply(dom, { seq: both.seq, failedReason: 'Table is too large to sort.' });
      const retry = lastSent(postedMessages)!;
      assert.ok(retry.seq > both.seq, 'a new request goes out at once');
      assert.deepStrictEqual(retry.filters, [{ column: 1, text: 'rome' }]);
      assert.ok(!('sort' in retry));
      assert.deepStrictEqual(ariaSorts(dom), [null, null]);
      assert.deepStrictEqual(bodyRows(dom), [['Alice', 'Rome'], ['Carol', 'rome']], 'the filtered rows stay meanwhile');
      reply(dom, { seq: retry.seq, rows: [['Alice', 'Rome'], ['Carol', 'rome']], matchCount: 2 });
      assert.strictEqual(statsBarText(dom), '2 of 3 rows match — sort unavailable: Table is too large to sort.');
      // Said once: the next answer has its own text.
      filterNow(dom, 1, 'paris');
      reply(dom, { seq: lastSent(postedMessages)!.seq, rows: [['Bob', 'Paris']], matchCount: 1 });
      assert.strictEqual(statsBarText(dom), '1 of 3 rows match');
    });

    it('calls it a filter failure when the filter alone fails too', () => {
      const { dom, postedMessages } = load();
      show(dom);
      typeInto(dom, 0, 'a');
      sortButtons(dom)[1].click();
      reply(dom, { seq: lastSent(postedMessages)!.seq, failedReason: 'Filtering timed out.' });
      const retry = lastSent(postedMessages)!;
      assert.ok(!('sort' in retry));
      reply(dom, { seq: retry.seq, failedReason: 'Filtering timed out.' });
      assert.strictEqual(statsBarText(dom), '3 rows × 2 columns — filter unavailable: Filtering timed out.');
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
      assert.strictEqual(filterMessages(postedMessages).length, 2, 'asked again once, not in a loop');
    });

    it('drops the note about the sort when the user changes something before the retry answers', () => {
      const { dom, postedMessages } = load();
      show(dom);
      typeInto(dom, 1, 'rome');
      sortButtons(dom)[0].click();
      reply(dom, { seq: lastSent(postedMessages)!.seq, failedReason: 'Sorting timed out.' });
      filterNow(dom, 1, 'paris');
      reply(dom, { seq: lastSent(postedMessages)!.seq, rows: [['Bob', 'Paris']], matchCount: 1 });
      assert.strictEqual(statsBarText(dom), '1 of 3 rows match');
    });

    it('puts the header back to the order on screen when the request was not run (invalid filter text)', () => {
      const { dom, postedMessages } = load();
      show(dom);
      sortButtons(dom)[0].click();
      reply(dom, { seq: lastSent(postedMessages)!.seq, rows: sorted, matchCount: 3 });
      typeInto(dom, 1, '>');
      sortButtons(dom)[1].click();
      assert.deepStrictEqual(ariaSorts(dom), [null, 'ascending'], 'the click shows at once');
      reply(dom, { seq: lastSent(postedMessages)!.seq, errors: [{ column: 1, message: 'bad' }] });
      assert.deepStrictEqual(ariaSorts(dom), ['ascending', null], 'the rows on screen are still sorted by name');
      assert.deepStrictEqual(bodyRows(dom), sorted);
    });

    it('drops a sorted reply overtaken by a newer click', () => {
      const { dom, postedMessages } = load();
      show(dom);
      sortButtons(dom)[0].click();
      const stale = lastSent(postedMessages)!.seq;
      sortButtons(dom)[0].click();
      reply(dom, { seq: stale, rows: [['STALE', 'x']], matchCount: 1 });
      assert.deepStrictEqual(bodyRows(dom).map((r) => r[0]), ['Alice', 'Bob', 'Carol']);
    });

    it('starts a new table unsorted, and tells the host to drop the old one\'s sort', () => {
      const { dom, postedMessages } = load();
      showMulti(dom, 'a');
      sortButtons(dom)[0].click();
      assert.strictEqual(lastSent(postedMessages)!.table, 'a');
      showMulti(dom, 'b');
      const released = lastSent(postedMessages)!;
      assert.strictEqual(released.table, 'a');
      assert.deepStrictEqual(released.filters, []);
      assert.ok(!('sort' in released));
      assert.deepStrictEqual(ariaSorts(dom), [null, null]);
    });

    it('does not say the statistics ignore a filter when the rows are only sorted', () => {
      const { dom, postedMessages } = load();
      show(dom);
      sortButtons(dom)[1].click();
      reply(dom, { seq: lastSent(postedMessages)!.seq, rows: sorted, matchCount: 3 });
      doc(dom).querySelector<HTMLButtonElement>('#csv-table thead button.col-profile[data-col="0"]')!.click();
      const card = doc(dom).getElementById('stats-card');
      assert.ok(card);
      assert.ok(!card!.textContent!.includes('ignore the active filter'));
    });
  });

  describe('with a statistics card open', () => {
    const strip = (dom: JSDOM, col: number) =>
      doc(dom).querySelector<HTMLButtonElement>(`#csv-table thead button.col-profile[data-col="${col}"]`)!;
    const card = (dom: JSDOM) => doc(dom).getElementById('stats-card');

    it('stays open while a filter is applied', () => {
      const { dom, postedMessages } = load();
      show(dom);
      strip(dom, 0).click();
      assert.ok(card(dom));
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      assert.ok(card(dom), 'filtering must not close the card');
    });

    it('says the statistics ignore the filter, only while one is set', () => {
      const { dom, postedMessages } = load();
      show(dom);
      strip(dom, 0).click();
      assert.ok(!card(dom)!.textContent!.includes('ignore'));
      press(dom, doc(dom), 'Escape');
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      strip(dom, 0).click();
      assert.ok(card(dom)!.querySelector('.card-note')!.textContent!.includes('Statistics ignore the active filter.'));
    });

    it('combines that with the truncation note', () => {
      const { dom, postedMessages } = load();
      show(dom, people({ totalRowCount: 9000 }));
      filterNow(dom, 1, 'rome');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      strip(dom, 0).click();
      const note = card(dom)!.querySelector('.card-note')!.textContent!;
      assert.ok(note.includes('9,000 rows') && note.includes('ignore the active filter'));
    });

    it('keeps Escape in a box for the box: it clears the text and leaves the card open', () => {
      const { dom, postedMessages } = load();
      show(dom);
      const input = typeInto(dom, 1, 'rome');
      press(dom, input, 'Enter');
      reply(dom, { seq: lastSeq(postedMessages), rows: [['Alice', 'Rome']], matchCount: 1 });
      strip(dom, 0).click();
      press(dom, input, 'Escape');
      assert.strictEqual(input.value, '');
      assert.ok(card(dom), 'the first Escape belongs to the box');
    });

    it('lets Escape in an empty box close the card, as everywhere else', () => {
      const { dom } = load();
      show(dom);
      strip(dom, 0).click();
      press(dom, inputs(dom)[0], 'Escape');
      assert.strictEqual(card(dom), null);
    });

    it('is anchored below the whole header, including the filter row', () => {
      const { dom } = load();
      show(dom);
      Object.defineProperty(doc(dom).documentElement, 'clientWidth', { configurable: true, value: 1000 });
      Object.defineProperty(doc(dom).documentElement, 'clientHeight', { configurable: true, value: 600 });
      const rect = (bottom: number) =>
        ({ left: 0, right: 100, top: 0, bottom, width: 100, height: bottom, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      const ths = doc(dom).querySelectorAll('#csv-table thead tr:first-child th');
      ths[0].getBoundingClientRect = () => rect(50);
      ths[1].getBoundingClientRect = () => rect(50);
      doc(dom).querySelector('#csv-table thead')!.getBoundingClientRect = () => rect(90); // header + filter row
      strip(dom, 0).click();
      assert.strictEqual(card(dom)!.style.top, '94px');
    });
  });

  describe('row virtualization', () => {
    const ROW_HEIGHT = 20;
    const VIEWPORT = 400;
    const doc = (dom: JSDOM) => dom.window.document;

    /** A DOM with "layout": a tbody is as tall as its rows, the scroll wrapper is VIEWPORT high. */
    function loadWithLayout(rowHeight = ROW_HEIGHT) {
      const loaded = loadWebview();
      const win = loaded.dom.window as unknown as {
        Element: { prototype: { getBoundingClientRect: () => unknown } };
        HTMLElement: { prototype: object };
      };
      win.Element.prototype.getBoundingClientRect = function (this: Element) {
        const height = this.tagName === 'TBODY' ? this.children.length * rowHeight : 0;
        return { height, width: 0, top: 0, left: 0, right: 0, bottom: height, x: 0, y: 0 };
      };
      Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get(this: HTMLElement) {
          return this.classList.contains('scroll-wrapper') ? VIEWPORT : 0;
        },
      });
      return loaded;
    }

    const manyRows = (count: number) => Array.from({ length: count }, (_, i) => [String(i + 1), `row ${i + 1}`]);
    const sendRows = (dom: JSDOM, rows: string[][]) =>
      sendCsvData(dom, {
        success: true,
        errors: [],
        data: { headers: ['n', 'label'], rows, rowCount: rows.length, columnCount: 2 },
      });
    const wrapper = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.scroll-wrapper')!;
    const dataRows = (dom: JSDOM) => Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table tbody tr:not(.row-spacer)'));
    const numbers = (dom: JSDOM) => dataRows(dom).map((tr) => Number(tr.querySelector('.row-num')!.textContent));
    const spacerHeights = (dom: JSDOM) =>
      Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table tbody tr.row-spacer td')).map((td) => td.style.height);
    const scrollTo = async (dom: JSDOM, top: number) => {
      wrapper(dom).scrollTop = top;
      wrapper(dom).dispatchEvent(new dom.window.Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 10));
    };

    it('draws only the rows around the viewport, between two spacers that hold the rest of the height', () => {
      const { dom } = loadWithLayout();
      sendRows(dom, manyRows(5000));
      const drawn = numbers(dom);
      // 400px / 20px = 20 visible rows, plus 30 of overscan below (none above the top)
      assert.deepStrictEqual([drawn[0], drawn.at(-1)], [1, 50]);
      assert.deepStrictEqual(spacerHeights(dom), ['0px', `${(5000 - 50) * ROW_HEIGHT}px`]);
      assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody tr').length, 52);
    });

    it('still says how many rows there are, and the table keeps its fixed layout', () => {
      const { dom } = loadWithLayout();
      sendRows(dom, manyRows(5000));
      assert.match(doc(dom).querySelector('.stats-bar')?.textContent ?? '', /^5000 rows × 2 columns/);
      assert.ok(doc(dom).querySelector('#csv-table')?.classList.contains('table-fixed'));
    });

    it('moves the window when the table scrolls, keeping row numbers true', async () => {
      const { dom } = loadWithLayout();
      sendRows(dom, manyRows(5000));
      await scrollTo(dom, 50000); // row index 2500
      const drawn = numbers(dom);
      assert.strictEqual(drawn[0], 2500 - 30 + 1);
      assert.ok(drawn.includes(2501), 'the row at the top of the viewport is drawn');
      assert.ok(drawn.includes(2520), 'and the last one in view');
      assert.strictEqual(dataRows(dom)[0].querySelector('td:not(.row-num)')?.textContent, String(drawn[0]), 'the cells match their number');
      assert.deepStrictEqual(spacerHeights(dom), [`${(drawn[0] - 1) * ROW_HEIGHT}px`, `${(5000 - drawn.at(-1)!) * ROW_HEIGHT}px`]);
    });

    it('does not redraw for a small scroll, only once the viewport nears an edge of what is drawn', async () => {
      const { dom } = loadWithLayout();
      sendRows(dom, manyRows(5000));
      const before = dataRows(dom)[0];
      await scrollTo(dom, 3 * ROW_HEIGHT);
      assert.strictEqual(dataRows(dom)[0], before, 'the same elements: nothing was redrawn');
      await scrollTo(dom, 25 * ROW_HEIGHT); // the viewport's bottom is now within the margin of row 50
      assert.notStrictEqual(dataRows(dom)[0], before);
    });

    it('scrolls all the way to the last row', async () => {
      const { dom } = loadWithLayout();
      sendRows(dom, manyRows(5000));
      await scrollTo(dom, 5000 * ROW_HEIGHT - VIEWPORT);
      assert.strictEqual(numbers(dom).at(-1), 5000);
      assert.strictEqual(spacerHeights(dom)[1], '0px');
    });

    it('stripes by row number, not by position in the window', async () => {
      const { dom } = loadWithLayout();
      sendRows(dom, manyRows(5000));
      const stripes = () =>
        dataRows(dom).map((tr): [number, boolean] => [Number(tr.querySelector('.row-num')!.textContent), tr.classList.contains('alt')]);
      for (const [number, alt] of stripes()) { assert.strictEqual(alt, number % 2 === 0, `row ${number}`); }
      await scrollTo(dom, 50000 + ROW_HEIGHT); // an odd shift
      for (const [number, alt] of stripes()) { assert.strictEqual(alt, number % 2 === 0, `row ${number} after scrolling`); }
    });

    it('draws a table of up to 500 rows in full, with no spacers', () => {
      const { dom } = loadWithLayout();
      sendRows(dom, manyRows(500));
      assert.strictEqual(dataRows(dom).length, 500);
      assert.deepStrictEqual(spacerHeights(dom), []);
    });

    it('draws everything when a row cannot be measured (no layout, e.g. a hidden panel)', () => {
      const { dom } = loadWebview();
      sendRows(dom, manyRows(800));
      assert.strictEqual(doc(dom).querySelectorAll('#csv-table tbody tr').length, 800);
      assert.deepStrictEqual(spacerHeights(dom), []);
    });

    it('treats cell text as text in a window just as in a full table', () => {
      const { dom } = loadWithLayout();
      const rows = manyRows(1000);
      rows[0] = ['<img src=x onerror=alert(1)>', 'b'];
      sendRows(dom, rows);
      assert.strictEqual(doc(dom).querySelector('#csv-table tbody img'), null);
      assert.strictEqual(dataRows(dom)[0].querySelector('td:not(.row-num)')?.textContent, '<img src=x onerror=alert(1)>');
    });

    it('ignores Alt+click on a spacer', () => {
      const { dom, postedMessages } = loadWithLayout();
      sendRows(dom, manyRows(5000));
      const before = postedMessages.length;
      const spacer = doc(dom).querySelector<HTMLElement>('#csv-table tbody tr.row-spacer td')!;
      spacer.dispatchEvent(new dom.window.MouseEvent('click', { altKey: true, bubbles: true }));
      assert.strictEqual(postedMessages.length, before);
    });

    describe('with a filter', () => {
      const filterReply = (dom: JSDOM, seq: number, rows: string[][], matchCount: number) =>
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', { data: { type: 'filter-data', payload: { seq, rows, matchCount } } })
        );
      const filterBox = (dom: JSDOM) => doc(dom).querySelector<HTMLInputElement>('input.col-filter')!;
      const lastSeq = (posted: unknown[]) =>
        (posted.filter((m) => (m as { type: string }).type === 'filter').at(-1) as { seq: number }).seq;
      function filtered(posted: unknown[], dom: JSDOM) {
        filterBox(dom).value = 'x';
        filterBox(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return lastSeq(posted);
      }

      it('windows a long answer from the top and numbers it 1..N', async () => {
        const { dom, postedMessages } = loadWithLayout();
        sendRows(dom, manyRows(5000));
        await scrollTo(dom, 40000);
        filterReply(dom, filtered(postedMessages, dom), manyRows(3000), 3000);
        assert.strictEqual(wrapper(dom).scrollTop, 0);
        const drawn = numbers(dom);
        assert.deepStrictEqual([drawn[0], drawn.at(-1)], [1, 50]);
        assert.strictEqual(spacerHeights(dom)[1], `${(3000 - 50) * ROW_HEIGHT}px`);
      });

      it('draws a short answer in full with no spacers, and the original windowed rows come back on clear', async () => {
        const { dom, postedMessages } = loadWithLayout();
        sendRows(dom, manyRows(5000));
        filterReply(dom, filtered(postedMessages, dom), manyRows(7), 7);
        assert.strictEqual(dataRows(dom).length, 7);
        assert.deepStrictEqual(spacerHeights(dom), []);
        filterBox(dom).value = '';
        filterBox(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        assert.strictEqual(numbers(dom).at(-1), 50);
        assert.strictEqual(spacerHeights(dom).length, 2);
      });
    });

    it('puts a refresh back at the scroll position the user was at', () => {
      const { dom } = loadWithLayout();
      const payload = (): MultiTableParseOutcome => ({
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }],
          selectedTable: 'a',
          data: { headers: ['n', 'label'], rows: manyRows(5000), rowCount: 5000, columnCount: 2 },
          capabilities: { refresh: true },
          reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 5000 },
        },
      });
      sendDuckdbData(dom, payload());
      wrapper(dom).scrollTop = 20000; // row index 1000
      sendDuckdbData(dom, payload());
      assert.strictEqual(wrapper(dom).scrollTop, 20000);
      const drawn = numbers(dom);
      assert.ok(drawn[0] <= 1001 && drawn.at(-1)! >= 1020, `the window around row 1000 is drawn, got ${drawn[0]}..${drawn.at(-1)}`);
    });

    it('windows a SQL result too', () => {
      const { dom, postedMessages } = loadWithLayout();
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }],
          selectedTable: 'a',
          data: { headers: ['n', 'label'], rows: [['1', 'x']], rowCount: 1, columnCount: 2 },
          capabilities: { refresh: true, query: true },
        },
      });
      doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      doc(dom).querySelector<HTMLTextAreaElement>('.query-input')!.value = 'select 1';
      doc(dom).querySelector<HTMLTextAreaElement>('.query-input')!.dispatchEvent(new dom.window.Event('input'));
      doc(dom).querySelector<HTMLButtonElement>('.query-run')!.click();
      const seq = (postedMessages.filter((m) => (m as { type: string }).type === 'run-query').at(-1) as { seq: number }).seq;
      dom.window.dispatchEvent(
        new dom.window.MessageEvent('message', {
          data: { type: 'query-data', payload: { seq, data: { headers: ['n', 'label'], rows: manyRows(4000), rowCount: 4000, columnCount: 2 }, truncated: false, elapsedMs: 5 } },
        })
      );
      assert.strictEqual(doc(dom).querySelectorAll('.table-area #csv-table tbody tr').length, 52);
    });
  });

  describe('selection', () => {
    const rows = [
      ['1', 'a', '10'],
      ['2', 'b', '20.5'],
      ['3', 'c', 'x'],
      ['4', 'd', '40'],
      ['5', 'e', ''],
    ];
    const doc = (dom: JSDOM) => dom.window.document;

    function open(data: string[][] = rows) {
      const loaded = loadWebview();
      sendCsvData(loaded.dom, {
        success: true,
        errors: [],
        data: { headers: ['n', 'label', 'score'], rows: data, rowCount: data.length, columnCount: 3 },
      });
      return loaded;
    }
    const body = (dom: JSDOM) => doc(dom).querySelector<HTMLTableSectionElement>('#csv-table tbody')!;
    const cell = (dom: JSDOM, r: number, c: number) => body(dom).rows[r].cells[c + 1];
    const gutter = (dom: JSDOM, r: number) => body(dom).rows[r].cells[0];
    const header = (dom: JSDOM, c: number) => doc(dom).querySelectorAll<HTMLElement>('#csv-table thead tr:first-child th')[c + 1];
    const colName = (dom: JSDOM, c: number) => header(dom, c).querySelector('.col-name')!;
    const wrapper = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.scroll-wrapper')!;
    const summary = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.selection-summary')!;
    /** The "r,c" of every drawn cell that is selected. */
    const selected = (dom: JSDOM) => {
      const out: string[] = [];
      Array.from(body(dom).rows).forEach((tr, r) => {
        Array.from(tr.cells).slice(1).forEach((td, c) => {
          if (td.classList.contains('is-selected')) { out.push(`${r},${c}`); }
        });
      });
      return out;
    };
    const mouse = (dom: JSDOM, type: string, target: Element, init: Record<string, unknown> = {}) => {
      const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
      target.dispatchEvent(event);
      return event;
    };
    const click = (dom: JSDOM, target: Element, init: Record<string, unknown> = {}) => mouse(dom, 'mousedown', target, init);
    const key = (dom: JSDOM, k: string, init: Record<string, unknown> = {}) => {
      const event = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
      wrapper(dom).dispatchEvent(event);
      return event;
    };
    /** Fires `copy` with a clipboard stub and returns what was put on it (undefined = left alone). */
    function copy(dom: JSDOM): string | undefined {
      let text: string | undefined;
      const event = new dom.window.Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { setData: (_type: string, value: string) => { text = value; } } });
      doc(dom).dispatchEvent(event);
      return text;
    }

    describe('with the mouse', () => {
      it('selects a cell on click and replaces the selection on the next click', () => {
        const { dom } = open();
        click(dom, cell(dom, 1, 1));
        assert.deepStrictEqual(selected(dom), ['1,1']);
        assert.ok(cell(dom, 1, 1).classList.contains('is-cursor'));
        click(dom, cell(dom, 3, 2));
        assert.deepStrictEqual(selected(dom), ['3,2']);
        assert.strictEqual(summary(dom).hidden, true, 'one cell needs no summary');
      });

      it('takes keyboard focus and stops the native text selection', () => {
        const { dom } = open();
        const event = click(dom, cell(dom, 0, 0));
        assert.strictEqual(event.defaultPrevented, true);
        assert.strictEqual(doc(dom).activeElement, wrapper(dom));
      });

      it('selects a whole row from its number, and a whole column from its name', () => {
        const { dom } = open();
        click(dom, gutter(dom, 2));
        assert.deepStrictEqual(selected(dom), ['2,0', '2,1', '2,2']);
        assert.ok(gutter(dom, 2).classList.contains('is-selected'));
        click(dom, colName(dom, 1));
        assert.deepStrictEqual(selected(dom), ['0,1', '1,1', '2,1', '3,1', '4,1']);
        assert.ok(header(dom, 1).classList.contains('is-selected'));
        assert.ok(!gutter(dom, 2).classList.contains('is-selected'), 'the row highlight is gone');
      });

      it('selects everything from the corner cell', () => {
        const { dom } = open();
        click(dom, doc(dom).querySelector('#csv-table thead th.row-num')!);
        assert.strictEqual(selected(dom).length, 15);
        assert.strictEqual(summary(dom).textContent?.startsWith('15 cells selected'), true);
      });

      it('extends from the anchor with Shift, as a rectangle, a block of rows or a block of columns', () => {
        const { dom } = open();
        click(dom, cell(dom, 1, 0));
        click(dom, cell(dom, 3, 1), { shiftKey: true });
        assert.deepStrictEqual(selected(dom), ['1,0', '1,1', '2,0', '2,1', '3,0', '3,1']);
        click(dom, gutter(dom, 1));
        click(dom, gutter(dom, 3), { shiftKey: true });
        assert.strictEqual(selected(dom).length, 9);
        click(dom, colName(dom, 0));
        click(dom, colName(dom, 1), { shiftKey: true });
        assert.strictEqual(selected(dom).length, 10);
      });

      it('adds further ranges with Cmd or Ctrl', () => {
        const { dom } = open();
        click(dom, cell(dom, 0, 0));
        click(dom, cell(dom, 4, 2), { metaKey: true });
        click(dom, cell(dom, 2, 1), { ctrlKey: true });
        assert.deepStrictEqual(selected(dom), ['0,0', '2,1', '4,2']);
      });

      it('sweeps with a drag, and stops when the button is released', () => {
        const { dom } = open();
        click(dom, cell(dom, 0, 0));
        mouse(dom, 'mousemove', cell(dom, 2, 1), { buttons: 1 });
        assert.deepStrictEqual(selected(dom), ['0,0', '0,1', '1,0', '1,1', '2,0', '2,1']);
        mouse(dom, 'mouseup', cell(dom, 2, 1));
        mouse(dom, 'mousemove', cell(dom, 4, 2), { buttons: 1 });
        assert.strictEqual(selected(dom).length, 6, 'no longer dragging');
      });

      it('sweeps rows when dragging from a row number', () => {
        const { dom } = open();
        click(dom, gutter(dom, 1));
        mouse(dom, 'mousemove', cell(dom, 3, 2), { buttons: 1 });
        assert.strictEqual(selected(dom).length, 9);
        assert.ok(gutter(dom, 3).classList.contains('is-selected'));
      });

      it('leaves Alt+click to the filter, and the filter boxes and the right button alone', () => {
        const { dom } = open();
        click(dom, cell(dom, 1, 1), { altKey: true });
        assert.deepStrictEqual(selected(dom), []);
        click(dom, doc(dom).querySelector('input.col-filter')!);
        assert.deepStrictEqual(selected(dom), []);
        click(dom, cell(dom, 1, 1), { button: 2 });
        assert.deepStrictEqual(selected(dom), []);
      });
    });

    describe('with the keyboard', () => {
      it('leaves the arrow keys to native scrolling until something is selected', () => {
        const { dom } = open();
        assert.strictEqual(key(dom, 'ArrowDown').defaultPrevented, false);
        click(dom, cell(dom, 0, 0));
        assert.strictEqual(key(dom, 'ArrowDown').defaultPrevented, true);
      });

      it('moves the cursor cell and stays inside the table', () => {
        const { dom } = open();
        click(dom, cell(dom, 0, 0));
        key(dom, 'ArrowUp');
        key(dom, 'ArrowLeft');
        assert.deepStrictEqual(selected(dom), ['0,0']);
        key(dom, 'ArrowDown');
        key(dom, 'ArrowRight');
        assert.deepStrictEqual(selected(dom), ['1,1']);
        key(dom, 'End');
        assert.deepStrictEqual(selected(dom), ['1,2']);
        key(dom, 'Home');
        assert.deepStrictEqual(selected(dom), ['1,0']);
        key(dom, 'ArrowDown', { ctrlKey: true });
        assert.deepStrictEqual(selected(dom), ['4,0']);
        key(dom, 'ArrowUp', { metaKey: true });
        assert.deepStrictEqual(selected(dom), ['0,0']);
        for (let i = 0; i < 10; i++) { key(dom, 'ArrowDown'); key(dom, 'ArrowRight'); }
        assert.deepStrictEqual(selected(dom), ['4,2']);
      });

      it('extends with Shift+arrows', () => {
        const { dom } = open();
        click(dom, cell(dom, 1, 1));
        key(dom, 'ArrowDown', { shiftKey: true });
        key(dom, 'ArrowRight', { shiftKey: true });
        assert.deepStrictEqual(selected(dom), ['1,1', '1,2', '2,1', '2,2']);
        key(dom, 'ArrowUp', { shiftKey: true });
        key(dom, 'ArrowLeft', { shiftKey: true });
        assert.deepStrictEqual(selected(dom), ['1,1']);
      });

      it('keeps a row selection whole while Shift+arrows extend it', () => {
        const { dom } = open();
        click(dom, gutter(dom, 1));
        key(dom, 'ArrowDown', { shiftKey: true });
        assert.strictEqual(selected(dom).length, 6);
      });

      it('selects all with Cmd/Ctrl+A, and Escape clears', () => {
        const { dom } = open();
        key(dom, 'a', { metaKey: true });
        assert.strictEqual(selected(dom).length, 15);
        key(dom, 'Escape');
        assert.deepStrictEqual(selected(dom), []);
        assert.strictEqual(summary(dom).hidden, true);
      });

      it('does not take keys typed in a filter box', () => {
        const { dom } = open();
        click(dom, cell(dom, 0, 0));
        const box = doc(dom).querySelector<HTMLInputElement>('input.col-filter')!;
        const event = new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
        box.dispatchEvent(event);
        assert.strictEqual(event.defaultPrevented, false);
        assert.deepStrictEqual(selected(dom), ['0,0']);
      });
    });

    describe('the summary', () => {
      it('counts the cells, and adds the figures when every filled cell is a number', () => {
        const { dom } = open();
        click(dom, cell(dom, 0, 0));
        click(dom, cell(dom, 3, 0), { shiftKey: true }); // 1 2 3 4
        assert.strictEqual(summary(dom).textContent, '4 cells selected · Sum 10 · Avg 2.5 · Min 1 · Max 4');
        assert.strictEqual(summary(dom).hidden, false);
      });

      it('shows only the count once a cell is not a number, and skips blanks in the average', () => {
        const { dom } = open();
        click(dom, colName(dom, 2)); // 10, 20.5, x, 40 and a blank
        assert.strictEqual(summary(dom).textContent, '5 cells selected');
        click(dom, cell(dom, 3, 2));
        click(dom, cell(dom, 4, 2), { shiftKey: true }); // 40 and a blank
        assert.strictEqual(summary(dom).textContent, '2 cells selected · Sum 40 · Avg 40 · Min 40 · Max 40');
      });

      it('does not count a cell twice when two ranges overlap', () => {
        const { dom } = open();
        click(dom, cell(dom, 0, 0));
        click(dom, cell(dom, 1, 0), { shiftKey: true }); // 1, 2
        click(dom, cell(dom, 1, 0), { metaKey: true });
        click(dom, cell(dom, 2, 0), { metaKey: true, shiftKey: true }); // 2, 3 again
        assert.strictEqual(summary(dom).textContent, '3 cells selected · Sum 6 · Avg 2 · Min 1 · Max 3');
      });

      it('is not inside the stats bar', () => {
        const { dom } = open();
        key(dom, 'a', { metaKey: true });
        assert.strictEqual(doc(dom).querySelector('.stats-bar')?.textContent, '5 rows × 3 columns');
      });
    });

    describe('cell text', () => {
      it('draws NULL as a marked, empty cell and keeps it apart from the empty string', () => {
        const { dom } = open([['1', null, '']] as unknown as string[][]);
        const nullCell = cell(dom, 0, 1);
        assert.ok(nullCell.classList.contains('is-null'));
        assert.strictEqual(nullCell.textContent, '');
        assert.strictEqual(nullCell.title, 'NULL');
        assert.ok(!cell(dom, 0, 2).classList.contains('is-null'));
        assert.strictEqual(cell(dom, 0, 2).textContent, '');
      });

      it('keeps spaces and shows tabs and line breaks as glyphs, on one line', () => {
        const { dom } = open([['  pad  ', 'a\tb', 'one\r\ntwo\nthree']]);
        assert.strictEqual(cell(dom, 0, 0).textContent, '  pad  ');
        assert.strictEqual(cell(dom, 0, 1).textContent, 'a→b');
        assert.strictEqual(cell(dom, 0, 2).textContent, 'one↵two↵three');
        assert.strictEqual(cell(dom, 0, 2).querySelectorAll('span.ctrl').length, 2);
        assert.strictEqual(cell(dom, 0, 2).title, 'one\r\ntwo\nthree');
      });

      it('clips a huge value\'s tooltip, not its text', () => {
        const long = 'x'.repeat(5000);
        const { dom } = open([[long, 'b', 'c']]);
        assert.strictEqual(cell(dom, 0, 0).textContent, long);
        assert.strictEqual(cell(dom, 0, 0).title.length, 2001);
      });
    });

    describe('copying', () => {
      it('puts a cell, a block or several blocks on the clipboard as tab-separated text', () => {
        const { dom } = open();
        click(dom, cell(dom, 1, 1));
        assert.strictEqual(copy(dom), 'b');
        click(dom, cell(dom, 0, 0));
        click(dom, cell(dom, 1, 1), { shiftKey: true });
        assert.strictEqual(copy(dom), '1\ta\n2\tb');
        click(dom, cell(dom, 0, 0));
        click(dom, cell(dom, 4, 2), { metaKey: true });
        assert.strictEqual(copy(dom), '1\n');
      });

      it('copies whole rows and whole columns', () => {
        const { dom } = open();
        click(dom, gutter(dom, 3));
        assert.strictEqual(copy(dom), '4\td\t40');
        click(dom, colName(dom, 0));
        assert.strictEqual(copy(dom), '1\n2\n3\n4\n5');
      });

      it('quotes what a spreadsheet would: tabs, line breaks and quotes', () => {
        const { dom } = open([['a\tb', 'line\nbreak', 'say "hi"'], ['plain', '', 'x']]);
        key(dom, 'a', { metaKey: true });
        assert.strictEqual(copy(dom), '"a\tb"\t"line\nbreak"\t"say ""hi"""\nplain\t\tx');
      });

      it('copies NULL as an empty cell, not as the word drawn in it', () => {
        const { dom } = open([['1', null, ''], ['2', 'x', null]] as unknown as string[][]);
        key(dom, 'a', { metaKey: true });
        assert.strictEqual(copy(dom), '1\t\t\n2\tx\t');
      });

      it('adds the column names with Cmd/Ctrl+Shift+C', () => {
        const { dom } = open();
        click(dom, cell(dom, 0, 1));
        click(dom, cell(dom, 1, 2), { shiftKey: true });
        let copied: string | undefined;
        (doc(dom) as unknown as { execCommand: (name: string) => boolean }).execCommand = () => {
          copied = copy(dom);
          return true;
        };
        const event = key(dom, 'C', { metaKey: true, shiftKey: true });
        assert.strictEqual(event.defaultPrevented, true);
        assert.strictEqual(copied, 'label\tscore\na\t10\nb\t20.5');
        assert.strictEqual(copy(dom), 'a\t10\nb\t20.5', 'a plain copy afterwards has no header line');
      });

      it('leaves the clipboard alone with nothing selected, or while a text box has focus', () => {
        const { dom } = open();
        assert.strictEqual(copy(dom), undefined);
        click(dom, cell(dom, 0, 0));
        doc(dom).querySelector<HTMLInputElement>('input.col-filter')!.focus();
        assert.strictEqual(copy(dom), undefined);
      });
    });

    describe('when the rows change', () => {
      it('drops the selection when a filter swaps the rows', () => {
        const { dom, postedMessages } = open();
        click(dom, cell(dom, 0, 0));
        const box = doc(dom).querySelector<HTMLInputElement>('input.col-filter')!;
        box.value = 'a';
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        const seq = (postedMessages.filter((m) => (m as { type: string }).type === 'filter').at(-1) as { seq: number }).seq;
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', { data: { type: 'filter-data', payload: { seq, rows: [rows[0]], matchCount: 1 } } })
        );
        assert.deepStrictEqual(selected(dom), []);
        assert.strictEqual(summary(dom).hidden, true);
      });

      it('keeps the selection through a refresh, cut to the rows that remain', () => {
        const { dom } = loadWebview();
        const payload = (data: string[][]): MultiTableParseOutcome => ({
          success: true,
          errors: [],
          data: {
            tables: [{ name: 'a', type: 'table' }],
            selectedTable: 'a',
            data: { headers: ['n', 'label', 'score'], rows: data, rowCount: data.length, columnCount: 3 },
            capabilities: { refresh: true },
            reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 5 },
          },
        });
        sendDuckdbData(dom, payload(rows));
        click(dom, cell(dom, 1, 0));
        click(dom, cell(dom, 4, 1), { shiftKey: true });
        sendDuckdbData(dom, payload(rows.slice(0, 3)));
        assert.deepStrictEqual(selected(dom), ['1,0', '1,1', '2,0', '2,1']);
      });
    });

    describe('in a large, virtualized table', () => {
      const ROW_HEIGHT = 20;
      const many = Array.from({ length: 5000 }, (_, i) => [String(i + 1), `row ${i + 1}`, String(i)]);
      function openLarge() {
        const loaded = loadWebview();
        const win = loaded.dom.window as unknown as {
          Element: { prototype: { getBoundingClientRect: () => unknown } };
          HTMLElement: { prototype: object };
        };
        win.Element.prototype.getBoundingClientRect = function (this: Element) {
          const height = this.tagName === 'TBODY' ? this.children.length * ROW_HEIGHT : 0;
          return { height, width: 0, top: 0, left: 0, right: 0, bottom: height, x: 0, y: 0 };
        };
        Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', {
          configurable: true,
          get(this: HTMLElement) { return this.classList.contains('scroll-wrapper') ? 400 : 0; },
        });
        sendCsvData(loaded.dom, {
          success: true,
          errors: [],
          data: { headers: ['n', 'label', 'score'], rows: many, rowCount: many.length, columnCount: 3 },
        });
        return loaded;
      }

      it('copies rows that are not drawn: the data is copied, not the DOM', () => {
        const { dom } = openLarge();
        key(dom, 'a', { metaKey: true });
        const lines = (copy(dom) ?? '').split('\n');
        assert.strictEqual(lines.length, 5000);
        assert.strictEqual(lines[4999], '5000\trow 5000\t4999');
        assert.strictEqual(summary(dom).textContent, '15,000 cells selected');
      });

      // The first row of a windowed body is its top spacer.
      const drawnCell = (dom: JSDOM, r: number, c: number) => body(dom).rows[r + 1].cells[c + 1];
      const drawnGutter = (dom: JSDOM, r: number) => body(dom).rows[r + 1].cells[0];

      it('follows the cursor with the keyboard, drawing the rows it scrolls to', () => {
        const { dom } = openLarge();
        click(dom, drawnCell(dom, 0, 0));
        for (let i = 0; i < 6; i++) { key(dom, 'PageDown'); } // 19 rows a page: row index 114
        assert.strictEqual(wrapper(dom).scrollTop > 0, true, 'the table scrolled to keep the cursor in view');
        const cursor = doc(dom).querySelector('#csv-table td.is-cursor')!;
        assert.ok(cursor, 'the cursor cell is drawn and marked');
        assert.strictEqual((cursor.parentElement as HTMLTableRowElement).cells[0].textContent, '115');
      });

      it('keeps a row selection painted when the window moves away and back', async () => {
        const { dom } = openLarge();
        click(dom, drawnGutter(dom, 2));
        const scrollTo = async (top: number) => {
          wrapper(dom).scrollTop = top;
          wrapper(dom).dispatchEvent(new dom.window.Event('scroll'));
          await new Promise((resolve) => setTimeout(resolve, 10));
        };
        await scrollTo(50000);
        assert.strictEqual(selected(dom).length, 0, 'row 3 is not drawn any more');
        await scrollTo(0);
        assert.strictEqual(selected(dom).length, 3, 'and it is painted again when it is');
      });
    });
  });

  describe('sql highlighting', () => {
    const doc = (dom: JSDOM) => dom.window.document;

    function openBox(text = '') {
      const loaded = loadWebview();
      sendDuckdbData(loaded.dom, {
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }],
          selectedTable: 'a',
          data: { headers: ['id'], rows: [['1']], rowCount: 1, columnCount: 1 },
          capabilities: { refresh: true, query: true },
          querySuggestion: text,
        },
      });
      doc(loaded.dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      return loaded;
    }
    const input = (dom: JSDOM) => doc(dom).querySelector<HTMLTextAreaElement>('.query-input')!;
    const layer = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.query-highlight')!;
    function type(dom: JSDOM, text: string) {
      input(dom).value = text;
      input(dom).dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    }
    /** The coloured pieces of the layer as [kind, text]; text outside any span is `plain`. */
    function pieces(dom: JSDOM): Array<[string, string]> {
      return Array.from(layer(dom).childNodes).map((node): [string, string] => {
        const span = node as HTMLElement;
        const kind = span.className ? span.className.replace('sql-', '') : 'plain';
        return [kind, node.textContent ?? ''];
      });
    }
    const colored = (dom: JSDOM) => pieces(dom).filter(([kind]) => kind !== 'plain');

    it('draws a coloured copy of the text under the box, which the screen reader ignores', () => {
      const { dom } = openBox('select 1');
      assert.strictEqual(layer(dom).getAttribute('aria-hidden'), 'true');
      assert.strictEqual(layer(dom).textContent, 'select 1');
      assert.ok(layer(dom).nextElementSibling === input(dom), 'the real control is the textarea, drawn above');
      assert.strictEqual(input(dom).getAttribute('wrap'), 'off');
    });

    it('colours keywords, names before a bracket, numbers, strings, comments, types and constants', () => {
      const { dom } = openBox('');
      type(dom, "SELECT count(*), 12.5, 'a b', \"Col\" FROM t -- note\nWHERE x::INTEGER IS NOT NULL /* c */");
      assert.deepStrictEqual(colored(dom), [
        ['keyword', 'SELECT'],
        ['function', 'count'],
        ['operator', '*'],
        ['number', '12.5'],
        ['string', "'a b'"],
        ['identifier', '"Col"'],
        ['keyword', 'FROM'],
        ['comment', '-- note'],
        ['keyword', 'WHERE'],
        ['operator', '::'],
        ['type', 'INTEGER'],
        ['keyword', 'IS'],
        ['keyword', 'NOT'],
        ['constant', 'NULL'],
        ['comment', '/* c */'],
      ]);
    });

    it('is case-insensitive about keywords and leaves ordinary names plain', () => {
      const { dom } = openBox('');
      type(dom, 'Select Name, selected from People');
      assert.deepStrictEqual(colored(dom), [['keyword', 'Select'], ['keyword', 'from']]);
    });

    it('keeps a keyword a keyword before a bracket, and a type a type', () => {
      const { dom } = openBox('');
      type(dom, 'x IN (1) CAST(y AS DECIMAL(10, 2))');
      assert.deepStrictEqual(
        colored(dom).filter(([kind]) => kind === 'keyword' || kind === 'type' || kind === 'function'),
        [['keyword', 'IN'], ['keyword', 'CAST'], ['keyword', 'AS'], ['type', 'DECIMAL']]
      );
    });

    it('reads a doubled quote as part of the string or name, not its end', () => {
      const { dom } = openBox('');
      type(dom, `'it''s' "a""b" 'x'`);
      assert.deepStrictEqual(colored(dom), [['string', "'it''s'"], ['identifier', '"a""b"'], ['string', "'x'"]]);
    });

    it('colours an unterminated string, block comment or dollar string to the end', () => {
      for (const [text, kind] of [["select 'abc", 'string'], ['select /* abc', 'comment'], ['select $$ abc', 'string'], ['select "abc', 'identifier']] as const) {
        const { dom } = openBox('');
        type(dom, text);
        assert.strictEqual(colored(dom).at(-1)?.[0], kind, text);
        assert.strictEqual(layer(dom).textContent, text);
      }
    });

    it('colours numbers in the forms SQL has them', () => {
      const { dom } = openBox('');
      type(dom, '1 2.5 .5 1e10 2.5E-3 0xFF');
      assert.deepStrictEqual(colored(dom).map(([, text]) => text), ['1', '2.5', '.5', '1e10', '2.5E-3', '0xFF']);
      assert.ok(colored(dom).every(([kind]) => kind === 'number'));
    });

    it('does not take digits inside a name for a number', () => {
      const { dom } = openBox('');
      type(dom, 'col1 t2.c3 x_1');
      assert.deepStrictEqual(colored(dom), []);
    });

    it('always reproduces the text exactly, whatever it holds', () => {
      const { dom } = openBox('');
      const samples = [
        '', ' ', '\n', 'select\n\n', "'", '"', '/*', '--', '$$', '$', '.', '..', '::', '-', 'a.b."c d".e',
        'sélèct 日本語 “quoted” 😀 from t', "it's", 'x\t\ty', '1.2.3', '0x', 'e1', '<>!=||', '\r\n',
        'select * from "a""b" where \'x\' = \'it\'\'s\' -- c\n/* d */ limit 5;',
      ];
      for (const text of samples) {
        type(dom, text);
        // What the box holds (a textarea turns "\r\n" into "\n" itself).
        const held = input(dom).value;
        const expected = held.endsWith('\n') ? held + ' ' : held;
        assert.strictEqual(layer(dom).textContent, expected, JSON.stringify(text));
      }
    });

    it('gives a text that ends in a line break one more character, so the last line is not lost', () => {
      const { dom } = openBox('');
      type(dom, 'select 1\n');
      assert.strictEqual(layer(dom).textContent, 'select 1\n ');
    });

    it('treats what is typed as text, never as markup', () => {
      const { dom } = openBox('');
      type(dom, '<img src=x onerror=alert(1)> \'<b>x</b>\' -- <script>');
      assert.strictEqual(layer(dom).querySelector('img, b, script'), null);
      assert.strictEqual(layer(dom).textContent, '<img src=x onerror=alert(1)> \'<b>x</b>\' -- <script>');
    });

    it('follows every edit, and keeps the layer scrolled with the box', () => {
      const { dom } = openBox('select 1');
      type(dom, 'select 2 from t');
      assert.strictEqual(layer(dom).textContent, 'select 2 from t');
      input(dom).scrollTop = 40;
      input(dom).scrollLeft = 25;
      input(dom).dispatchEvent(new dom.window.Event('scroll'));
      assert.strictEqual(layer(dom).scrollTop, 40);
      assert.strictEqual(layer(dom).scrollLeft, 25);
    });

    it('draws the starting text on opening, and again after a refresh rebuilds the box', () => {
      const { dom } = openBox('select 1');
      type(dom, 'select max(x) from t');
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }],
          selectedTable: 'a',
          data: { headers: ['id'], rows: [['1']], rowCount: 1, columnCount: 1 },
          capabilities: { refresh: true, query: true },
          reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 1 },
        },
      });
      assert.strictEqual(layer(dom).textContent, 'select max(x) from t');
      assert.deepStrictEqual(colored(dom).map(([kind]) => kind), ['keyword', 'function', 'keyword']);
    });

    it('draws a very long text a frame later instead of on every keystroke', async () => {
      const { dom } = openBox('');
      const long = 'select 1, '.repeat(3000); // 30,000 characters
      type(dom, long);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.strictEqual(layer(dom).textContent, long);
    });

    describe('theme colours from the host', () => {
      const root = (dom: JSDOM) => doc(dom).documentElement;
      const send = (dom: JSDOM, colors: unknown) =>
        dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'sql-theme', colors } }));
      const value = (dom: JSDOM, kind: string) => root(dom).style.getPropertyValue(`--sql-${kind}`);

      it('sets one variable per valid colour, which the stylesheet reads', () => {
        const { dom } = openBox('');
        send(dom, { keyword: '#c586c0', string: '#ce9178', comment: '#6a9955cc' });
        assert.strictEqual(value(dom, 'keyword'), '#c586c0');
        assert.strictEqual(value(dom, 'string'), '#ce9178');
        assert.strictEqual(value(dom, 'comment'), '#6a9955cc');
        assert.strictEqual(value(dom, 'number'), '', 'a kind the theme does not colour keeps the default');
      });

      it('ignores anything that is not a plain hex colour, so a message cannot inject CSS', () => {
        const { dom } = openBox('');
        send(dom, {
          keyword: 'red',
          function: 'url(https://x/y)',
          string: '#fff; background: red',
          number: 5,
          comment: null,
          type: '#12',
          operator: { a: 1 },
          unknown: '#ffffff',
        });
        for (const kind of ['keyword', 'function', 'string', 'number', 'comment', 'type', 'operator', 'identifier', 'constant']) {
          assert.strictEqual(value(dom, kind), '', kind);
        }
        assert.strictEqual(root(dom).style.getPropertyValue('--sql-unknown'), '');
      });

      it('replaces the colours when the theme changes, and clears those the new theme lacks', () => {
        const { dom } = openBox('');
        send(dom, { keyword: '#111111', string: '#222222' });
        send(dom, { keyword: '#333333' });
        assert.strictEqual(value(dom, 'keyword'), '#333333');
        assert.strictEqual(value(dom, 'string'), '');
        send(dom, undefined);
        assert.strictEqual(value(dom, 'keyword'), '');
      });

      it('works before the SQL box has ever been opened', () => {
        const { dom } = loadWebview();
        send(dom, { keyword: '#abcdef' });
        assert.strictEqual(value(dom, 'keyword'), '#abcdef');
      });
    });
  });
});

describe('webview main.js in-table find', () => {
  afterEach(closeWebviews);

  const doc = (dom: JSDOM) => dom.window.document;
  const people = (): ParsedTable => ({
    headers: ['name', 'city'],
    rows: [
      ['Alice', 'Rome'],
      ['Bob', 'Paris'],
      ['Carol', 'rome'],
    ],
    rowCount: 3,
    columnCount: 2,
  });

  /** Statistics are never answered: they are not what is under test. */
  function open(data: ParsedTable = people()) {
    const loaded = loadWebview(undefined, null);
    sendCsvData(loaded.dom, { success: true, errors: [], data });
    return loaded;
  }

  const bar = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.find-bar')!;
  const box = (dom: JSDOM) => doc(dom).querySelector<HTMLInputElement>('.find-input')!;
  const status = (dom: JSDOM) => doc(dom).querySelector('.find-status')!.textContent;
  const wrapper = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.scroll-wrapper')!;
  const caseButton = (dom: JSDOM) => doc(dom).querySelector<HTMLButtonElement>('.find-case')!;
  const body = (dom: JSDOM) => doc(dom).querySelector<HTMLTableSectionElement>('#csv-table tbody')!;
  const cell = (dom: JSDOM, r: number, c: number) => body(dom).rows[r].cells[c + 1];
  /** The text of every highlighted match, column names first, then rows in order. */
  const matches = (dom: JSDOM) =>
    Array.from(doc(dom).querySelectorAll('#csv-table th.is-find-match, #csv-table td.is-find-match')).map((e) => e.textContent);
  const current = (dom: JSDOM) => doc(dom).querySelector('#csv-table .is-find-current')?.textContent;
  const press = (dom: JSDOM, target: EventTarget, k: string, init: KeyboardEventInit = {}) => {
    const event = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const openBar = (dom: JSDOM) => press(dom, wrapper(dom), 'f', { ctrlKey: true });
  const typeInBox = (dom: JSDOM, text: string) => {
    box(dom).value = text;
    box(dom).dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  /** Opens the bar if need be, types and presses Enter, which does not wait for the typing pause. */
  const search = (dom: JSDOM, text: string) => {
    if (bar(dom).hidden) { openBar(dom); }
    typeInBox(dom, text);
    press(dom, box(dom), 'Enter');
  };
  const click = (dom: JSDOM, target: Element) =>
    target.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  const filterRequests = (posted: unknown[]) =>
    posted.filter((m) => (m as { type: string }).type === 'filter') as Array<{ seq: number }>;
  const replyFilter = (dom: JSDOM, payload: unknown) =>
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'filter-data', payload } }));

  describe('the bar', () => {
    it('sits between the stats line and the grid, hidden, labelled and empty', () => {
      const { dom } = open();
      assert.strictEqual(bar(dom).hidden, true);
      assert.strictEqual(bar(dom).previousElementSibling, doc(dom).querySelector('.stats-header'));
      assert.strictEqual(bar(dom).nextElementSibling, wrapper(dom));
      assert.strictEqual(bar(dom).getAttribute('role'), 'search');
      assert.strictEqual(box(dom).getAttribute('aria-label'), 'Find in table');
      assert.strictEqual(caseButton(dom).getAttribute('aria-pressed'), 'false');
      assert.strictEqual(status(dom), '');
      assert.strictEqual(doc(dom).querySelector('.find-status')!.getAttribute('role'), 'status');
    });

    it('opens on Ctrl+F or Cmd+F, focuses the box, and keeps the key from the page', () => {
      const { dom } = open();
      const seen: string[] = [];
      dom.window.addEventListener('keydown', (e) => seen.push((e as KeyboardEvent).key));
      for (const init of [{ ctrlKey: true }, { metaKey: true }]) {
        const event = press(dom, wrapper(dom), 'f', init);
        assert.strictEqual(event.defaultPrevented, true);
        assert.strictEqual(bar(dom).hidden, false);
        assert.strictEqual(doc(dom).activeElement, box(dom));
        wrapper(dom).focus();
        bar(dom).hidden = true;
      }
      assert.deepStrictEqual(seen, [], 'VS Code, which listens on the window, never sees it');
    });

    it('selects the text already in the box when it is opened again', () => {
      const { dom } = open();
      search(dom, 'rome');
      wrapper(dom).focus();
      openBar(dom);
      assert.strictEqual(doc(dom).activeElement, box(dom));
      assert.strictEqual(box(dom).selectionStart, 0);
      assert.strictEqual(box(dom).selectionEnd, 4);
    });

    it('leaves other keys alone: Ctrl+G, Ctrl+Shift+F, Alt+Ctrl+F', () => {
      const { dom } = open();
      const seen: string[] = [];
      dom.window.addEventListener('keydown', (e) => seen.push((e as KeyboardEvent).key));
      for (const [k, init] of [['g', { ctrlKey: true }], ['f', { ctrlKey: true, shiftKey: true }], ['f', { ctrlKey: true, altKey: true }]] as const) {
        assert.strictEqual(press(dom, wrapper(dom), k, init).defaultPrevented, false);
      }
      assert.strictEqual(bar(dom).hidden, true);
      assert.strictEqual(seen.length, 3);
    });

    it('does nothing from the SQL box, whose text is not the table', () => {
      const { dom } = loadWebview(undefined, null);
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }],
          selectedTable: 'a',
          data: people(),
          capabilities: { query: true },
          querySuggestion: 'select 1',
        },
      });
      const sql = doc(dom).querySelector<HTMLElement>('.query-input')!;
      assert.strictEqual(press(dom, sql, 'f', { ctrlKey: true }).defaultPrevented, false);
      assert.strictEqual(bar(dom).hidden, true);
      assert.strictEqual(press(dom, wrapper(dom), 'f', { ctrlKey: true }).defaultPrevented, true);
      assert.strictEqual(bar(dom).hidden, false);
    });

    it('closes an open table picker, so one popup is not left over the bar', () => {
      const { dom } = loadWebview(undefined, null);
      sendSqliteData(dom, {
        success: true,
        errors: [],
        data: { tables: [{ name: 'a', type: 'table' }, { name: 'b', type: 'table' }], selectedTable: 'a', data: people() },
      });
      const app = doc(dom).getElementById('app')!;
      const popup = openPickerPopup(app);
      assert.strictEqual(press(dom, pickerSearch(popup), 'f', { ctrlKey: true }).defaultPrevented, true);
      assert.strictEqual(app.querySelector('.table-picker-popup'), null);
      assert.strictEqual(bar(dom).hidden, false);
      assert.strictEqual(doc(dom).activeElement, box(dom));
    });

    it('is not there when there is no table to search', () => {
      const { dom } = loadWebview(undefined, null);
      sendCsvData(dom, { success: false, errors: [{ message: 'bad file' } as never] });
      assert.strictEqual(press(dom, doc(dom).body, 'f', { ctrlKey: true }).defaultPrevented, false);
      assert.strictEqual(doc(dom).querySelector('.find-bar'), null);
    });
  });

  describe('matching', () => {
    it('finds text anywhere in a cell, whatever its case, and selects the first match', () => {
      const { dom } = open();
      search(dom, 'rome');
      assert.deepStrictEqual(matches(dom), ['Rome', 'rome']);
      assert.strictEqual(current(dom), 'Rome');
      assert.strictEqual(status(dom), '1 of 2');
      assert.ok(cell(dom, 0, 1).classList.contains('is-cursor'));
      assert.ok(cell(dom, 0, 1).classList.contains('is-selected'));
      search(dom, 'ar');
      assert.deepStrictEqual(matches(dom), ['Paris', 'Carol']);
    });

    it('matches case only with Match case, by button or Alt+C', () => {
      const { dom } = open();
      search(dom, 'rome');
      caseButton(dom).click();
      assert.strictEqual(caseButton(dom).getAttribute('aria-pressed'), 'true');
      assert.deepStrictEqual(matches(dom), ['rome']);
      assert.strictEqual(status(dom), '1 of 1');
      const event = press(dom, box(dom), 'ç', { altKey: true, code: 'KeyC' });
      assert.strictEqual(event.defaultPrevented, true);
      assert.strictEqual(caseButton(dom).getAttribute('aria-pressed'), 'false');
      assert.deepStrictEqual(matches(dom), ['Rome', 'rome']);
      assert.strictEqual(status(dom), '2 of 2', 'from the match it was on');
    });

    it('takes the text as typed: not trimmed, and a NULL cell never matches', () => {
      const { dom } = open({
        headers: ['name', 'city'],
        rows: [
          [null, 'a b'],
          ['x', null],
        ],
        rowCount: 2,
        columnCount: 2,
      });
      search(dom, 'a ');
      assert.deepStrictEqual(matches(dom), ['a b']);
      search(dom, 'null');
      assert.strictEqual(status(dom), 'No results');
      search(dom, '  ');
      assert.strictEqual(status(dom), 'No results', 'two spaces are not "blank": they are searched for');
    });

    it('finds column names first, and selects the column', () => {
      const { dom } = open();
      search(dom, 'e');
      assert.strictEqual(status(dom), '1 of 4');
      assert.strictEqual(current(dom), 'name');
      const th = doc(dom).querySelector('#csv-table thead tr:first-child th:nth-child(2)')!;
      assert.ok(th.classList.contains('is-find-current'));
      assert.ok(th.classList.contains('is-selected'), 'the whole column is selected');
      press(dom, box(dom), 'Enter');
      assert.strictEqual(status(dom), '2 of 4');
      assert.strictEqual(current(dom), 'Alice');
      assert.ok(!th.classList.contains('is-selected'));
      assert.ok(th.classList.contains('is-find-match'), 'still marked as a match');
    });

    it('shows "No results", marks the box, and disables the arrows', () => {
      const { dom } = open();
      search(dom, 'zzz');
      assert.strictEqual(status(dom), 'No results');
      assert.ok(box(dom).classList.contains('is-no-match'));
      assert.strictEqual(doc(dom).querySelector<HTMLButtonElement>('.find-next')!.disabled, true);
      assert.strictEqual(doc(dom).querySelector<HTMLButtonElement>('.find-prev')!.disabled, true);
      assert.deepStrictEqual(matches(dom), []);
      press(dom, box(dom), 'Enter');
      assert.strictEqual(doc(dom).querySelector('#csv-table .is-selected'), null, 'nothing to go to');
      search(dom, 'rome');
      assert.ok(!box(dom).classList.contains('is-no-match'));
      assert.strictEqual(doc(dom).querySelector<HTMLButtonElement>('.find-next')!.disabled, false);
    });

    it('treats what is typed and what is found as text, never as markup', () => {
      const { dom } = open({ headers: ['a', 'b'], rows: [['<b>bold</b>', 'x']], rowCount: 1, columnCount: 2 });
      search(dom, '<b>');
      assert.deepStrictEqual(matches(dom), ['<b>bold</b>']);
      assert.strictEqual(doc(dom).querySelectorAll('td b').length, 0);
      search(dom, '<img src=x onerror=alert(1)>');
      assert.strictEqual(status(dom), 'No results');
      assert.strictEqual(doc(dom).querySelectorAll('img').length, 0);
    });

    it('searches after a short pause in typing, and clears at once when the box is emptied', async () => {
      const { dom } = open();
      openBar(dom);
      typeInBox(dom, 'rome');
      assert.strictEqual(status(dom), '', 'not yet');
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.strictEqual(status(dom), '1 of 2');
      typeInBox(dom, '');
      assert.strictEqual(status(dom), '');
      assert.deepStrictEqual(matches(dom), []);
    });
  });

  describe('moving between matches', () => {
    it('goes forward on Enter and back on Shift+Enter, wrapping at the ends', () => {
      const { dom } = open();
      search(dom, 'e');
      assert.deepStrictEqual(matches(dom), ['name', 'Alice', 'Rome', 'rome']);
      press(dom, box(dom), 'Enter');
      press(dom, box(dom), 'Enter');
      press(dom, box(dom), 'Enter');
      assert.strictEqual(status(dom), '4 of 4');
      assert.strictEqual(current(dom), 'rome');
      press(dom, box(dom), 'Enter');
      assert.strictEqual(status(dom), '1 of 4', 'wraps to the first');
      press(dom, box(dom), 'Enter', { shiftKey: true });
      assert.strictEqual(status(dom), '4 of 4', 'and back to the last');
      press(dom, box(dom), 'Enter', { shiftKey: true });
      assert.strictEqual(status(dom), '3 of 4');
    });

    it('goes to the first match on Enter right after typing, not the second', () => {
      const { dom } = open();
      openBar(dom);
      typeInBox(dom, 'rome');
      press(dom, box(dom), 'Enter');
      assert.strictEqual(status(dom), '1 of 2');
      press(dom, box(dom), 'Enter');
      assert.strictEqual(status(dom), '2 of 2');
    });

    it('does not move on Enter that only confirms an IME composition', () => {
      const { dom } = open();
      search(dom, 'e');
      press(dom, box(dom), 'Enter', { isComposing: true });
      assert.strictEqual(status(dom), '1 of 4');
    });

    it('has arrow buttons that do the same', () => {
      const { dom } = open();
      search(dom, 'rome');
      doc(dom).querySelector<HTMLButtonElement>('.find-next')!.click();
      assert.strictEqual(status(dom), '2 of 2');
      doc(dom).querySelector<HTMLButtonElement>('.find-prev')!.click();
      assert.strictEqual(status(dom), '1 of 2');
    });

    it('steps with F3 and Shift+F3 from the table, and with Cmd+G, but not Ctrl+G', () => {
      const { dom } = open();
      search(dom, 'rome');
      wrapper(dom).focus();
      assert.strictEqual(press(dom, wrapper(dom), 'F3').defaultPrevented, true);
      assert.strictEqual(status(dom), '2 of 2');
      press(dom, wrapper(dom), 'F3', { shiftKey: true });
      assert.strictEqual(status(dom), '1 of 2');
      press(dom, wrapper(dom), 'g', { metaKey: true });
      assert.strictEqual(status(dom), '2 of 2');
      press(dom, wrapper(dom), 'g', { metaKey: true, shiftKey: true });
      assert.strictEqual(status(dom), '1 of 2');
      assert.strictEqual(press(dom, wrapper(dom), 'g', { ctrlKey: true }).defaultPrevented, false);
      assert.strictEqual(status(dom), '1 of 2');
    });

    it('starts from the cell the user selected, not from where the last search left off', () => {
      const { dom } = open();
      click(dom, cell(dom, 2, 0));
      search(dom, 'o');
      assert.deepStrictEqual(matches(dom), ['Rome', 'Bob', 'Carol', 'rome']);
      assert.strictEqual(current(dom), 'Carol', 'the first match at or after the selected cell');
      click(dom, cell(dom, 1, 0));
      press(dom, box(dom), 'Enter', { shiftKey: true });
      assert.strictEqual(current(dom), 'Rome', 'the one before the new selection');
      assert.strictEqual(status(dom), '1 of 4');
    });

    it('opens on the last text and steps when F3 is pressed with the bar closed', () => {
      const { dom } = open();
      search(dom, 'rome');
      press(dom, box(dom), 'Escape');
      assert.strictEqual(bar(dom).hidden, true);
      press(dom, wrapper(dom), 'F3');
      assert.strictEqual(bar(dom).hidden, false);
      assert.strictEqual(box(dom).value, 'rome');
      assert.notStrictEqual(doc(dom).activeElement, box(dom), 'the focus stays on the table');
      assert.strictEqual(status(dom), '2 of 2');
    });

    it('opens and focuses the bar on F3 when there is nothing to look for yet', () => {
      const { dom } = open();
      press(dom, wrapper(dom), 'F3');
      assert.strictEqual(bar(dom).hidden, false);
      assert.strictEqual(doc(dom).activeElement, box(dom));
    });
  });

  describe('closing', () => {
    it('closes on Escape, clears the highlights, returns to the table and keeps the selection', () => {
      const { dom } = open();
      search(dom, 'rome');
      const seen: string[] = [];
      dom.window.addEventListener('keydown', (e) => seen.push((e as KeyboardEvent).key));
      const event = press(dom, box(dom), 'Escape');
      assert.strictEqual(event.defaultPrevented, true);
      assert.deepStrictEqual(seen, []);
      assert.strictEqual(bar(dom).hidden, true);
      assert.deepStrictEqual(matches(dom), []);
      assert.strictEqual(doc(dom).querySelector('.is-find-current'), null);
      assert.strictEqual(doc(dom).activeElement, wrapper(dom));
      assert.ok(cell(dom, 0, 1).classList.contains('is-cursor'), 'the last match stays selected');
    });

    it('closes with its button, and clears a highlighted column name too', () => {
      const { dom } = open();
      search(dom, 'name');
      assert.ok(doc(dom).querySelector('#csv-table thead .is-find-match'));
      doc(dom).querySelector<HTMLButtonElement>('.find-close')!.click();
      assert.strictEqual(bar(dom).hidden, true);
      assert.strictEqual(doc(dom).querySelector('.is-find-match'), null);
      assert.strictEqual(doc(dom).activeElement, wrapper(dom));
    });

    it('remembers the text, and counts again without moving, when it is reopened', () => {
      const { dom } = open();
      search(dom, 'rome');
      press(dom, box(dom), 'Escape');
      openBar(dom);
      assert.strictEqual(box(dom).value, 'rome');
      assert.strictEqual(status(dom), '2 matches');
      assert.deepStrictEqual(matches(dom), ['Rome', 'rome']);
    });

    it('stops highlighting and counting once closed, whatever the rows do', () => {
      const { dom, postedMessages } = open();
      search(dom, 'rome');
      press(dom, box(dom), 'Escape');
      doc(dom).querySelectorAll<HTMLButtonElement>('#csv-table thead button.col-sort')[0].click();
      replyFilter(dom, { seq: filterRequests(postedMessages).at(-1)!.seq, rows: [['Carol', 'rome']], matchCount: 3 });
      assert.deepStrictEqual(matches(dom), []);
    });
  });

  describe('when the rows change', () => {
    it('searches the rows a filter or sort reply brings, without moving the selection', () => {
      const { dom, postedMessages } = open();
      search(dom, 'rome');
      doc(dom).querySelectorAll<HTMLButtonElement>('#csv-table thead button.col-sort')[1].click();
      replyFilter(dom, {
        seq: filterRequests(postedMessages).at(-1)!.seq,
        rows: [['Bob', 'Paris'], ['Carol', 'rome'], ['Alice', 'Rome']],
        matchCount: 3,
      });
      assert.deepStrictEqual(matches(dom), ['rome', 'Rome']);
      assert.strictEqual(status(dom), '2 matches', 'it counts, but does not choose one');
      assert.strictEqual(doc(dom).querySelector('#csv-table .is-cursor'), null);
    });

    it('searches only the rows a filter keeps, and all again when it is cleared', () => {
      const { dom, postedMessages } = open();
      search(dom, 'rome');
      const filterBox = doc(dom).querySelector<HTMLInputElement>('#csv-table thead input.col-filter')!;
      filterBox.value = 'carol';
      press(dom, filterBox, 'Enter');
      replyFilter(dom, { seq: filterRequests(postedMessages).at(-1)!.seq, rows: [['Carol', 'rome']], matchCount: 1 });
      assert.deepStrictEqual(matches(dom), ['rome']);
      assert.strictEqual(status(dom), '1 match');
      doc(dom).querySelector<HTMLButtonElement>('.filter-clear')!.click();
      assert.deepStrictEqual(matches(dom), ['Rome', 'rome']);
      assert.strictEqual(status(dom), '2 matches');
    });

    it('keeps the bar, its text and its options through a table switch and a refresh', () => {
      const { dom } = loadWebview(undefined, null);
      const payload = (name: string, rows: ParsedTable['rows'], extra: Partial<MultiTableData> = {}): MultiTableParseOutcome => ({
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }, { name: 'b', type: 'table' }],
          selectedTable: name,
          data: { headers: ['name', 'city'], rows, rowCount: rows.length, columnCount: 2 },
          capabilities: { refresh: true },
          ...extra,
        },
      });
      sendDuckdbData(dom, payload('a', people().rows));
      search(dom, 'rome');
      caseButton(dom).click();
      sendDuckdbData(dom, payload('b', [['Dan', 'Rome'], ['Eve', 'rome']]));
      assert.strictEqual(bar(dom).hidden, false);
      assert.strictEqual(box(dom).value, 'rome');
      assert.strictEqual(caseButton(dom).getAttribute('aria-pressed'), 'true');
      assert.deepStrictEqual(matches(dom), ['rome']);
      assert.strictEqual(status(dom), '1 match');
    });

    it('keeps the focus and caret of the box when a refresh rebuilds the page', () => {
      const { dom } = loadWebview(undefined, null);
      const payload = (extra: Partial<MultiTableData> = {}): MultiTableParseOutcome => ({
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }],
          selectedTable: 'a',
          data: people(),
          capabilities: { refresh: true },
          ...extra,
        },
      });
      sendDuckdbData(dom, payload());
      search(dom, 'rome');
      box(dom).setSelectionRange(1, 3);
      const before = box(dom);
      sendDuckdbData(dom, payload({ reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 3 } }));
      assert.notStrictEqual(box(dom), before, 'the page was rebuilt');
      assert.strictEqual(doc(dom).activeElement, box(dom));
      assert.deepStrictEqual([box(dom).selectionStart, box(dom).selectionEnd], [1, 3]);
      assert.deepStrictEqual(matches(dom), ['Rome', 'rome']);
    });
  });

  describe('rows that are not loaded', () => {
    it('says so when the table has more rows than are shown, and why', () => {
      const { dom } = open({ ...people(), totalRowCount: 10 });
      search(dom, 'rome');
      assert.strictEqual(status(dom), '1 of 2 · in the first 3 rows');
      assert.match(doc(dom).querySelector<HTMLElement>('.find-status')!.title, /tablas\.maxRows/);
      search(dom, 'zzz');
      assert.strictEqual(status(dom), 'No results in the first 3 rows');
    });

    it('says nothing when every row is shown', () => {
      const { dom } = open();
      search(dom, 'rome');
      assert.strictEqual(status(dom), '1 of 2');
      assert.strictEqual(doc(dom).querySelector<HTMLElement>('.find-status')!.title, '');
    });

    it('follows the filter: more matches than rows shown, then all of them shown', () => {
      const { dom, postedMessages } = open();
      search(dom, 'rome');
      const filterBox = doc(dom).querySelector<HTMLInputElement>('#csv-table thead input.col-filter')!;
      filterBox.value = 'r';
      press(dom, filterBox, 'Enter');
      replyFilter(dom, { seq: filterRequests(postedMessages).at(-1)!.seq, rows: [['Carol', 'rome']], matchCount: 50 });
      assert.strictEqual(status(dom), '1 match · in the first 1 rows');
      filterBox.value = 'ro';
      press(dom, filterBox, 'Enter');
      replyFilter(dom, { seq: filterRequests(postedMessages).at(-1)!.seq, rows: [['Carol', 'rome']], matchCount: 1 });
      assert.strictEqual(status(dom), '1 match');
    });

    it('counts a query result that has more rows than it holds as partial', () => {
      const { dom, postedMessages } = loadWebview(undefined, null);
      sendDuckdbData(dom, {
        success: true,
        errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }],
          selectedTable: 'a',
          data: people(),
          capabilities: { refresh: true, query: true },
          querySuggestion: 'select 1',
        },
      });
      doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      doc(dom).querySelector<HTMLButtonElement>('.query-run')!.click();
      const seq = (postedMessages.filter((m) => (m as { type: string }).type === 'run-query').at(-1) as { seq: number }).seq;
      dom.window.dispatchEvent(
        new dom.window.MessageEvent('message', {
          data: {
            type: 'query-data',
            payload: {
              seq,
              data: { headers: ['n', 'label'], rows: [['1', 'alpha'], ['2', 'beta']], rowCount: 2, columnCount: 2 },
              truncated: true,
              elapsedMs: 1,
              result: seq,
              materializedRows: 2,
            },
          },
        })
      );
      assert.ok(doc(dom).querySelector('.table-area .find-bar'), 'a result has its own bar');
      search(dom, 'bet');
      assert.deepStrictEqual(matches(dom), ['beta']);
      assert.strictEqual(status(dom), '1 of 1 · in the first 2 rows');
    });
  });

  describe('a large table', () => {
    const ROW_HEIGHT = 20;
    const VIEWPORT = 400;

    /** A DOM with "layout", so rows are virtualized (as in the row virtualization tests). */
    function openLarge(count: number, label = (i: number) => `row ${i + 1}`) {
      const loaded = loadWebview(undefined, null);
      const win = loaded.dom.window as unknown as {
        Element: { prototype: { getBoundingClientRect: () => unknown } };
        HTMLElement: { prototype: object };
      };
      win.Element.prototype.getBoundingClientRect = function (this: Element) {
        const height = this.tagName === 'TBODY' ? this.children.length * ROW_HEIGHT : 0;
        return { height, width: 0, top: 0, left: 0, right: 0, bottom: height, x: 0, y: 0 };
      };
      Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get(this: HTMLElement) {
          return this.classList.contains('scroll-wrapper') ? VIEWPORT : 0;
        },
      });
      const rows = Array.from({ length: count }, (_, i) => [String(i + 1), label(i)]);
      sendCsvData(loaded.dom, {
        success: true,
        errors: [],
        data: { headers: ['n', 'label'], rows, rowCount: count, columnCount: 2 },
      });
      return loaded;
    }
    const numbers = (dom: JSDOM) =>
      Array.from(doc(dom).querySelectorAll('#csv-table tbody tr:not(.row-spacer) .row-num')).map((td) => Number(td.textContent));
    const scrollTo = async (dom: JSDOM, top: number) => {
      wrapper(dom).scrollTop = top;
      wrapper(dom).dispatchEvent(new dom.window.Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 10));
    };

    it('scrolls to a match that is not drawn, and selects it', () => {
      const { dom } = openLarge(5000);
      assert.ok(!numbers(dom).includes(4000));
      search(dom, 'row 4000');
      assert.strictEqual(status(dom), '1 of 1');
      assert.ok(numbers(dom).includes(4000), 'its row is drawn now');
      assert.strictEqual(current(dom), 'row 4000');
      assert.strictEqual(doc(dom).querySelector('#csv-table td.is-cursor')?.textContent, 'row 4000');
      assert.ok(wrapper(dom).scrollTop > 0);
    });

    it('paints matches on the rows that scroll into view, and not on those that leave', async () => {
      const { dom } = openLarge(5000);
      search(dom, 'row 4000');
      await scrollTo(dom, 0);
      assert.strictEqual(doc(dom).querySelector('#csv-table .is-find-current'), null, 'not drawn, so not painted');
      await scrollTo(dom, 79600);
      assert.strictEqual(current(dom), 'row 4000');
      assert.deepStrictEqual(matches(dom), ['row 4000']);
    });

    it('keeps 20,000 matches and says there are more', () => {
      const { dom } = openLarge(20001, () => 'x');
      search(dom, 'row');
      assert.strictEqual(status(dom), 'No results');
      search(dom, 'x');
      assert.strictEqual(status(dom), '1 of 20,000+');
      press(dom, box(dom), 'Enter', { shiftKey: true });
      assert.strictEqual(status(dom), '20,000 of 20,000+', 'it wraps within what it kept');
    });

    describe('searched in slices', () => {
      /** Like `openLarge`, with the page's timers replaced by ones the test runs by hand. */
      function openSliced(count: number) {
        const loaded = loadWebview(undefined, null);
        const win = loaded.dom.window as unknown as {
          Element: { prototype: { getBoundingClientRect: () => unknown } };
          HTMLElement: { prototype: object };
          setTimeout: (fn: () => void) => number;
          clearTimeout: (id: number) => void;
        };
        const timers = new Map<number, () => void>();
        let nextId = 1;
        win.setTimeout = (fn) => {
          timers.set(nextId, fn);
          return nextId++;
        };
        win.clearTimeout = (id) => {
          timers.delete(id);
        };
        win.Element.prototype.getBoundingClientRect = function (this: Element) {
          const height = this.tagName === 'TBODY' ? this.children.length * ROW_HEIGHT : 0;
          return { height, width: 0, top: 0, left: 0, right: 0, bottom: height, x: 0, y: 0 };
        };
        Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', {
          configurable: true,
          get(this: HTMLElement) {
            return this.classList.contains('scroll-wrapper') ? VIEWPORT : 0;
          },
        });
        const rows = Array.from({ length: count }, (_, i) => [String(i + 1), `row ${i + 1}`]);
        sendCsvData(loaded.dom, {
          success: true,
          errors: [],
          data: { headers: ['n', 'label'], rows, rowCount: count, columnCount: 2 },
        });
        const runAllTimers = () => {
          for (let round = 0; round < 50 && timers.size > 0; round++) {
            const pending = Array.from(timers.values());
            timers.clear();
            pending.forEach((fn) => fn());
          }
        };
        return { ...loaded, runAllTimers, pendingTimers: () => timers.size };
      }

      it('shows "Searching…" until every slice is done, then goes to the match', () => {
        const { dom, runAllTimers, pendingTimers } = openSliced(130000);
        search(dom, 'row 129999');
        assert.strictEqual(status(dom), 'Searching…');
        assert.ok(pendingTimers() > 0);
        assert.strictEqual(doc(dom).querySelector('#csv-table .is-selected'), null, 'nothing moves before the end');
        runAllTimers();
        assert.strictEqual(status(dom), '1 of 1');
        assert.strictEqual(doc(dom).querySelector('#csv-table td.is-cursor')?.textContent, 'row 129999');
        assert.strictEqual(pendingTimers(), 0);
      });

      it('drops a search that a newer one replaced while it ran', () => {
        const { dom, runAllTimers } = openSliced(130000);
        search(dom, 'row 129999');
        assert.strictEqual(status(dom), 'Searching…');
        search(dom, 'row 100000');
        runAllTimers();
        assert.strictEqual(status(dom), '1 of 1');
        assert.strictEqual(doc(dom).querySelector('#csv-table td.is-cursor')?.textContent, 'row 100000');
      });

      it('drops the highlights of the old rows at once when new rows arrive, not after the last slice', () => {
        const { dom, postedMessages, runAllTimers } = openSliced(130000);
        search(dom, 'row 1');
        runAllTimers();
        assert.ok(matches(dom).length > 0, 'the first rows match');
        doc(dom).querySelectorAll<HTMLButtonElement>('#csv-table thead button.col-sort')[1].click();
        const seq = filterRequests(postedMessages).at(-1)!.seq;
        const replacement = Array.from({ length: 130000 }, () => ['0', 'zzz']);
        replyFilter(dom, { seq, rows: replacement, matchCount: replacement.length });
        assert.strictEqual(status(dom), 'Searching…');
        assert.deepStrictEqual(matches(dom), [], 'nothing found yet in the new rows, so nothing is painted');
        runAllTimers();
        assert.strictEqual(status(dom), 'No results');
      });

      it('drops a search whose table was replaced', () => {
        const { dom, runAllTimers } = openSliced(130000);
        search(dom, 'row 129999');
        sendCsvData(dom, { success: true, errors: [], data: people() });
        runAllTimers();
        assert.strictEqual(status(dom), 'No results');
        assert.deepStrictEqual(matches(dom), []);
      });
    });
  });
});

describe('webview main.js sql completion', () => {
  afterEach(closeWebviews);

  const doc = (dom: JSDOM) => dom.window.document;
  const input = (dom: JSDOM) => doc(dom).querySelector<HTMLTextAreaElement>('.query-input')!;
  const popup = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.query-suggest')!;
  const options = (dom: JSDOM) => Array.from(doc(dom).querySelectorAll<HTMLElement>('.query-suggest-option'));
  const labels = (dom: JSDOM) => options(dom).map((o) => o.querySelector('.suggest-name')!.textContent);
  const activeLabel = (dom: JSDOM) => doc(dom).querySelector('.query-suggest-option.active .suggest-name')?.textContent;
  const statusLine = (dom: JSDOM) => doc(dom).querySelector('.query-suggest-status')?.textContent;
  const isOpen = (dom: JSDOM) => !popup(dom).hidden;
  const requests = (posted: unknown[]) =>
    posted.filter((m) => (m as { type: string }).type === 'get-catalog') as Array<{ type: string; seq: number }>;

  const col = (name: string, type: string, sql = name) => ({ name, type, sql });
  const catalog = {
    tables: [
      { schema: 'main', name: 'orders', type: 'table', schemaSql: 'main', sql: 'orders', columns: [col('id', 'INTEGER'), col('customer_id', 'INTEGER'), col('total', 'DOUBLE')] },
      { schema: 'main', name: 'customers', type: 'table', schemaSql: 'main', sql: 'customers', columns: [col('id', 'INTEGER'), col('name', 'VARCHAR'), col('select', 'VARCHAR', '"select"')] },
      { schema: 'main', name: 'v_orders', type: 'view', schemaSql: 'main', sql: 'v_orders', columns: [col('id', 'INTEGER'), col('total', 'DOUBLE')] },
      { schema: 'main_staging', name: 'stg_events', type: 'table', schemaSql: 'main_staging', sql: 'stg_events', columns: [col('id', 'INTEGER'), col('kind', 'VARCHAR')] },
      { schema: 'my schema', name: 'odd "name"', type: 'table', schemaSql: '"my schema"', sql: '"odd ""name"""', columns: [col('v', 'INTEGER')] },
    ],
    functions: ['count', 'sum', 'lower', 'date_trunc', 'range'],
    tableFunctions: ['read_csv', 'range'],
    keywords: ['select', 'from', 'where', 'join', 'group', 'order', 'by', 'limit', 'with', 'as', 'on', 'and', 'or', 'recursive', 'union'],
  };

  const key = (dom: JSDOM, target: EventTarget, k: string, init: KeyboardEventInit = {}) => {
    const event = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const ctrlSpace = (dom: JSDOM) => key(dom, input(dom), ' ', { ctrlKey: true });
  /** The user types the last character of `text` (caret at `caret`, the end by default). */
  const typed = (dom: JSDOM, text: string, caret = text.length) => {
    input(dom).value = text;
    input(dom).setSelectionRange(caret, caret);
    input(dom).dispatchEvent(
      new dom.window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text[caret - 1] })
    );
  };
  const inputOf = (dom: JSDOM, inputType: string, extra: InputEventInit = {}) =>
    input(dom).dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType, ...extra }));
  const replyCatalog = (dom: JSDOM, posted: unknown[], payload: Record<string, unknown> = { catalog }) =>
    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        data: { type: 'catalog-data', payload: { seq: requests(posted).at(-1)!.seq, ...payload } },
      })
    );

  const duckdbPayload = (extra: Partial<MultiTableData> = {}): MultiTableParseOutcome => ({
    success: true,
    errors: [],
    data: {
      tables: [{ name: 'a', type: 'table' }],
      selectedTable: 'a',
      data: { headers: ['id'], rows: [['1']], rowCount: 1, columnCount: 1 },
      capabilities: { refresh: true, query: true },
      querySuggestion: '',
      ...extra,
    },
  });

  /** The page with the SQL box open and no catalog asked for yet. */
  function openBox() {
    const loaded = loadWebview(undefined, null);
    sendDuckdbData(loaded.dom, duckdbPayload());
    doc(loaded.dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
    return loaded;
  }
  /** The page with the catalog already answered. */
  function ready() {
    const loaded = openBox();
    typed(loaded.dom, 's');
    replyCatalog(loaded.dom, loaded.postedMessages);
    key(loaded.dom, input(loaded.dom), 'Escape');
    return loaded;
  }
  /** Puts the caret where `|` is in `marked`, presses Ctrl+Space and returns what the popup lists. */
  function labelsAt(dom: JSDOM, marked: string): Array<string | null> {
    const caret = marked.indexOf('|');
    input(dom).value = marked.slice(0, caret) + marked.slice(caret + 1);
    input(dom).setSelectionRange(caret, caret);
    ctrlSpace(dom);
    return labels(dom);
  }

  describe('asking the host', () => {
    it('does not ask for the catalog until the popup first wants it, then asks once', () => {
      const { dom, postedMessages } = openBox();
      assert.strictEqual(requests(postedMessages).length, 0, 'opening the box asks for nothing');
      typed(dom, 's');
      assert.strictEqual(requests(postedMessages).length, 1);
      assert.ok(Number.isSafeInteger(requests(postedMessages)[0].seq));
      typed(dom, 'se');
      key(dom, input(dom), 'Escape');
      typed(dom, 'sel');
      assert.strictEqual(requests(postedMessages).length, 1, 'still waiting for the first answer');
    });

    it('does not ask when nothing would be offered (inside a string)', () => {
      const { dom, postedMessages } = openBox();
      typed(dom, "select 'ab");
      assert.strictEqual(requests(postedMessages).length, 0);
      assert.strictEqual(isOpen(dom), false);
    });

    it('offers the keywords and says it is loading until the answer comes, then offers the names', () => {
      const { dom, postedMessages } = openBox();
      typed(dom, 'select * from ord');
      assert.strictEqual(statusLine(dom), 'Loading names…');
      assert.deepStrictEqual(options(dom), [], 'nothing to offer yet for a table name');
      assert.strictEqual(isOpen(dom), true);
      replyCatalog(dom, postedMessages);
      assert.deepStrictEqual(labels(dom).slice(0, 2), ['orders', 'v_orders']);
      assert.strictEqual(statusLine(dom), undefined);
    });

    it('offers the static keywords while loading', () => {
      const { dom } = openBox();
      typed(dom, 'sel');
      assert.deepStrictEqual(labels(dom).slice(0, 1), ['select']);
      assert.strictEqual(statusLine(dom), 'Loading names…');
    });

    it('drops an answer that is not to the newest request', () => {
      const { dom, postedMessages } = openBox();
      typed(dom, 'select * from ord');
      dom.window.dispatchEvent(
        new dom.window.MessageEvent('message', { data: { type: 'catalog-data', payload: { seq: 999, catalog } } })
      );
      assert.strictEqual(statusLine(dom), 'Loading names…');
      replyCatalog(dom, postedMessages);
      assert.strictEqual(statusLine(dom), undefined);
    });

    it('asks again after a reload swapped the database', () => {
      const { dom, postedMessages } = ready();
      assert.strictEqual(requests(postedMessages).length, 1);
      sendDuckdbData(dom, duckdbPayload({ reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 1 } }));
      assert.strictEqual(isOpen(dom), false);
      typed(dom, 'select * from ord');
      assert.strictEqual(requests(postedMessages).length, 2);
      assert.strictEqual(statusLine(dom), 'Loading names…');
    });

    it('keeps the catalog through a table pick (the same database)', () => {
      const { dom, postedMessages } = ready();
      sendDuckdbData(dom, duckdbPayload());
      doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      typed(dom, 'select * from ord');
      assert.strictEqual(requests(postedMessages).length, 1);
      assert.deepStrictEqual(labels(dom).slice(0, 1), ['orders']);
    });

    it('says the names are not available when the host cannot tell them', () => {
      const { dom, postedMessages } = openBox();
      typed(dom, 'sel');
      replyCatalog(dom, postedMessages, { error: 'engine failed' });
      assert.strictEqual(statusLine(dom), 'Table and column names are not available');
      assert.strictEqual(doc(dom).querySelector<HTMLElement>('.query-suggest-status')!.title, 'engine failed');
      assert.deepStrictEqual(labels(dom).slice(0, 1), ['select'], 'the keywords are still offered');
    });

    describe('when the host keeps failing', () => {
      const realNow = Date.now;
      let now = 1_000_000;
      beforeEach(() => { now = 1_000_000; Date.now = () => now; });
      afterEach(() => { Date.now = realNow; });

      /** Types `text` a character at a time after `prefix`, answering every request with an error. */
      function typeAndFail(dom: JSDOM, posted: unknown[], prefix: string, text: string) {
        let typedSoFar = prefix;
        for (const ch of text) {
          typedSoFar += ch;
          typed(dom, typedSoFar);
          const last = requests(posted).at(-1);
          if (last && !failed.has(last.seq)) {
            failed.add(last.seq);
            dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'catalog-data', payload: { seq: last.seq, error: 'Could not read the file' } } }));
          }
        }
      }
      const failed = new Set<number>();
      beforeEach(() => failed.clear());

      it('asks once, not for every keystroke, even where nothing static can be offered', () => {
        const { dom, postedMessages } = openBox();
        typeAndFail(dom, postedMessages, 'select * from ', 'sales');
        assert.strictEqual(requests(postedMessages).length, 1);
        assert.strictEqual(statusLine(dom), undefined, 'nothing to flash: no "Loading names…" while it is not asking');
      });

      it('asks again once the wait is over, the next time the popup opens', () => {
        const { dom, postedMessages } = openBox();
        typeAndFail(dom, postedMessages, 'select * from ', 'sa');
        assert.strictEqual(requests(postedMessages).length, 1);
        now += 4999;
        typed(dom, 'select * from sal');
        assert.strictEqual(requests(postedMessages).length, 1);
        now += 2;
        typed(dom, 'select * from sale');
        assert.strictEqual(requests(postedMessages).length, 2);
        assert.strictEqual(statusLine(dom), 'Loading names…');
        replyCatalog(dom, postedMessages);
        assert.strictEqual(statusLine(dom), undefined);
      });

      it('asks again at once after a reload, which may have fixed the file', () => {
        const { dom, postedMessages } = openBox();
        typeAndFail(dom, postedMessages, 'select * from ', 'sa');
        sendDuckdbData(dom, duckdbPayload({ reload: { at: '2026-11-19T10:00:00.000Z', previousRowCount: 1 } }));
        doc(dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
        typed(dom, 'select * from sal');
        assert.strictEqual(requests(postedMessages).length, 2);
      });

      it('keeps offering the keywords meanwhile, saying the names are not available', () => {
        const { dom, postedMessages } = openBox();
        typeAndFail(dom, postedMessages, '', 'sel');
        assert.deepStrictEqual(labels(dom).slice(0, 1), ['select']);
        assert.strictEqual(statusLine(dom), 'Table and column names are not available');
      });
    });
  });

  describe('what is offered where', () => {
    it('offers tables, views and schemas after FROM, qualified when not in main', () => {
      const { dom } = ready();
      const names = labelsAt(dom, 'select * from |');
      assert.deepStrictEqual(names, [
        'orders', 'customers', 'v_orders', 'main_staging.stg_events', 'my schema.odd "name"',
        'main', 'main_staging', 'my schema',
        'read_csv', 'range',
      ]);
      const kinds = options(dom).map((o) => o.querySelector('.suggest-kind')!.textContent);
      assert.deepStrictEqual(kinds.slice(0, 5), ['table', 'table', 'view', 'table', 'table']);
      assert.strictEqual(options(dom)[3].querySelector('.suggest-detail'), null, 'the name already says its schema');
      assert.strictEqual(options(dom)[0].querySelector('.suggest-detail'), null, 'nothing to say about a main table');
    });

    it('offers tables after JOIN, and after the comma of a FROM list', () => {
      const { dom } = ready();
      assert.strictEqual(labelsAt(dom, 'select * from orders o join |')[0], 'orders');
      assert.strictEqual(labelsAt(dom, 'select * from orders o left outer join |')[0], 'orders');
      assert.strictEqual(labelsAt(dom, 'select * from orders o, |')[0], 'orders');
      assert.strictEqual(labelsAt(dom, 'select * from orders o, customers c, |')[0], 'orders');
    });

    it('is not a table position after a comma of the select list, or inside EXTRACT(.. FROM ..)', () => {
      const { dom } = ready();
      assert.strictEqual(labelsAt(dom, 'select id, | from orders')[0], 'id');
      const afterFrom = labelsAt(dom, 'select extract(year from |) from orders');
      assert.ok(afterFrom.includes('id') && !afterFrom.includes('customers'), JSON.stringify(afterFrom));
    });

    it('offers a schema\'s tables after "schema.", with the quoting its names need', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'select * from main_staging.|'), ['stg_events']);
      assert.deepStrictEqual(labelsAt(dom, 'select * from "my schema".|'), ['odd "name"']);
      assert.deepStrictEqual(labelsAt(dom, 'select * from MAIN.|'), ['orders', 'customers', 'v_orders']);
    });

    it('offers the columns of the table an alias, a bare table name or a qualified name stands for', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'select o.| from orders o join customers c on o.customer_id = c.id'), ['id', 'customer_id', 'total']);
      assert.deepStrictEqual(labelsAt(dom, 'select c.| from orders as o join customers as c on 1 = 1'), ['id', 'name', 'select']);
      assert.deepStrictEqual(labelsAt(dom, 'select orders.| from orders'), ['id', 'customer_id', 'total']);
      assert.deepStrictEqual(labelsAt(dom, 'select main.orders.| from main.orders'), ['id', 'customer_id', 'total']);
      assert.deepStrictEqual(labelsAt(dom, 'select "my schema"."odd ""name""".| from x'), ['v']);
    });

    it('offers the columns of a table that is not in the query yet', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'select orders.| '), ['id', 'customer_id', 'total']);
    });

    it('offers nothing after a qualifier that names nothing', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'select nope.| from orders'), []);
      assert.strictEqual(isOpen(dom), false);
    });

    it('offers, in a select list, the columns of the FROM tables (even after the caret), then functions, then keywords', () => {
      const { dom } = ready();
      const names = labelsAt(dom, 'select | from orders o');
      assert.deepStrictEqual(names.slice(0, 3), ['id', 'customer_id', 'total']);
      assert.ok(names.indexOf('count') > names.indexOf('total'), 'functions after columns');
      assert.ok(names.indexOf('select') > names.indexOf('count'), 'keywords after functions');
      assert.strictEqual(options(dom)[0].querySelector('.suggest-detail')!.textContent, 'o · INTEGER');
    });

    it('also offers the columns of every table of a join, saying which table each is from', () => {
      const { dom } = ready();
      labelsAt(dom, 'select | from orders o join customers c on 1 = 1');
      const details = options(dom).filter((o) => o.querySelector('.suggest-name')!.textContent === 'id')
        .map((o) => o.querySelector('.suggest-detail')!.textContent);
      assert.deepStrictEqual(details, ['o · INTEGER', 'c · INTEGER']);
    });

    it('offers columns after WHERE, AND, ON and in ORDER BY too', () => {
      const { dom } = ready();
      for (const marked of [
        'select * from orders where |', 'select * from orders where id = 1 and |',
        'select * from orders o join customers c on |', 'select * from orders order by |', 'select * from orders group by id, |',
      ]) {
        assert.ok(labelsAt(dom, marked).includes('total'), marked);
      }
    });

    it('offers only keywords where a value just ended (an alias or the next clause)', () => {
      const { dom } = ready();
      const names = labelsAt(dom, 'select * from orders o |');
      assert.ok(names.includes('where') && names.includes('join') && names.includes('group'));
      assert.ok(!names.includes('count') && !names.includes('total'));
      assert.ok(labelsAt(dom, 'select * from orders where id = 1 |').includes('and'));
      assert.ok(labelsAt(dom, 'select 1 |').includes('from'));
    });

    it('offers only keywords at the start of a statement', () => {
      const { dom } = ready();
      const names = labelsAt(dom, '|');
      assert.deepStrictEqual(names.slice(0, 3), ['SELECT', 'FROM', 'WHERE']);
      assert.ok(!names.includes('count'));
      assert.ok(labelsAt(dom, 'select 1; |').includes('SELECT'));
    });

    it('sees only the statement the caret is in', () => {
      const { dom } = ready();
      const second = labelsAt(dom, 'select id from orders; select | from customers');
      assert.ok(second.includes('name') && !second.includes('customer_id') && !second.includes('total'), JSON.stringify(second.slice(0, 8)));
      const first = labelsAt(dom, 'select | from orders; select id from customers');
      assert.ok(first.includes('total') && !first.includes('name'));
    });

    it('offers nothing inside a string, a comment or a number, after AS, or after a closing quote', () => {
      const { dom } = ready();
      for (const marked of [
        "select 'ab|c' from orders", "select 'abc| ", 'select 1 -- fo|', 'select /* x| */ 1', 'select 12| from orders',
        'select "abc"| from orders', 'select * from orders as |', 'select cast(id as |) from orders', 'select $$ab|$$',
      ]) {
        assert.deepStrictEqual(labelsAt(dom, marked), [], marked);
        assert.strictEqual(isOpen(dom), false, marked);
      }
    });

    it('does offer after a comment, a string and a closed block comment', () => {
      const { dom } = ready();
      assert.ok(labelsAt(dom, 'select 1 -- note\nfrom |').includes('orders'));
      assert.ok(labelsAt(dom, "select 'a' = | from orders").includes('id'));
      assert.ok(labelsAt(dom, 'select /* c */ | from orders').includes('id'));
    });

    it('offers names for a quoted prefix, and no keywords or functions', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'select "cust| from orders'), ['customer_id']);
      assert.deepStrictEqual(labelsAt(dom, 'select * from "my| '), ['my schema.odd "name"', 'my schema']);
    });
  });

  describe('matching and order', () => {
    it('matches the start of a name, then the start of a word inside it, then anywhere, then in order', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      assert.deepStrictEqual(labels(dom).slice(0, 2), ['orders', 'v_orders']);
      typed(dom, 'select cid from orders');
      input(dom).setSelectionRange(10, 10);
      ctrlSpace(dom);
      assert.strictEqual(labels(dom)[0], 'customer_id', 'its letters in order');
    });

    it('ignores case when matching', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'select * from ORD|').slice(0, 2), ['orders', 'v_orders']);
      assert.strictEqual(labelsAt(dom, 'select * from orders where TOT|')[0], 'total');
    });

    it('marks the typed text in each name', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      assert.strictEqual(options(dom)[0].querySelector('.suggest-name mark')!.textContent, 'ord');
    });

    it('lists a column before a function before a keyword when they match alike', () => {
      const { dom, postedMessages } = openBox();
      typed(dom, 's');
      replyCatalog(dom, postedMessages, {
        catalog: {
          tables: [{ schema: 'main', name: 't', type: 'table', schemaSql: 'main', sql: 't', columns: [col('lim_col', 'INTEGER')] }],
          functions: ['lim_fn'],
          tableFunctions: [],
          keywords: ['limit'],
        },
      });
      assert.deepStrictEqual(labelsAt(dom, 'select lim| from t'), ['lim_col', 'lim_fn', 'limit']);
    });

    it('lists a better match before a worse one, whatever it is', () => {
      const { dom } = ready();
      const names = labelsAt(dom, 'select to| from orders');
      assert.strictEqual(names[0], 'total');
    });

    it('lists at most 50, and keeps a table\'s columns in their order when nothing is typed', () => {
      const { dom } = ready();
      const names = labelsAt(dom, 'select | from orders');
      assert.strictEqual(names.length, 23, 'a small catalog is listed whole: 3 columns, 5 functions, 15 keywords');
      assert.deepStrictEqual(names.slice(0, 3), ['id', 'customer_id', 'total']);
      const big = { ...catalog, functions: Array.from({ length: 200 }, (_, i) => `f${i}`) };
      const loaded = openBox();
      typed(loaded.dom, 's');
      replyCatalog(loaded.dom, loaded.postedMessages, { catalog: big });
      assert.strictEqual(labelsAt(loaded.dom, 'select | from orders').length, 50);
    });

    it('does not list the same name twice', () => {
      const { dom } = ready();
      const names = labelsAt(dom, 'select | from orders o join orders p on 1 = 1');
      const dupes = options(dom).map((o) => `${o.querySelector('.suggest-name')!.textContent}|${o.querySelector('.suggest-detail')?.textContent}`);
      assert.strictEqual(new Set(dupes).size, dupes.length);
      assert.ok(names.filter((n) => n === 'total').length === 2, 'one per alias');
    });
  });

  describe('the names a query defines', () => {
    const cols = (dom: JSDOM, marked: string) => {
      const found = labelsAt(dom, marked);
      return found;
    };

    it('offers a CTE\'s name after FROM and JOIN, first, then the others', () => {
      const { dom } = ready();
      assert.strictEqual(labelsAt(dom, 'with x as (select 1) select * from |')[0], 'x');
      assert.deepStrictEqual(
        labelsAt(dom, 'with a as (select 1), "B c" as (select 2) select * from a join |').slice(0, 3),
        ['B c', 'a', 'orders']
      );
      assert.strictEqual(labelsAt(dom, 'with recursive r as (select 1) select * from |')[0], 'r');
      assert.strictEqual(labelsAt(dom, 'with x as not materialized (select 1) select * from |')[0], 'x');
    });

    it('does not offer a CTE after the statement it belongs to', () => {
      const { dom } = ready();
      assert.ok(!labelsAt(dom, 'with x as (select 1) select 1; select * from |').includes('x'));
    });

    it('takes a CTE\'s columns from its column list', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, 'with x(a, "b c") as (select 1, 2) select x.| from x'), ['a', 'b c']);
    });

    it('takes them from the names the select list gives', () => {
      const { dom } = ready();
      assert.deepStrictEqual(
        cols(dom, 'with x as (select id as a, name n, o.total, "Q R", c.* exclude (id, name) from customers c, orders o) select x.| from x'),
        ['a', 'n', 'total', 'Q R', 'select']
      );
    });

    it('writes a column the way it was written in the query', () => {
      const { dom } = ready();
      labelsAt(dom, 'with x as (select 1 as "Q R", 2 as plain) select x.| from x');
      const inserts = options(dom).map((o) => o.querySelector('.suggest-name')!.textContent);
      assert.deepStrictEqual(inserts, ['Q R', 'plain']);
      key(dom, input(dom), 'Enter');
      assert.ok(input(dom).value.includes('x."Q R" from x'), input(dom).value);
    });

    it('expands * from a table, another CTE and a subquery', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, 'with x as (select * from customers) select x.| from x'), ['id', 'name', 'select']);
      assert.deepStrictEqual(cols(dom, 'with a as (select id, total from orders), b as (select * from a) select b.| from b'), ['id', 'total']);
      assert.deepStrictEqual(cols(dom, 'with x as (select * from (select id as k from orders) s) select x.| from x'), ['k']);
    });

    it('expands t.* for the one table, and leaves out what EXCLUDE names', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, 'with x as (select c.* from customers c, orders o) select x.| from x'), ['id', 'name', 'select']);
      assert.deepStrictEqual(cols(dom, 'with x as (select * exclude (id, "select") from customers) select x.| from x'), ['name']);
      assert.deepStrictEqual(cols(dom, 'with x as (select * exclude id from customers) select x.| from x'), ['name', 'select']);
    });

    it('keeps the names of columns that REPLACE changes, and gives up on RENAME', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, 'with x as (select * replace (id + 1 as id) from orders) select x.| from x'), ['id', 'customer_id', 'total']);
      assert.deepStrictEqual(cols(dom, 'with x as (select * rename (id as k) from orders) select x.| from x'), []);
    });

    it('takes the first branch of a UNION, and reads FROM-first and DISTINCT queries', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, 'with x as (select id as first_col from orders union all select id from customers) select x.| from x'), ['first_col']);
      assert.deepStrictEqual(cols(dom, 'with x as ((select 1 as p) union (select 2 as q)) select x.| from x'), ['p']);
      assert.deepStrictEqual(cols(dom, 'with x as (from orders) select x.| from x'), ['id', 'customer_id', 'total']);
      assert.deepStrictEqual(cols(dom, 'with x as (from orders select id) select x.| from x'), ['id']);
      assert.deepStrictEqual(cols(dom, 'with x as (select distinct on (id) total as t from orders) select x.| from x'), ['t']);
    });

    it('reads a subquery in FROM by its alias, and its explicit column names', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, 'select s.| from (select id, total as t from orders) s'), ['id', 't']);
      assert.deepStrictEqual(cols(dom, 'select s.| from (select id, total from orders) as s(k, v)'), ['k', 'v']);
      assert.deepStrictEqual(cols(dom, 'select s.| from orders as s(k)'), ['k', 'customer_id', 'total']);
    });

    it('names only the columns whose name the text gives', () => {
      const { dom } = ready();
      assert.deepStrictEqual(
        cols(dom, 'select s.| from (select id + 1, count(*), id * 2 as dbl, count(*) c, interval \'1\' day, x::int y, id is null, 2 * 3 from orders) s'),
        ['dbl', 'c', 'y']
      );
      assert.deepStrictEqual(cols(dom, "select s.| from (select 1 as 'one word') s"), ['one word']);
    });

    it('offers nothing for what only DuckDB could say (table functions, VALUES)', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, "select t.| from read_csv('f.csv') t"), []);
      assert.deepStrictEqual(cols(dom, 'select t.| from (values (1, 2)) t'), []);
      assert.deepStrictEqual(cols(dom, 'select t.| from (values (1, 2)) t(a, b)'), ['a', 'b']);
    });

    it('ends on a CTE that reads itself, however it is spelt', () => {
      const { dom } = ready();
      assert.deepStrictEqual(cols(dom, 'with t as (select * from t) select t.| from t'), []);
      assert.deepStrictEqual(cols(dom, 'with recursive t as (select * from t) select t.| from t'), []);
      assert.deepStrictEqual(cols(dom, 'with recursive t(n) as (select 1 union all select n + 1 from t) select t.| from t'), ['n']);
      assert.deepStrictEqual(cols(dom, 'with recursive t as (select 1 as n union all select n + 1 from t) select t.| from t'), ['n']);
      assert.deepStrictEqual(cols(dom, 'with a as (select * from b), b as (select * from a) select a.| from a'), []);
    });

    it('lets a CTE see the ones before it, not the ones after', () => {
      const { dom } = ready();
      const before = labelsAt(dom, 'with a as (select id as aid from orders), b as (select | from a) select 1');
      assert.strictEqual(before[0], 'aid');
      assert.strictEqual(options(dom)[0].querySelector('.suggest-detail')!.textContent, 'a · cte');
      const after = labelsAt(dom, 'with a as (select | from b), b as (select 1 as z) select 1');
      assert.ok(!after.includes('z'));
      assert.ok(labelsAt(dom, 'with a as (select 1 as z), b as (select * from |) select 1').includes('a'));
      assert.ok(!labelsAt(dom, 'with a as (select * from |), b as (select 1) select 1').includes('b'));
    });

    it('sees the tables of a subquery first, and the outer query\'s too', () => {
      const { dom } = ready();
      const names = labelsAt(dom, 'select * from orders o where exists (select | from customers c where c.id = o.customer_id)');
      assert.deepStrictEqual(names.slice(0, 3), ['id', 'name', 'select']);
      assert.ok(names.includes('customer_id') && names.includes('total'));
      assert.strictEqual(options(dom)[0].querySelector('.suggest-detail')!.textContent, 'c · INTEGER');
      assert.deepStrictEqual(
        labelsAt(dom, 'select * from (select * from orders o where o.|) s'),
        ['id', 'customer_id', 'total']
      );
    });

    it('reads the table the caret is in when a union has several', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'select id from orders union all select k.| from customers k').slice(0, 3), ['id', 'name', 'select']);
      assert.deepStrictEqual(labelsAt(dom, 'select o.| from orders o union all select id from customers k'), ['id', 'customer_id', 'total']);
    });

    it('reads names from a statement that is not a SELECT first (EXPLAIN, CREATE VIEW)', () => {
      const { dom } = ready();
      assert.deepStrictEqual(labelsAt(dom, 'explain select o.| from orders o'), ['id', 'customer_id', 'total']);
      assert.deepStrictEqual(labelsAt(dom, 'create view v as with x as (select 1 as q) select x.| from x'), ['q']);
    });
  });

  describe('accepting', () => {
    it('replaces the word with the top suggestion on Enter, and the caret goes after it', () => {
      const { dom } = ready();
      typed(dom, 'select * from cus');
      const event = key(dom, input(dom), 'Enter');
      assert.strictEqual(event.defaultPrevented, true);
      assert.strictEqual(input(dom).value, 'select * from customers');
      assert.strictEqual(input(dom).selectionStart, 'select * from customers'.length);
      assert.strictEqual(isOpen(dom), false);
    });

    it('accepts on Tab too, but not on Shift+Tab', () => {
      const { dom } = ready();
      typed(dom, 'select * from cus');
      const shift = key(dom, input(dom), 'Tab', { shiftKey: true });
      assert.strictEqual(shift.defaultPrevented, false);
      assert.strictEqual(input(dom).value, 'select * from cus');
      assert.strictEqual(isOpen(dom), false);
      typed(dom, 'select * from cus');
      const tab = key(dom, input(dom), 'Tab');
      assert.strictEqual(tab.defaultPrevented, true);
      assert.strictEqual(input(dom).value, 'select * from customers');
    });

    it('replaces the whole word, also when the caret is inside it', () => {
      const { dom } = ready();
      typed(dom, 'select * from cusxyz where 1', 'select * from cus'.length);
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select * from customers where 1');
    });

    it('writes a column as the host spells it, quoted when it must be', () => {
      const { dom } = ready();
      typed(dom, 'select sel from customers', 'select sel'.length);
      assert.strictEqual(activeLabel(dom), 'select');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select "select" from customers');
    });

    it('writes a table outside main with its schema, and quotes both parts as needed', () => {
      const { dom } = ready();
      typed(dom, 'select * from stg');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select * from main_staging.stg_events');
      typed(dom, 'select * from odd');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select * from "my schema"."odd ""name"""');
    });

    it('adds the bracket to a function, unless one follows', () => {
      const { dom } = ready();
      typed(dom, 'select cou from orders', 'select cou'.length);
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select count( from orders');
      typed(dom, 'select cou(id) from orders', 'select cou'.length);
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select count(id) from orders');
    });

    it('spells a keyword in the case it was typed, or like the keyword before it', () => {
      const { dom } = ready();
      typed(dom, 'select * from orders wh');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select * from orders where');
      typed(dom, 'SELECT * FROM orders WH');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'SELECT * FROM orders WHERE');
      const lower = labelsAt(dom, 'select * from orders |');
      assert.ok(lower.includes('where') && !lower.includes('WHERE'));
      const upper = labelsAt(dom, 'SELECT * FROM orders |');
      assert.ok(upper.includes('WHERE') && !upper.includes('where'));
    });

    it('goes on to the tables after a schema is accepted', () => {
      const { dom } = ready();
      typed(dom, 'select * from main_st');
      assert.deepStrictEqual(labels(dom).slice(0, 2), ['main_staging.stg_events', 'main_staging']);
      key(dom, input(dom), 'ArrowDown');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select * from main_staging.');
      assert.strictEqual(isOpen(dom), true);
      assert.deepStrictEqual(labels(dom), ['stg_events']);
      key(dom, input(dom), 'Enter');
      assert.strictEqual(input(dom).value, 'select * from main_staging.stg_events');
    });

    it('accepts a click on an option, and keeps focus in the box while the mouse is down', () => {
      const { dom } = ready();
      input(dom).focus();
      typed(dom, 'select * from ord');
      const down = new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      options(dom)[1].dispatchEvent(down);
      assert.strictEqual(down.defaultPrevented, true);
      options(dom)[1].click();
      assert.strictEqual(input(dom).value, 'select * from v_orders');
    });

    it('keeps the box\'s own text state: the highlight and the Run button follow an accepted suggestion', () => {
      const { dom, postedMessages } = ready();
      typed(dom, 'select * from cus');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(doc(dom).querySelector('.query-highlight')!.textContent, 'select * from customers');
      doc(dom).querySelector<HTMLButtonElement>('.query-run')!.click();
      assert.strictEqual((postedMessages.at(-1) as { sql: string }).sql, 'select * from customers');
    });

    it('types through the browser\'s own editing when it has one, so undo undoes it', () => {
      const { dom } = ready();
      const calls: string[] = [];
      (doc(dom) as unknown as { execCommand: (...a: unknown[]) => boolean }).execCommand = (cmd, _ui, text) => {
        calls.push(`${cmd}:${text}`);
        input(dom).setRangeText(text as string, input(dom).selectionStart!, input(dom).selectionEnd!, 'end');
        input(dom).dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text as string }));
        return true;
      };
      typed(dom, 'select * from cus');
      key(dom, input(dom), 'Enter');
      assert.deepStrictEqual(calls, ['insertText:customers']);
      assert.strictEqual(input(dom).value, 'select * from customers');
      assert.strictEqual(isOpen(dom), false, 'the insertion is not mistaken for the user typing');
    });
  });

  describe('the keys', () => {
    it('leaves Enter alone when nothing is open, and Tab too', () => {
      const { dom } = ready();
      input(dom).value = 'select 1';
      assert.strictEqual(key(dom, input(dom), 'Enter').defaultPrevented, false);
      assert.strictEqual(key(dom, input(dom), 'Tab').defaultPrevented, false);
      assert.strictEqual(key(dom, input(dom), 'ArrowDown').defaultPrevented, false);
      assert.strictEqual(key(dom, input(dom), 'Escape').defaultPrevented, false);
    });

    it('moves with the arrows, wrapping round, and with Page Up / Page Down', () => {
      const { dom } = ready();
      labelsAt(dom, 'select | from orders');
      assert.strictEqual(activeLabel(dom), 'id');
      key(dom, input(dom), 'ArrowDown');
      assert.strictEqual(activeLabel(dom), 'customer_id');
      key(dom, input(dom), 'ArrowUp');
      key(dom, input(dom), 'ArrowUp');
      assert.strictEqual(activeLabel(dom), options(dom).at(-1)!.querySelector('.suggest-name')!.textContent, 'wraps to the last');
      key(dom, input(dom), 'ArrowDown');
      assert.strictEqual(activeLabel(dom), 'id');
      key(dom, input(dom), 'PageDown');
      assert.strictEqual(options(dom).indexOf(doc(dom).querySelector<HTMLElement>('.query-suggest-option.active')!), 8);
      key(dom, input(dom), 'PageUp');
      assert.strictEqual(activeLabel(dom), 'id');
    });

    it('closes on Escape and keeps the key from the page', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      let reached = false;
      doc(dom).addEventListener('keydown', () => { reached = true; });
      const event = key(dom, input(dom), 'Escape');
      assert.strictEqual(event.defaultPrevented, true);
      assert.strictEqual(reached, false, 'the page, which forwards keys to VS Code, never sees it');
      assert.strictEqual(isOpen(dom), false);
      assert.strictEqual(input(dom).value, 'select * from ord');
    });

    it('does not let a taken key reach the page', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      let reached = 0;
      doc(dom).addEventListener('keydown', () => { reached++; });
      key(dom, input(dom), 'ArrowDown');
      key(dom, input(dom), 'Enter');
      assert.strictEqual(reached, 0);
    });

    it('runs the query on Cmd/Ctrl+Enter instead of accepting, and closes', () => {
      const { dom, postedMessages } = ready();
      typed(dom, 'select * from ord');
      const event = key(dom, input(dom), 'Enter', { metaKey: true });
      assert.strictEqual(event.defaultPrevented, true);
      assert.strictEqual(isOpen(dom), false);
      assert.strictEqual(input(dom).value, 'select * from ord', 'nothing was accepted');
      assert.strictEqual((postedMessages.at(-1) as { type: string; sql: string }).type, 'run-query');
      assert.strictEqual((postedMessages.at(-1) as { sql: string }).sql, 'select * from ord');
    });

    it('opens on Ctrl+Space for nothing typed, and keeps the key from the page', () => {
      const { dom } = ready();
      input(dom).value = 'select * from ';
      input(dom).setSelectionRange(14, 14);
      let reached = false;
      doc(dom).addEventListener('keydown', () => { reached = true; });
      const event = ctrlSpace(dom);
      assert.strictEqual(event.defaultPrevented, true);
      assert.strictEqual(reached, false);
      assert.strictEqual(labels(dom)[0], 'orders');
    });

    it('opens on Ctrl+Space where typing does not: in a very long text', () => {
      const { dom } = ready();
      const long = `select 1 /* ${'a'.repeat(25000)} */ from `;
      typed(dom, `${long}ord`);
      assert.strictEqual(isOpen(dom), false, 'typing does not open it');
      ctrlSpace(dom);
      assert.deepStrictEqual(labels(dom).slice(0, 2), ['orders', 'v_orders']);
    });

    it('closes when the caret moves, the box loses focus or the mouse is pressed in it', () => {
      const { dom } = ready();
      for (const close of [
        () => key(dom, input(dom), 'ArrowLeft'),
        () => key(dom, input(dom), 'ArrowRight'),
        () => key(dom, input(dom), 'Home'),
        () => key(dom, input(dom), 'End'),
        () => input(dom).dispatchEvent(new dom.window.Event('blur')),
        () => input(dom).dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true })),
      ]) {
        typed(dom, 'select * from ord');
        assert.strictEqual(isOpen(dom), true);
        close();
        assert.strictEqual(isOpen(dom), false);
      }
    });
  });

  describe('when it opens', () => {
    it('opens on a letter, a digit, an underscore and a dot, and not on other characters', () => {
      const { dom } = ready();
      typed(dom, 'select * from o');
      assert.strictEqual(isOpen(dom), true);
      key(dom, input(dom), 'Escape');
      typed(dom, 'select customer_ from orders', 'select customer_'.length);
      assert.strictEqual(isOpen(dom), true);
      assert.strictEqual(labels(dom)[0], 'customer_id');
      key(dom, input(dom), 'Escape');
      typed(dom, 'select * from orders o where o.');
      assert.strictEqual(isOpen(dom), true);
      assert.deepStrictEqual(labels(dom), ['id', 'customer_id', 'total']);
      key(dom, input(dom), 'Escape');
      for (const text of ['select ', 'select (', 'select a,', 'select * from orders o where o.id =']) {
        typed(dom, text);
        assert.strictEqual(isOpen(dom), false, text);
      }
    });

    it('does not open for a dot after a number or nothing', () => {
      const { dom } = ready();
      typed(dom, 'select 1.');
      assert.strictEqual(isOpen(dom), false);
      typed(dom, 'select .');
      assert.strictEqual(isOpen(dom), false);
    });

    it('does not open on a paste, a deletion or an IME composition', () => {
      const { dom } = ready();
      input(dom).value = 'select * from ord';
      input(dom).setSelectionRange(17, 17);
      inputOf(dom, 'insertFromPaste', { data: 'ord' });
      assert.strictEqual(isOpen(dom), false);
      inputOf(dom, 'deleteContentBackward');
      assert.strictEqual(isOpen(dom), false, 'deleting does not open it');
      inputOf(dom, 'insertCompositionText', { data: 'o', isComposing: true });
      assert.strictEqual(isOpen(dom), false);
      inputOf(dom, 'insertText', { data: 'o', isComposing: true });
      assert.strictEqual(isOpen(dom), false);
    });

    it('closes an open popup on a paste or a composition', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      inputOf(dom, 'insertFromPaste', { data: 'x' });
      assert.strictEqual(isOpen(dom), false);
      typed(dom, 'select * from ord');
      inputOf(dom, 'insertCompositionText', { data: 'o', isComposing: true });
      assert.strictEqual(isOpen(dom), false);
    });

    it('does not take Enter or Tab while composing', () => {
      const { dom } = ready();
      typed(dom, 'select * from cus');
      const event = key(dom, input(dom), 'Enter', { isComposing: true });
      assert.strictEqual(event.defaultPrevented, false);
      assert.strictEqual(input(dom).value, 'select * from cus');
    });

    it('follows deletions while open, and closes when nothing is left to match', () => {
      const { dom } = ready();
      typed(dom, 'select * from zzz');
      assert.strictEqual(isOpen(dom), false, 'nothing matches, so nothing opens');
      typed(dom, 'select * from ord');
      assert.strictEqual(isOpen(dom), true);
      input(dom).value = 'select * from or';
      input(dom).setSelectionRange(16, 16);
      inputOf(dom, 'deleteContentBackward');
      assert.strictEqual(isOpen(dom), true);
      assert.strictEqual(labels(dom)[0], 'orders');
      input(dom).value = 'select * from orders';
      input(dom).setSelectionRange(20, 20);
      inputOf(dom, 'deleteContentBackward');
      assert.strictEqual(isOpen(dom), false, 'typed out in full');
    });

    it('closes when what is typed is the suggestion already, so Enter stays a newline', () => {
      const { dom } = ready();
      typed(dom, 'select * from orders');
      assert.strictEqual(isOpen(dom), false);
      assert.strictEqual(key(dom, input(dom), 'Enter').defaultPrevented, false);
      typed(dom, 'select * from orders where tot');
      assert.strictEqual(isOpen(dom), true);
    });

    it('does nothing while text is selected', () => {
      const { dom } = ready();
      input(dom).value = 'select * from ord';
      input(dom).setSelectionRange(14, 17);
      ctrlSpace(dom);
      assert.strictEqual(isOpen(dom), false);
    });

    it('is closed by the table picker, the statistics card and a rebuilt page, and closes them', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      const app = doc(dom).getElementById('app')!;
      doc(dom).querySelector<HTMLButtonElement>('button.table-picker-trigger')!.click();
      assert.strictEqual(isOpen(dom), false);
      assert.ok(app.querySelector('.table-picker-popup'), 'the picker is what is open now');
      typed(dom, 'select * from ord');
      assert.strictEqual(app.querySelector('.table-picker-popup'), null, 'and it gives way to the popup');
      sendDuckdbData(dom, duckdbPayload());
      assert.strictEqual(isOpen(dom), false);
    });
  });

  describe('for a screen reader', () => {
    it('labels the box as having a list of suggestions, and the list as a listbox of options', () => {
      const { dom } = ready();
      assert.strictEqual(input(dom).getAttribute('aria-autocomplete'), 'list');
      assert.strictEqual(input(dom).getAttribute('aria-haspopup'), 'listbox');
      assert.strictEqual(input(dom).hasAttribute('aria-controls'), false);
      typed(dom, 'select * from ord');
      const list = doc(dom).querySelector('.query-suggest-list')!;
      assert.strictEqual(list.getAttribute('role'), 'listbox');
      assert.strictEqual(input(dom).getAttribute('aria-controls'), list.id);
      assert.ok(options(dom).every((o) => o.getAttribute('role') === 'option' && o.id !== ''));
      assert.strictEqual(new Set(options(dom).map((o) => o.id)).size, options(dom).length);
    });

    it('names the active option, and moves the name when the active one moves', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      const active = () => doc(dom).querySelector<HTMLElement>('.query-suggest-option.active')!;
      assert.strictEqual(input(dom).getAttribute('aria-activedescendant'), active().id);
      assert.strictEqual(active().getAttribute('aria-selected'), 'true');
      assert.strictEqual(options(dom).filter((o) => o.getAttribute('aria-selected') === 'true').length, 1);
      key(dom, input(dom), 'ArrowDown');
      assert.strictEqual(input(dom).getAttribute('aria-activedescendant'), active().id);
      assert.strictEqual(active().querySelector('.suggest-name')!.textContent, 'v_orders');
    });

    it('takes the names off the box when the popup closes', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      key(dom, input(dom), 'Escape');
      assert.strictEqual(input(dom).hasAttribute('aria-controls'), false);
      assert.strictEqual(input(dom).hasAttribute('aria-activedescendant'), false);
      assert.strictEqual(popup(dom).hidden, true);
    });

    it('keeps the loading line out of the options', () => {
      const { dom } = openBox();
      typed(dom, 'select * from ord');
      assert.strictEqual(doc(dom).querySelector('.query-suggest-status')!.getAttribute('role'), 'presentation');
      assert.strictEqual(options(dom).length, 0);
      assert.strictEqual(input(dom).hasAttribute('aria-activedescendant'), false);
      assert.strictEqual(key(dom, input(dom), 'Enter').defaultPrevented, false, 'Enter is still a newline with nothing to accept');
    });
  });

  describe('for a CSV or Parquet file', () => {
    it('is offered the same way: it asks the host for the names when the popup first wants them', () => {
      const loaded = loadWebview(undefined, null);
      sendCsvData(loaded.dom, {
        success: true,
        errors: [],
        data: { headers: ['id', 'name'], rows: [['1', 'a']], rowCount: 1, columnCount: 2 },
        capabilities: { query: true },
        querySuggestion: '',
      });
      doc(loaded.dom).querySelector<HTMLButtonElement>('.sql-toggle')!.click();
      assert.strictEqual(requests(loaded.postedMessages).length, 0);
      typed(loaded.dom, 'select * from sa');
      assert.strictEqual(requests(loaded.postedMessages).length, 1);
      replyCatalog(loaded.dom, loaded.postedMessages, {
        catalog: {
          tables: [{ schema: 'main', name: 'sales', type: 'view', schemaSql: 'main', sql: 'sales', columns: [col('id', 'BIGINT'), col('name', 'VARCHAR')] }],
          functions: [],
          tableFunctions: [],
          keywords: [],
        },
      });
      assert.deepStrictEqual(labels(loaded.dom), ['sales']);
      assert.strictEqual(options(loaded.dom)[0].querySelector('.suggest-kind')!.textContent, 'view');
    });
  });

  describe('robustness', () => {
    /** A small deterministic generator, so a failure can be replayed. */
    function random(seed: number) {
      let state = seed;
      return () => {
        state = (state * 1664525 + 1013904223) % 4294967296;
        return state / 4294967296;
      };
    }

    it('never fails, whatever the text and the caret', () => {
      const { dom, postedMessages } = openBox();
      typed(dom, 's');
      replyCatalog(dom, postedMessages);
      key(dom, input(dom), 'Escape');
      const errors: unknown[] = [];
      dom.window.addEventListener('error', (event) => errors.push(event.error ?? event.message));
      const pieces = [
        'select', 'from', 'where', 'with', 'recursive', 'as', 'join', 'on', 'union', 'all', 'exclude', 'replace', 'rename', 'distinct',
        'orders', 'customers', 'o', 'c', 'x', 'main', 'main_staging', '"my schema"', '"', "'", '$$', '--', '/*', '*/', '(', ')', '[', ']', '{', '}',
        ',', '.', ';', '*', '=', '+', '::', '1', '2.5', ' ', '\n', '\t', 'id', 'total', 'name', 'count', 'lateral', 'values', 'from orders o',
        '(select 1 as a)', 'with t as (', 'select * from t', 'é', '😀', '\u0000',
      ];
      const next = random(20260101);
      for (let round = 0; round < 400; round++) {
        let text = '';
        const length = 1 + Math.floor(next() * 40);
        for (let i = 0; i < length; i++) { text += pieces[Math.floor(next() * pieces.length)] + (next() < 0.6 ? ' ' : ''); }
        const caret = Math.floor(next() * (text.length + 1));
        input(dom).value = text;
        input(dom).setSelectionRange(caret, caret);
        ctrlSpace(dom);
        for (const name of ['ArrowDown', 'Enter', 'Escape']) { key(dom, input(dom), name); }
        assert.ok(options(dom).length <= 50, JSON.stringify(text));
        assert.ok(options(dom).every((o) => o.querySelector('.suggest-name')!.textContent !== ''), JSON.stringify(text));
      }
      assert.deepStrictEqual(errors, []);
    });

    it('never leaves the box with text the user did not choose: an accepted name replaces only the word', () => {
      const { dom } = ready();
      const next = random(7);
      const words = ['orders', 'customers', 'id', 'total', 'where', 'from', 'select', '(', ')', ',', '.', 'o'];
      for (let round = 0; round < 200; round++) {
        let text = '';
        for (let i = 0; i < 10; i++) { text += words[Math.floor(next() * words.length)] + ' '; }
        const caret = Math.floor(next() * (text.length + 1));
        input(dom).value = text;
        input(dom).setSelectionRange(caret, caret);
        ctrlSpace(dom);
        if (!isOpen(dom) || options(dom).length === 0) { continue; }
        const before = text.slice(0, caret).replace(/[\p{L}\p{N}_$]+$/u, '');
        const after = text.slice(caret).replace(/^[\p{L}\p{N}_$]+/u, '');
        key(dom, input(dom), 'Enter');
        const value = input(dom).value;
        assert.ok(value.startsWith(before) && value.endsWith(after), `${JSON.stringify(text)} @${caret} -> ${JSON.stringify(value)}`);
      }
    });

    /** `n` CTEs, each selecting everything from the one before, and a select of the last one with the caret after its dot. */
    function chained(n: number) {
      const ctes = Array.from({ length: n }, (_, i) => `c${i} as (select * from ${i === 0 ? 'orders' : `c${i - 1}`} where id > ${i})`);
      const text = `with ${ctes.join(',\n')}\nselect c${n - 1}.  from c${n - 1}`;
      return { text, caret: text.indexOf(`c${n - 1}.  from`) + `c${n - 1}.`.length };
    }

    it('follows a long chain of CTEs to the columns at its start, in good time', () => {
      const { dom } = ready();
      const { text, caret } = chained(60);
      input(dom).value = text;
      input(dom).setSelectionRange(caret, caret);
      const started = Date.now();
      ctrlSpace(dom);
      assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
      assert.deepStrictEqual(labels(dom), ['id', 'customer_id', 'total']);
    });

    it('gives up on a chain too long to follow, in good time and without failing', () => {
      const { dom } = ready();
      const errors: unknown[] = [];
      dom.window.addEventListener('error', (event) => errors.push(event.error ?? event.message));
      const { text, caret } = chained(400);
      assert.ok(text.length > 14000 && text.length < 20000, String(text.length));
      input(dom).value = text;
      input(dom).setSelectionRange(caret, caret);
      const started = Date.now();
      ctrlSpace(dom);
      assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
      assert.deepStrictEqual(labels(dom), []);
      assert.deepStrictEqual(errors, []);
    });

    it('answers a text of many unclosed brackets and quotes without recursing', () => {
      const { dom } = ready();
      for (const text of ['('.repeat(5000) + ' select ', '(select '.repeat(2000), '"'.repeat(3000), 'with '.repeat(2000) + 'x as (', "'".repeat(2001) + ' sel']) {
        input(dom).value = text;
        input(dom).setSelectionRange(text.length, text.length);
        ctrlSpace(dom);
      }
      assert.ok(true);
    });

    it('walks a long run of unclosed brackets once, not once per bracket', () => {
      const { dom } = ready();
      // Quadratic work on these takes minutes; linear takes well under a second even under coverage.
      for (const text of ['('.repeat(50000) + ' select ', '(select '.repeat(12000)]) {
        input(dom).value = text;
        input(dom).setSelectionRange(text.length, text.length);
        const started = Date.now();
        ctrlSpace(dom);
        assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms for ${text.length} characters`);
      }
    });
  });

  describe('a catalog that was cut short', () => {
    it('says some columns are not listed, while still offering what it has', () => {
      const { dom, postedMessages } = openBox();
      typed(dom, 'select * from ord');
      replyCatalog(dom, postedMessages, { catalog: { ...catalog, truncated: true } });
      assert.deepStrictEqual(labels(dom).slice(0, 1), ['orders']);
      assert.strictEqual(statusLine(dom), 'Some columns are not listed (too many)');
    });

    it('says nothing when it is whole', () => {
      const { dom } = ready();
      typed(dom, 'select * from ord');
      assert.strictEqual(statusLine(dom), undefined);
    });
  });

  it('runs the query on Cmd/Ctrl+Enter even while a composition is open, as the box always did', () => {
    const { dom, postedMessages } = ready();
    input(dom).value = 'select 1';
    const event = key(dom, input(dom), 'Enter', { ctrlKey: true, isComposing: true });
    assert.strictEqual(event.defaultPrevented, true);
    assert.strictEqual((postedMessages.at(-1) as { type: string }).type, 'run-query');
  });

  describe('untrusted names', () => {
    it('shows a table, column or schema name as text, never as markup', () => {
      const evil = '<img src=x onerror=alert(1)>';
      const { dom, postedMessages } = openBox();
      typed(dom, 'select * from i');
      replyCatalog(dom, postedMessages, {
        catalog: {
          ...catalog,
          tables: [{ schema: evil, name: evil, type: 'table', schemaSql: '"x"', sql: '"y"', columns: [col(evil, evil, '"z"')] }],
        },
      });
      typed(dom, 'select * from img');
      assert.ok(labels(dom).includes(`${evil}.${evil}`), JSON.stringify(labels(dom)));
      assert.strictEqual(popup(dom).querySelector('img'), null);
      assert.ok(options(dom).every((o) => o.querySelector('*:not(span):not(mark)') === null));
    });
  });
});

describe('webview main.js Accounting format', () => {
  afterEach(closeWebviews);

  const doc = (dom: JSDOM) => dom.window.document;
  const kinds = (...types: ColumnStats['type'][]): TableStats => ({
    columns: types.map((type) => ({ type, nullCount: 0, distinctCount: 1 })),
  });

  /** Ticks "Accounting format" in a column's detail card (and closes the card). */
  function tick(dom: JSDOM, col: number, on = true, decimals?: string): void {
    const strip = doc(dom).querySelector<HTMLButtonElement>(`#csv-table thead button.col-profile[data-col="${col}"]`)!;
    strip.click();
    const box = doc(dom).querySelector<HTMLInputElement>('#stats-card .card-format input')!;
    box.checked = on;
    box.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    if (decimals !== undefined) { typeDecimals(dom, decimals); }
    doc(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }

  /** Types into the open card's decimals box ('' = every stored digit). */
  function typeDecimals(dom: JSDOM, value: string): void {
    const input = doc(dom).querySelector<HTMLInputElement>('#stats-card .card-decimals-input')!;
    input.value = value;
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  }

  /**
   * Shows a table; every column the statistics call numeric is ticked unless `ticked` names the
   * ones. They show every stored digit unless `decimals` says otherwise (`null` = the card's default).
   */
  function show(
    dom: JSDOM,
    headers: string[],
    rows: Array<Array<string | null>>,
    stats: TableStats | undefined,
    ticked?: number[],
    decimals: string | null = ''
  ): void {
    replyStats = stats;
    sendCsvData(dom, { success: true, errors: [], data: { headers, rows, rowCount: rows.length, columnCount: headers.length } });
    const numeric = (stats?.columns ?? []).flatMap((c, i) => (c.type === 'integer' || c.type === 'float' ? [i] : []));
    for (const col of ticked ?? numeric) { tick(dom, col, true, decimals ?? undefined); }
  }

  /** The body cells of column `c` (0 = first data column), in row order. */
  const column = (dom: JSDOM, c: number): HTMLElement[] =>
    Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table tbody tr')).map(
      (tr) => tr.querySelectorAll<HTMLElement>('td:not(.row-num)')[c]
    );

  it('does nothing until a column is ticked', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1234567.5'], ['3']], kinds('float'), []);
    // Aligned by its type (see "numeric columns are right-aligned"), but not in the Accounting format.
    assert.strictEqual(doc(dom).querySelectorAll('td.num').length, 0);
    assert.strictEqual(doc(dom).querySelectorAll('td.is-number').length, 2);
    assert.strictEqual(doc(dom).querySelectorAll('th.is-num').length, 1);
    assert.strictEqual(doc(dom).querySelectorAll('.grp').length, 0);
  });

  it('offers the checkbox in a numeric column\'s card only, unticked at first', () => {
    const { dom } = loadWebview();
    show(dom, ['i', 't'], [['1', 'a']], kinds('integer', 'text'), []);
    const strip = (c: number) => doc(dom).querySelector<HTMLButtonElement>(`button.col-profile[data-col="${c}"]`)!;
    strip(0).click();
    const box = doc(dom).querySelector<HTMLInputElement>('#stats-card .card-format input');
    assert.ok(box && !box.checked);
    strip(1).click();
    assert.strictEqual(doc(dom).querySelector('#stats-card .card-format'), null);
  });

  it('aligns only the ticked column, and ticking again takes it back, text unchanged', () => {
    const { dom } = loadWebview();
    show(dom, ['a', 'b'], [['1234', '5678']], kinds('integer', 'integer'), [1]);
    assert.deepStrictEqual([column(dom, 0)[0].classList.contains('num'), column(dom, 1)[0].classList.contains('num')], [false, true]);
    assert.strictEqual(column(dom, 1)[0].textContent, '5678');
    tick(dom, 1, false);
    // Unticked: back to plain right alignment, not to left.
    assert.strictEqual(doc(dom).querySelectorAll('td.num, .grp').length, 0);
    assert.ok(column(dom, 1)[0].classList.contains('is-number'));
    assert.strictEqual(column(dom, 1)[0].textContent, '5678');
  });

  it('shows the box as ticked when the card is opened again', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1234']], kinds('integer'));
    doc(dom).querySelector<HTMLButtonElement>('button.col-profile')!.click();
    assert.ok(doc(dom).querySelector<HTMLInputElement>('#stats-card .card-format input')!.checked);
  });

  it('marks the columns the statistics call integer or float, and only those', () => {
    const { dom } = loadWebview();
    show(dom, ['i', 'f', 't', 'd', 'b', 'm'], [['1', '1.5', 'a', '2024-01-01', 'true', '1']],
      kinds('integer', 'float', 'text', 'date', 'boolean', 'mixed'));
    const flags = [0, 1, 2, 3, 4, 5].map((c) => column(dom, c)[0].classList.contains('num'));
    assert.deepStrictEqual(flags, [true, true, false, false, false, false]);
    const heads = Array.from(doc(dom).querySelectorAll('#csv-table thead tr:first-child th:not(.row-num)'));
    assert.deepStrictEqual(heads.map((th) => th.classList.contains('is-num')), flags);
  });

  it('leaves every column alone when the statistics are unavailable', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1'], ['2']], undefined);
    assert.strictEqual(doc(dom).querySelectorAll('td.num').length, 0);
    assert.strictEqual(doc(dom).querySelectorAll('th.is-num').length, 0);
  });

  it('does not decide from the cells: digits in a text column stay left', () => {
    const { dom } = loadWebview();
    show(dom, ['zip'], [['007'], ['10001']], kinds('text'));
    assert.strictEqual(doc(dom).querySelectorAll('td.num').length, 0);
  });

  /**
   * What a cell looks like in the Accounting format: its text nodes plus the characters CSS
   * generates (separators, parentheses, dash), minus what it hides. With `reserved`, what is
   * drawn invisibly to keep the columns lined up shows as `_` (and an invisible decimal mark as `.`).
   */
  function look(td: Element, reserved = false): string {
    let out = '';
    td.childNodes.forEach((node) => {
      if (node.nodeType === 3) { out += node.textContent; return; }
      const el = node as Element;
      const has = (name: string) => el.classList.contains(name);
      if (has('acc-raw')) { return; }
      if (has('acc-gen')) { out += (has('grp') ? ',' : '') + el.getAttribute('data-t'); }
      else if (has('acc-fill')) { out += el.getAttribute('data-pad'); }
      else if (has('grp')) { out += ',' + el.textContent; }
      else if (has('acc-open')) { out += '('; }
      else if (has('acc-dash')) { out += '-'; }
      else if (has('acc-dec')) { out += has('acc-ghost') ? (reserved ? '.' : '') : '.'; }
      else if (has('acc-pad')) { out += reserved ? '_'.repeat((el.getAttribute('data-pad') ?? '').length) : ''; }
      else if (has('acc-close')) { out += has('is-shown') ? ')' : reserved ? '_' : ''; }
    });
    return out;
  }
  const pads = (cells: Element[]) => cells.map((td) => td.querySelector('.acc-pad')?.getAttribute('data-pad') ?? null);

  it('groups the integer digits by three with the language\'s separator, without changing the text', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1234567.5'], ['1234'], ['12'], ['123456']], kinds('float'));
    const cells = column(dom, 0);
    assert.deepStrictEqual(cells.map((td) => td.textContent), ['1234567.5', '1234', '12', '123456']);
    assert.deepStrictEqual(cells.map((td) => look(td)), ['1,234,567.5', '1,234', '12', '123,456']);
    assert.deepStrictEqual(cells.map((td) => td.title), ['1234567.5', '1234', '12', '123456']);
  });

  it('takes the separators from the language of the page', () => {
    const marks = (lang?: string) => {
      const { dom } = loadWebview();
      if (lang) { doc(dom).documentElement.lang = lang; }
      show(dom, ['n'], [['1234.5']], kinds('float'));
      const style = doc(dom).documentElement.style;
      return [style.getPropertyValue('--acc-group'), style.getPropertyValue('--acc-decimal')];
    };
    assert.deepStrictEqual(marks(), ['","', '"."']);
    assert.deepStrictEqual(marks('de-DE'), ['"."', '","']);
    assert.deepStrictEqual(marks('not a language tag'), ['","', '"."']);
  });

  it('draws a negative in parentheses and zero as a dash, keeping the stored text', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['-1234.50'], ['0.00'], ['-0'], ['5'], ['-0.5']], kinds('float'));
    const cells = column(dom, 0);
    assert.deepStrictEqual(cells.map((td) => td.textContent), ['-1234.50', '0.00', '-0', '5', '-0.5']);
    assert.deepStrictEqual(cells.map((td) => look(td)), ['(1,234.50)', '-', '-', '5', '(0.5)']);
    // the closing parenthesis is only drawn for a negative (zero is not one, even as -0)
    assert.deepStrictEqual(cells.map((td) => td.querySelector('.acc-close')!.classList.contains('is-shown')), [true, false, false, false, true]);
  });

  it('lines the decimal points up: every cell has the same width after its point', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['3'], ['3.25'], ['10.5'], ['7.'], ['-2.125'], ['0']], kinds('float'));
    const cells = column(dom, 0);
    assert.deepStrictEqual(cells.map((td) => td.textContent), ['3', '3.25', '10.5', '7.', '-2.125', '0']);
    const looks = cells.map((td) => look(td, true));
    const widthAfterPoint = looks.map((text) => text.length - text.indexOf('.'));
    assert.strictEqual(new Set(widthAfterPoint).size, 1, `widths differ: ${looks.join(' | ')}`);
    assert.deepStrictEqual(pads(cells), ['000', '0', '00', '000', null, '000']);
  });

  describe('decimals', () => {
    const shownWith = (value: string, decimals?: string, kind: ColumnStats['type'] = 'float') => {
      const { dom } = loadWebview();
      show(dom, ['n'], [[value], ['1']], kinds(kind), undefined, decimals ?? null);
      const td = column(dom, 0)[0];
      return { shown: look(td), stored: td.textContent, dom };
    };

    it('shows 2 decimals by default, like Excel, and 0 for an integer column', () => {
      assert.strictEqual(shownWith('1234567890.0123456789', undefined).shown, '1,234,567,890.01');
      assert.strictEqual(shownWith('3', undefined).shown, '3.00');
      assert.strictEqual(shownWith('3.5', undefined).shown, '3.50');
      assert.strictEqual(shownWith('1234', undefined, 'integer').shown, '1,234');
    });

    it('rounds half away from zero, on the digits\' text, and carries into the integer part', () => {
      const cases: Array<[string, string]> = [
        ['2.675', '2.68'], ['2.674', '2.67'], ['0.995', '1.00'], ['999.999', '1,000.00'],
        ['9.994', '9.99'], ['1.005', '1.01'], ['0.004', '0.00'], ['99999999999999999.999', '100,000,000,000,000,000.00'],
        ['-2.675', '(2.68)'], ['-0.005', '(0.01)'], ['-0.004', '(0.00)'], ['.999', '1.00'],
      ];
      for (const [stored, shown] of cases) {
        assert.strictEqual(shownWith(stored, undefined).shown, shown, stored);
      }
    });

    it('keeps the stored text, rounded or not, in the cell', () => {
      for (const stored of ['1234567890.0123456789', '3', '3.5', '-2.675', '0.00', '.999']) {
        assert.strictEqual(shownWith(stored, undefined).stored, stored);
      }
    });

    it('shows the digits as stored when they are as many as the decimals, and fills fewer with zeros', () => {
      assert.strictEqual(shownWith('3.25', undefined).shown, '3.25');
      const { dom } = loadWebview();
      show(dom, ['n'], [['3.5']], kinds('float'), undefined, null);
      const td = column(dom, 0)[0];
      assert.ok(td.querySelector('.acc-fill'), 'the missing zero is drawn, not stored');
      assert.strictEqual(td.textContent, '3.5');
    });

    it('draws zero as a dash and keeps the points of a fixed number of decimals lined up', () => {
      const { dom } = loadWebview();
      show(dom, ['n'], [['3'], ['3.5'], ['-1234.567'], ['0'], ['0.001']], kinds('float'), undefined, null);
      const cells = column(dom, 0);
      assert.deepStrictEqual(cells.map((td) => look(td)), ['3.00', '3.50', '(1,234.57)', '-', '0.00']);
      const widths = cells.map((td) => { const text = look(td, true); return text.length - text.indexOf('.'); });
      assert.strictEqual(new Set(widths).size, 1, cells.map((td) => look(td, true)).join(' | '));
    });

    it('is changed per column by the number box in the card', () => {
      const { dom } = loadWebview();
      show(dom, ['n', 'm'], [['1234.5678', '1234.5678']], kinds('float', 'float'), undefined, null);
      assert.deepStrictEqual([look(column(dom, 0)[0]), look(column(dom, 1)[0])], ['1,234.57', '1,234.57']);
      const setBox = (col: number, value: string) => {
        doc(dom).querySelector<HTMLButtonElement>(`button.col-profile[data-col="${col}"]`)!.click();
        typeDecimals(dom, value);
        doc(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      };
      setBox(0, '3');
      assert.deepStrictEqual([look(column(dom, 0)[0]), look(column(dom, 1)[0])], ['1,234.568', '1,234.57']);
      setBox(0, '0');
      assert.strictEqual(look(column(dom, 0)[0]), '1,235');
      setBox(0, '');
      assert.strictEqual(look(column(dom, 0)[0]), '1,234.5678', 'empty: every stored digit');
      setBox(0, '99');
      assert.strictEqual(look(column(dom, 0)[0]), '1,234.5678000000', 'clamped to 10, the zeros filled in');
      assert.strictEqual(column(dom, 0)[0].textContent, '1234.5678');
    });

    it('applies the decimals as they are typed, without waiting for the box to lose focus', () => {
      const { dom } = loadWebview();
      show(dom, ['n'], [['1234.5678']], kinds('float'), undefined, null);
      doc(dom).querySelector<HTMLButtonElement>('button.col-profile')!.click();
      const input = doc(dom).querySelector<HTMLInputElement>('#stats-card .card-decimals-input')!;
      input.value = '3';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); // no `change`: the card is closed first
      doc(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert.strictEqual(look(column(dom, 0)[0]), '1,234.568');
    });

    it('hides what CSS draws from assistive technology, leaving the stored text', () => {
      const { dom } = loadWebview();
      show(dom, ['n'], [['-1234.567']], kinds('float'), undefined, null);
      const td = column(dom, 0)[0];
      const hidden = Array.from(td.querySelectorAll('span[aria-hidden="true"]'));
      assert.ok(hidden.length > 0);
      assert.ok(hidden.every((span) => span.textContent === ''), 'nothing that carries stored text is hidden');
      assert.strictEqual(td.textContent, '-1234.567');
    });

    it('shows the current decimals in the box, disabled until the column is ticked', () => {
      const { dom } = loadWebview();
      show(dom, ['f', 'i'], [['1.5', '2']], kinds('float', 'integer'), []);
      const open = (col: number) => {
        doc(dom).querySelector<HTMLButtonElement>(`button.col-profile[data-col="${col}"]`)!.click();
        return doc(dom).querySelector<HTMLInputElement>('#stats-card .card-decimals-input')!;
      };
      const first = open(0);
      assert.strictEqual(first.disabled, true);
      assert.strictEqual(first.value, '2');
      doc(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert.strictEqual(open(1).value, '0');
      doc(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      open(0);
      const box = doc(dom).querySelector<HTMLInputElement>('#stats-card .card-format input')!;
      box.checked = true;
      box.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      assert.strictEqual(doc(dom).querySelector<HTMLInputElement>('#stats-card .card-decimals-input')!.disabled, false);
    });

    it('is kept by a refresh of the same columns', () => {
      const { dom } = loadWebview(undefined, (request) => ({ table: request.table, seq: request.seq, stats: kinds('float') }));
      const send = (extra = {}) => sendDuckdbData(dom, {
        success: true, errors: [],
        data: {
          tables: [{ name: 'a', type: 'table' }], selectedTable: 'a',
          data: { headers: ['n'], rows: [['1.23456']], rowCount: 1, columnCount: 1 },
          capabilities: { refresh: true }, ...extra,
        },
      });
      send();
      tick(dom, 0, true, '4');
      assert.strictEqual(look(column(dom, 0)[0]), '1.2346');
      send({ reload: { at: '2026-11-19T10:00:00.000Z' } });
      assert.strictEqual(look(column(dom, 0)[0]), '1.2346');
    });
  });

  it('pads and marks nothing in a column without fractions', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1'], ['22'], ['333']], kinds('integer'));
    assert.strictEqual(doc(dom).querySelectorAll('td.num .acc-pad, td.num .acc-dec').length, 0);
  });

  it('accepts a leading point and a sign', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['.5'], ['+1.25']], kinds('float'));
    assert.deepStrictEqual(column(dom, 0).map((td) => look(td)), ['0.5', '1.25']);
    assert.deepStrictEqual(column(dom, 0).map((td) => td.textContent), ['.5', '+1.25']);
  });

  it('right-aligns what it cannot split (exponents, infinity) without grouping or marks', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1e+20'], ['infinity'], ['2.5'], ['12345678']], kinds('float'));
    const cells = column(dom, 0);
    assert.ok(cells.every((td) => td.classList.contains('num')));
    assert.deepStrictEqual(cells.map((td) => td.textContent), ['1e+20', 'infinity', '2.5', '12345678']);
    assert.deepStrictEqual(cells.slice(0, 2).map((td) => look(td)), ['1e+20', 'infinity']);
    assert.ok(cells.slice(0, 2).every((td) => !td.querySelector('.grp, .acc-dec, .acc-pad') && td.querySelector('.acc-close')));
  });

  it('keeps NULL a text-less cell, now on the right', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [[null], ['1.5']], kinds('float'));
    const cell = column(dom, 0)[0];
    assert.ok(cell.classList.contains('is-null') && cell.classList.contains('num'));
    assert.strictEqual(cell.textContent, '');
    assert.ok(cell.querySelector('.acc-close'), 'it keeps the room of the closing parenthesis, like the numbers');
  });

  it('draws a number with text nodes and spans only (no markup from the data)', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1234567']], kinds('integer'));
    const cell = column(dom, 0)[0];
    assert.deepStrictEqual(Array.from(cell.children).map((c) => c.tagName), ['SPAN', 'SPAN', 'SPAN']);
    assert.strictEqual(
      cell.innerHTML,
      '1<span class="grp">234</span><span class="grp">567</span><span class="acc-close" aria-hidden="true"></span>'
    );
  });

  it('copies the stored text, not what the format draws', () => {
    const copyFrom = (value: string) => {
      const { dom } = loadWebview();
      show(dom, ['n'], [[value], ['3']], kinds('float'));
      column(dom, 0)[0].dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }));
      let copied = '';
      const event = new dom.window.Event('copy', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
      event.clipboardData = { setData: (_type: string, text: string) => { copied = text; } };
      doc(dom).dispatchEvent(event);
      return copied;
    };
    assert.strictEqual(copyFrom('1234567.5'), '1234567.5');
    assert.strictEqual(copyFrom('-1234.50'), '-1234.50');
    assert.strictEqual(copyFrom('0.00'), '0.00');
  });

  it('measures the fraction again over the rows a filter reply shows', () => {
    const { dom, postedMessages } = loadWebview();
    show(dom, ['n'], [['1.123'], ['2']], kinds('float'));
    assert.deepStrictEqual(pads(column(dom, 0)), [null, '000']);
    const input = doc(dom).querySelector<HTMLInputElement>('#csv-table input.col-filter')!;
    input.value = '2';
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const seq = (postedMessages.filter((m) => (m as { type: string }).type === 'filter').at(-1) as { seq: number }).seq;
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'filter-data', payload: { seq, rows: [['2'], ['2.5']], matchCount: 2 } },
    }));
    assert.deepStrictEqual(pads(column(dom, 0)), ['0', null]);
  });

  it('keeps the alignment when the original rows come back', () => {
    const { dom } = loadWebview();
    show(dom, ['n'], [['1234'], ['2']], kinds('integer'));
    const input = doc(dom).querySelector<HTMLInputElement>('#csv-table input.col-filter')!;
    input.value = '1';
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.value = '';
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.ok(column(dom, 0).every((td) => td.classList.contains('num')));
    assert.strictEqual(column(dom, 0).length, 2);
  });

  describe('in a table drawn as a window of rows (more than 500)', () => {
    const ROW_HEIGHT = 20;

    /** A DOM with "layout": a tbody is as tall as its rows, the scroll wrapper is 400px high. */
    function loadWithLayout() {
      const loaded = loadWebview();
      const win = loaded.dom.window as unknown as {
        Element: { prototype: { getBoundingClientRect: () => unknown } };
        HTMLElement: { prototype: object };
      };
      win.Element.prototype.getBoundingClientRect = function (this: Element) {
        const height = this.tagName === 'TBODY' ? this.children.length * ROW_HEIGHT : 0;
        return { height, width: 0, top: 0, left: 0, right: 0, bottom: height, x: 0, y: 0 };
      };
      Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get(this: HTMLElement) {
          return this.classList.contains('scroll-wrapper') ? 400 : 0;
        },
      });
      return loaded;
    }

    const rows = Array.from({ length: 5000 }, (_, i) => [String((i + 1) * 1000), `row ${i + 1}`]);
    const wrapper = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.scroll-wrapper')!;
    const drawnCells = (dom: JSDOM) =>
      Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table tbody tr:not(.row-spacer) td:nth-child(2)'));

    it('draws the window with the alignment once ticked, and every window scrolled to', async () => {
      const { dom } = loadWithLayout();
      show(dom, ['n', 'label'], rows, kinds('integer', 'text'), []);
      assert.ok(drawnCells(dom).length < 100, 'a window, not the whole table');
      assert.ok(drawnCells(dom).every((td) => !td.classList.contains('num')));

      tick(dom, 0);
      assert.ok(drawnCells(dom).length < 100);
      assert.ok(drawnCells(dom).every((td) => td.classList.contains('num')));
      assert.strictEqual(drawnCells(dom)[0].querySelectorAll('.grp').length, 1);
      assert.strictEqual(drawnCells(dom)[0].textContent, '1000');

      wrapper(dom).scrollTop = 50000;
      wrapper(dom).dispatchEvent(new dom.window.Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      const scrolled = drawnCells(dom);
      assert.ok(scrolled.every((td) => td.classList.contains('num')), 'rows drawn by scrolling are aligned too');
      assert.ok(Number(scrolled[0].textContent) > 2000 * 1000);
    });

    it('keeps the scroll position and the selection when the box is ticked', async () => {
      const { dom } = loadWithLayout();
      show(dom, ['n', 'label'], rows, kinds('integer', 'text'), []);
      wrapper(dom).scrollTop = 50000;
      wrapper(dom).dispatchEvent(new dom.window.Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      const target = drawnCells(dom)[5];
      target.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }));
      assert.ok(doc(dom).querySelector('td.is-selected'));

      tick(dom, 0);
      assert.strictEqual(wrapper(dom).scrollTop, 50000);
      assert.ok(doc(dom).querySelector('td.is-selected'), 'the selection is drawn again');
    });

    it('lines up a window whose rows were just replaced by a filter reply', () => {
      const { dom, postedMessages } = loadWithLayout();
      show(dom, ['n', 'label'], rows, kinds('integer', 'text'));
      const input = doc(dom).querySelector<HTMLInputElement>('#csv-table input.col-filter')!;
      input.value = '>0';
      input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const seq = (postedMessages.filter((m) => (m as { type: string }).type === 'filter').at(-1) as { seq: number }).seq;
      const matches = Array.from({ length: 800 }, (_, i) => [String(i + 1), 'x']);
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
        data: { type: 'filter-data', payload: { seq, rows: matches, matchCount: 800 } },
      }));
      assert.ok(drawnCells(dom).length < 100 && drawnCells(dom).length > 0);
      assert.ok(drawnCells(dom).every((td) => td.classList.contains('num')));
    });
  });

  describe('after a refresh', () => {
    const payload = (headers: string[], rows: string[][], extra: Partial<MultiTableData> = {}): MultiTableParseOutcome => ({
      success: true,
      errors: [],
      data: {
        tables: [{ name: 'a', type: 'table' }],
        selectedTable: 'a',
        data: { headers, rows, rowCount: rows.length, columnCount: headers.length },
        capabilities: { refresh: true },
        ...extra,
      },
    });

    it('is on before the new statistics arrive, for the same columns', () => {
      let answer = true;
      const { dom } = loadWebview(undefined, (request) =>
        answer ? { table: request.table, seq: request.seq, stats: kinds('integer', 'text') } : undefined);
      sendDuckdbData(dom, payload(['n', 't'], [['1234', 'a']]));
      tick(dom, 0);
      assert.ok(column(dom, 0)[0].classList.contains('num'));
      answer = false; // the new handle's scan is still running
      sendDuckdbData(dom, payload(['n', 't'], [['5678', 'b']], { reload: { at: '2026-11-19T10:00:00.000Z' } }));
      assert.strictEqual(column(dom, 0)[0].textContent, '5678');
      assert.ok(column(dom, 0)[0].classList.contains('num'));
      assert.ok(!column(dom, 1)[0].classList.contains('num'));
      assert.ok(doc(dom).querySelector('#csv-table thead th.is-num'));
    });

    it('is dropped when the columns changed', () => {
      let answer = true;
      const { dom } = loadWebview(undefined, (request) =>
        answer ? { table: request.table, seq: request.seq, stats: kinds('integer', 'text') } : undefined);
      sendDuckdbData(dom, payload(['n', 't'], [['1234', 'a']]));
      tick(dom, 0);
      answer = false;
      sendDuckdbData(dom, payload(['m', 't'], [['5678', 'b']], { reload: { at: '2026-11-19T10:00:00.000Z' } }));
      assert.strictEqual(doc(dom).querySelectorAll('td.num').length, 0);
    });

    it('is taken back when the new statistics are skipped or fail (the type is unknown)', () => {
      for (const later of [{ skippedReason: 'too big' }, undefined]) {
        let first = true;
        const { dom } = loadWebview(undefined, (request) => {
          const stats = first ? kinds('integer') : later;
          first = false;
          return { table: request.table, seq: request.seq, stats };
        });
        sendDuckdbData(dom, payload(['n'], [['1234']]));
        tick(dom, 0);
        assert.ok(column(dom, 0)[0].classList.contains('num'));
        sendDuckdbData(dom, payload(['n'], [['5678']], { reload: { at: '2026-11-19T10:00:00.000Z' } }));
        assert.strictEqual(column(dom, 0)[0].textContent, '5678');
        assert.strictEqual(doc(dom).querySelectorAll('td.num, th.is-num, .grp').length, 0);
      }
    });

    it('keeps the choice, and draws nothing new, when the same statistics come back', () => {
      const { dom } = loadWebview(undefined, (request) => ({ table: request.table, seq: request.seq, stats: kinds('integer') }));
      sendDuckdbData(dom, payload(['n'], [['1234']]));
      tick(dom, 0);
      sendDuckdbData(dom, payload(['n'], [['5678']], { reload: { at: '2026-11-19T10:00:00.000Z' } }));
      assert.ok(column(dom, 0)[0].classList.contains('num'));
      assert.strictEqual(column(dom, 0)[0].querySelectorAll('.grp').length, 1);
    });
  });
});

describe('webview main.js numeric columns are right-aligned', () => {
  afterEach(closeWebviews);

  const doc = (dom: JSDOM) => dom.window.document;
  const stats = (...types: ColumnStats['type'][]): TableStats => ({
    columns: types.map((type) => ({ type, nullCount: 0, distinctCount: 1 })),
  });
  const send = (dom: JSDOM, rows: Array<Array<string | null>>, columnKinds?: ColumnStats['type'][]) =>
    sendCsvData(dom, {
      success: true,
      errors: [],
      data: { headers: ['n', 'label'], rows, rowCount: rows.length, columnCount: 2, ...(columnKinds && { columnKinds }) },
    });
  const cells = (dom: JSDOM, c: number) =>
    Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table tbody tr:not(.row-spacer)')).map(
      (tr) => tr.querySelectorAll<HTMLElement>('td:not(.row-num)')[c]
    );
  const headerCells = (dom: JSDOM) => Array.from(doc(dom).querySelectorAll<HTMLElement>('#csv-table thead tr:first-child th:not(.row-num)'));

  it('aligns a column the host calls numeric on the first paint, before any statistics', () => {
    const { dom } = loadWebview(undefined, null);
    send(dom, [['10', 'a'], ['9', 'b']], ['integer', 'text']);
    assert.ok(cells(dom, 0).every((td) => td.classList.contains('is-number')));
    assert.ok(cells(dom, 1).every((td) => !td.classList.contains('is-number')));
    assert.deepStrictEqual(headerCells(dom).map((th) => th.classList.contains('is-num')), [true, false]);
    assert.deepStrictEqual(cells(dom, 0).map((td) => td.textContent), ['10', '9']);
  });

  it('aligns decimals too, and leaves mixed, text, boolean, date and unknown kinds left', () => {
    for (const [kind, aligned] of [['float', true], ['mixed', false], ['text', false], ['boolean', false], ['date', false], ['empty', false]] as const) {
      const { dom } = loadWebview(undefined, null);
      send(dom, [['1', 'a']], [kind, 'text']);
      assert.strictEqual(cells(dom, 0)[0].classList.contains('is-number'), aligned, kind);
    }
    const { dom } = loadWebview(undefined, null);
    send(dom, [['1', 'a']]);
    assert.strictEqual(doc(dom).querySelectorAll('td.is-number, th.is-num').length, 0);
  });

  it('draws a NULL in a numeric column aligned too, with no text in the cell', () => {
    const { dom } = loadWebview(undefined, null);
    send(dom, [[null, 'a'], ['1', 'b']], ['integer', 'text']);
    const nullCell = cells(dom, 0)[0];
    assert.ok(nullCell.classList.contains('is-null') && nullCell.classList.contains('is-number'));
    assert.strictEqual(nullCell.textContent, '');
  });

  it('lets the statistics (the whole table) have the last word', () => {
    replyStats = stats('mixed', 'text');
    const { dom } = loadWebview();
    send(dom, [['10', 'a']], ['integer', 'text']);
    assert.strictEqual(doc(dom).querySelectorAll('td.is-number, th.is-num').length, 0);
    replyStats = stats('integer', 'integer');
    const second = loadWebview();
    send(second.dom, [['10', '5']], ['text', 'text']);
    assert.strictEqual(doc(second.dom).querySelectorAll('td.is-number').length, 2);
  });

  it('keeps the host\'s kinds when the statistics fail or are skipped', () => {
    for (const reply of [undefined, { skippedReason: 'too big' }]) {
      const { dom } = loadWebview(undefined, (request) => ({ table: request.table, seq: request.seq, stats: reply }));
      send(dom, [['10', 'a']], ['integer', 'text']);
      assert.ok(cells(dom, 0)[0].classList.contains('is-number'), JSON.stringify(reply));
    }
  });

  it('draws a column in the Accounting format as that, not as plain', () => {
    replyStats = stats('integer', 'text');
    const { dom } = loadWebview();
    send(dom, [['1234', 'a']], ['integer', 'text']);
    const strip = doc(dom).querySelector<HTMLButtonElement>('#csv-table thead button.col-profile[data-col="0"]')!;
    strip.click();
    const box = doc(dom).querySelector<HTMLInputElement>('#stats-card .card-format input')!;
    box.checked = true;
    box.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.ok(cells(dom, 0)[0].classList.contains('num'));
    assert.ok(!cells(dom, 0)[0].classList.contains('is-number'));
    assert.strictEqual(cells(dom, 0)[0].textContent, '1234');
  });

  it('keeps the alignment on the rows of a filter reply', () => {
    replyStats = undefined;
    const { dom, postedMessages } = loadWebview();
    send(dom, [['1', 'Rome'], ['2', 'Oslo']], ['integer', 'text']);
    const box = doc(dom).querySelector<HTMLInputElement>('#csv-table thead tr:nth-child(2) input')!;
    box.value = 'Rome';
    box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const request = postedMessages.filter((m) => (m as { type: string }).type === 'filter').at(-1) as { seq: number };
    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        data: { type: 'filter-data', payload: { seq: request.seq, rows: [['1', 'Rome']], matchCount: 1 } },
      })
    );
    assert.strictEqual(cells(dom, 0).length, 1);
    assert.ok(cells(dom, 0)[0].classList.contains('is-number'));
  });

  it('keeps the alignment in the rows of a virtualized window', () => {
    const { dom } = loadWebview(undefined, null);
    const win = dom.window as unknown as { Element: { prototype: { getBoundingClientRect: () => unknown } }; HTMLElement: { prototype: object } };
    win.Element.prototype.getBoundingClientRect = function (this: Element) {
      const height = this.tagName === 'TBODY' ? this.children.length * 20 : 0;
      return { height, width: 0, top: 0, left: 0, right: 0, bottom: height, x: 0, y: 0 };
    };
    Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.classList.contains('scroll-wrapper') ? 400 : 0; },
    });
    send(dom, Array.from({ length: 2000 }, (_, i) => [String(i), 'x']), ['integer', 'text']);
    assert.ok(doc(dom).querySelectorAll('tr.row-spacer').length > 0, 'the table is windowed');
    const drawn = cells(dom, 0);
    assert.ok(drawn.length > 0 && drawn.length < 2000);
    assert.ok(drawn.every((td) => td.classList.contains('is-number')));
  });

  it('aligns the numeric columns of a query result from the kinds the host sent', () => {
    const { dom, postedMessages } = loadWebview(undefined, null);
    sendDuckdbData(dom, {
      success: true,
      errors: [],
      data: {
        tables: [{ name: 'a', type: 'table' }],
        selectedTable: 'a',
        data: { headers: ['x'], rows: [['1']], rowCount: 1, columnCount: 1, columnKinds: ['text'] },
        capabilities: { query: true },
        querySuggestion: 'select 1',
      },
    });
    doc(dom).querySelector<HTMLButtonElement>('button.sql-toggle')!.click();
    doc(dom).querySelector<HTMLTextAreaElement>('textarea.query-input')!.value = 'select 1 as n, \'a\' as t';
    doc(dom).querySelector<HTMLButtonElement>('button.query-run')!.click();
    const run = postedMessages.filter((m) => (m as { type: string }).type === 'run-query').at(-1) as { seq: number };
    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        data: {
          type: 'query-data',
          payload: {
            seq: run.seq,
            data: { headers: ['n', 't'], rows: [['1', 'a']], rowCount: 1, columnCount: 2, columnKinds: ['integer', 'text'] },
            truncated: false,
            elapsedMs: 1,
          },
        },
      })
    );
    assert.ok(doc(dom).querySelector('.result-chip'));
    assert.ok(cells(dom, 0)[0].classList.contains('is-number'));
    assert.ok(!cells(dom, 1)[0].classList.contains('is-number'));
  });
});

describe('webview main.js er diagram', () => {
  afterEach(closeWebviews);

  const doc = (dom: JSDOM) => dom.window.document;
  const erdTable = (name: string, columns: string[] = ['id'], extra: Partial<ErdTable> = {}): ErdTable => ({
    name,
    table: name,
    type: 'table',
    columns: columns.map((c, i) => ({ name: c, type: 'INTEGER', ...(c === 'id' && i === 0 && { pk: 1 }) })),
    ...extra,
  });
  /** customers <- orders <- order_lines, a lone table, and a key to a table the file lacks. */
  const model: ErdModel = {
    schemas: ['main'],
    tables: [
      erdTable('customers', ['id', 'name']),
      erdTable('orders', ['id', 'customer_id', 'coupon_id']),
      erdTable('order_lines', ['id', 'order_id']),
      erdTable('lonely'),
      erdTable('?missing:coupons', ['id'], { type: 'missing', table: 'coupons' }),
    ],
    edges: [
      { from: 'orders', fromColumns: ['customer_id'], to: 'customers', toColumns: ['id'] },
      { from: 'order_lines', fromColumns: ['order_id'], to: 'orders', toColumns: ['id'] },
      { from: 'orders', fromColumns: ['coupon_id'], to: '?missing:coupons', toColumns: ['id'] },
    ],
  };

  const gridPayload = (extra: Partial<MultiTableData> = {}): MultiTableParseOutcome => ({
    success: true,
    errors: [],
    data: {
      tables: [
        { name: 'customers', type: 'table' },
        { name: 'orders', type: 'table' },
      ],
      selectedTable: 'customers',
      data: { headers: ['id', 'name'], rows: [['1', 'Acme']], rowCount: 1, columnCount: 2 },
      capabilities: { query: true, erd: true },
      querySuggestion: 'select 1',
      ...extra,
    },
  });

  const requests = (posted: unknown[]) =>
    posted.filter((m) => (m as { type: string }).type === 'get-erd') as Array<{ type: string; seq: number; schema?: string; focus?: string; hops?: unknown }>;
  const reply = (dom: JSDOM, payload: ErdPayload) =>
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'erd-data', payload } }));
  /** What the host would answer to the newest request, over `m`. */
  const answer = (dom: JSDOM, posted: unknown[], m: ErdModel = model) => {
    const request = requests(posted).at(-1)!;
    const payload = buildErdPayload(m, { type: 'get-erd', seq: request.seq, schema: request.schema, focus: request.focus, hops: request.hops as 1 });
    reply(dom, payload);
    return payload;
  };
  const toggle = (dom: JSDOM) => doc(dom).querySelector<HTMLButtonElement>('button.erd-toggle')!;
  const area = (dom: JSDOM) => doc(dom).querySelector<HTMLElement>('.erd-area')!;
  const nodes = (dom: JSDOM) => Array.from(doc(dom).querySelectorAll<SVGElement>('.erd-node'));
  const node = (dom: JSDOM, name: string) => nodes(dom).find((n) => n.getAttribute('data-name') === name)!;
  const key = (dom: JSDOM, target: EventTarget, k: string, init: KeyboardEventInit = {}) =>
    target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
  const click = (dom: JSDOM, target: Element) => target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  /** A page with the diagram open and the host's answer applied. */
  function opened(m: ErdModel = model, payload: MultiTableParseOutcome = gridPayload()) {
    const loaded = loadWebview(undefined, null);
    sendDuckdbData(loaded.dom, payload);
    toggle(loaded.dom).click();
    answer(loaded.dom, loaded.postedMessages, m);
    return loaded;
  }
  const transform = (dom: JSDOM) => doc(dom).querySelector('.erd-viewport')!.getAttribute('transform');

  it('offers the Diagram button only when the host can draw one', () => {
    const none = loadWebview(undefined, null);
    sendDuckdbData(none.dom, gridPayload({ capabilities: { query: true } }));
    assert.strictEqual(doc(none.dom).querySelector('button.erd-toggle'), null);
    assert.strictEqual(doc(none.dom).querySelector('.erd-area'), null);

    const some = loadWebview(undefined, null);
    sendDuckdbData(some.dom, gridPayload());
    assert.strictEqual(toggle(some.dom).getAttribute('aria-pressed'), 'false');
    assert.strictEqual(area(some.dom).hidden, true);
    assert.strictEqual(requests(some.postedMessages).length, 0, 'nothing is asked for until it is opened');
  });

  it('asks for the diagram when opened, and swaps the grid for it without rebuilding the grid', () => {
    const { dom, postedMessages } = loadWebview(undefined, null);
    sendDuckdbData(dom, gridPayload());
    const table = doc(dom).querySelector('#csv-table')!;
    toggle(dom).click();
    assert.deepStrictEqual(requests(postedMessages).map((r) => ({ schema: r.schema, hops: r.hops })), [{ schema: 'main', hops: 1 }]);
    assert.strictEqual(toggle(dom).getAttribute('aria-pressed'), 'true');
    assert.strictEqual(area(dom).hidden, false);
    assert.strictEqual(doc(dom).querySelector<HTMLElement>('.table-area')!.hidden, true);
    assert.match(area(dom).textContent ?? '', /Loading diagram/);

    answer(dom, postedMessages);
    toggle(dom).click();
    assert.strictEqual(area(dom).hidden, true);
    assert.strictEqual(doc(dom).querySelector<HTMLElement>('.table-area')!.hidden, false);
    assert.strictEqual(doc(dom).querySelector('#csv-table'), table, 'the grid is the same element');
  });

  it('draws a box per table and a line per relationship, as text and SVG elements only', () => {
    const { dom } = opened();
    assert.deepStrictEqual(nodes(dom).map((n) => n.getAttribute('data-name')).sort(), ['?missing:coupons', 'customers', 'lonely', 'order_lines', 'orders']);
    assert.strictEqual(doc(dom).querySelectorAll('.erd-edge').length, 3);
    const orders = node(dom, 'orders');
    assert.strictEqual(orders.querySelector('.erd-title')!.textContent, 'orders');
    assert.deepStrictEqual(Array.from(orders.querySelectorAll('.erd-col')).map((t) => t.textContent), ['id', 'customer_id', 'coupon_id']);
    assert.deepStrictEqual(Array.from(orders.querySelectorAll('.erd-mark')).map((t) => t.textContent), ['PK', 'FK', 'FK']);
    assert.ok(node(dom, '?missing:coupons').classList.contains('is-missing'));
    assert.strictEqual(doc(dom).querySelector('.erd-status')!.textContent, '5 tables · 3 relationships');
    assert.strictEqual(doc(dom).querySelectorAll('.erd-area img, .erd-area script').length, 0);
  });

  it('keeps a hostile table name as text', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const m: ErdModel = { schemas: ['main'], tables: [erdTable(evil, ['<b>id</b>'])], edges: [] };
    const { dom } = opened(m);
    assert.strictEqual(node(dom, evil).querySelector('.erd-title')!.textContent, evil);
    assert.strictEqual(doc(dom).querySelectorAll('.erd-area img, .erd-area b').length, 0);
  });

  it('ignores an answer to a request that was replaced', () => {
    const { dom, postedMessages } = loadWebview(undefined, null);
    sendDuckdbData(dom, gridPayload());
    toggle(dom).click();
    const first = requests(postedMessages)[0];
    reply(dom, buildErdPayload(model, { type: 'get-erd', seq: first.seq + 99 }));
    assert.strictEqual(nodes(dom).length, 0, 'a reply nobody asked for is dropped');
    answer(dom, postedMessages);
    assert.strictEqual(nodes(dom).length, 5);
  });

  it('shows the SQL box and the diagram by turns', () => {
    const { dom } = opened();
    doc(dom).querySelector<HTMLButtonElement>('button.sql-toggle')!.click();
    assert.strictEqual(area(dom).hidden, true);
    assert.strictEqual(toggle(dom).getAttribute('aria-pressed'), 'false');
    assert.strictEqual(doc(dom).querySelector<HTMLElement>('.query-panel')!.hidden, false);
    toggle(dom).click();
    assert.strictEqual(area(dom).hidden, false);
    assert.strictEqual(doc(dom).querySelector<HTMLElement>('.query-panel')!.hidden, true);
    assert.strictEqual(doc(dom).querySelector('button.sql-toggle')!.getAttribute('aria-expanded'), 'false');
  });

  it('focuses on a table from its header target or the F key, and follows 1, 2 or all steps', () => {
    const { dom, postedMessages } = opened();
    click(dom, node(dom, 'orders').querySelector('.erd-focus-button')!);
    assert.deepStrictEqual(requests(postedMessages).at(-1), { type: 'get-erd', seq: requests(postedMessages).at(-1)!.seq, schema: 'main', focus: 'orders', hops: 1 });
    answer(dom, postedMessages);
    assert.deepStrictEqual(nodes(dom).map((n) => n.getAttribute('data-name')).sort(), ['?missing:coupons', 'customers', 'order_lines', 'orders']);
    assert.strictEqual(doc(dom).querySelector('.erd-hop[aria-pressed="true"]')!.textContent, '1');

    const hops = Array.from(doc(dom).querySelectorAll<HTMLButtonElement>('.erd-hop'));
    hops[2].click();
    assert.strictEqual(requests(postedMessages).at(-1)!.hops, 'all');
    answer(dom, postedMessages);

    key(dom, node(dom, 'customers'), 'f');
    assert.strictEqual(requests(postedMessages).at(-1)!.focus, 'customers');
    answer(dom, postedMessages);

    doc(dom).querySelector<HTMLButtonElement>('.erd-show-all')!.click();
    assert.strictEqual(requests(postedMessages).at(-1)!.focus, undefined);
    answer(dom, postedMessages);
    assert.strictEqual(nodes(dom).length, 5);
    assert.strictEqual(doc(dom).querySelector('.erd-hops'), null);
  });

  it('opens a table in the grid with Enter or a double click, and goes back to the grid', () => {
    const { dom, postedMessages } = opened();
    key(dom, node(dom, 'orders'), 'Enter');
    assert.deepStrictEqual(postedMessages.filter((m) => (m as { type: string }).type === 'select-table'), [{ type: 'select-table', table: 'orders' }]);
    assert.strictEqual(area(dom).hidden, true);
    assert.strictEqual(doc(dom).querySelector<HTMLElement>('.table-area')!.hidden, false);
  });

  it('only closes the diagram for the table the grid already shows, and cannot open a missing one', () => {
    const { dom, postedMessages } = opened();
    node(dom, '?missing:coupons').dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    assert.strictEqual(area(dom).hidden, false);
    node(dom, 'customers').dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    assert.strictEqual(area(dom).hidden, true);
    assert.strictEqual(postedMessages.filter((m) => (m as { type: string }).type === 'select-table').length, 0);
  });

  it('lists the relationships as text and a click brings its table into focus', () => {
    const { dom } = opened();
    const items = Array.from(doc(dom).querySelectorAll<HTMLButtonElement>('.erd-relation'));
    assert.deepStrictEqual(items.map((b) => b.textContent), [
      'orders(customer_id) → customers(id)',
      'order_lines(order_id) → orders(id)',
      'orders(coupon_id) → coupons(id)',
    ]);
    assert.strictEqual(doc(dom).querySelector('.erd-relations > summary')!.textContent, 'Relationships (3)');
    items[1].click();
    assert.strictEqual(doc(dom).activeElement, node(dom, 'order_lines'));
  });

  it('dims everything but the neighbours of the table under the pointer or the keyboard', () => {
    const { dom } = opened();
    const svg = doc(dom).querySelector('.erd-svg')!;
    node(dom, 'orders').dispatchEvent(new dom.window.MouseEvent('mouseenter'));
    assert.ok(svg.classList.contains('has-highlight'));
    assert.deepStrictEqual(nodes(dom).filter((n) => n.classList.contains('is-related')).map((n) => n.getAttribute('data-name')).sort(), ['?missing:coupons', 'customers', 'order_lines', 'orders']);
    assert.strictEqual(doc(dom).querySelectorAll('.erd-edge.is-related').length, 3);
    node(dom, 'orders').dispatchEvent(new dom.window.MouseEvent('mouseleave'));
    assert.ok(!svg.classList.contains('has-highlight'));
  });

  it('zooms and fits with the buttons and the keyboard', () => {
    const { dom } = opened();
    assert.strictEqual(transform(dom), 'translate(16 16) scale(1)');
    doc(dom).querySelector<HTMLButtonElement>('button.erd-zoom[aria-label="Zoom in"]')!.click();
    // (jsdom has no layout: the window is 0 x 0, so the zoom pivots on the corner.)
    assert.strictEqual(transform(dom), 'translate(20 20) scale(1.25)');
    key(dom, doc(dom).querySelector('.erd-canvas')!, '-');
    key(dom, doc(dom).querySelector('.erd-canvas')!, '-');
    assert.match(transform(dom)!, /scale\(0\.8\)$/);
    key(dom, doc(dom).querySelector('.erd-canvas')!, '0');
    assert.strictEqual(transform(dom), 'translate(16 16) scale(1)');
    key(dom, doc(dom).querySelector('.erd-canvas')!, 'ArrowRight');
    assert.strictEqual(transform(dom), 'translate(-32 16) scale(1)');
  });

  it('copies the Mermaid text through the copy event', () => {
    const { dom } = opened();
    const copied: Array<[string, string]> = [];
    (doc(dom) as unknown as { execCommand: (c: string) => boolean }).execCommand = () => {
      const event = new dom.window.Event('copy', { bubbles: true, cancelable: true });
      Object.assign(event, { clipboardData: { setData: (type: string, value: string) => copied.push([type, value]) } });
      doc(dom).dispatchEvent(event);
      return true;
    };
    doc(dom).querySelector<HTMLButtonElement>('button.erd-copy')!.click();
    assert.strictEqual(copied.length, 1);
    assert.strictEqual(copied[0][0], 'text/plain');
    assert.ok(copied[0][1].startsWith('erDiagram\n'));
    assert.ok(copied[0][1].includes('customers |o--o{ orders'));
    assert.strictEqual(doc(dom).querySelector('.erd-status')!.textContent, 'Copied as Mermaid');
  });

  it('asks again after a refresh and keeps the diagram open and where it was zoomed', () => {
    const { dom, postedMessages } = opened();
    doc(dom).querySelector<HTMLButtonElement>('button.erd-zoom[aria-label="Zoom in"]')!.click();
    sendDuckdbData(dom, gridPayload({ reload: { at: '2026-01-01T00:00:00.000Z' } }));
    assert.strictEqual(area(dom).hidden, false);
    assert.strictEqual(requests(postedMessages).length, 2);
    assert.strictEqual(nodes(dom).length, 5, 'the old picture stays until the new one arrives');
    answer(dom, postedMessages);
    assert.strictEqual(transform(dom), 'translate(20 20) scale(1.25)');
  });

  it('asks again when it is opened after a refresh that came while it was closed', () => {
    const { dom, postedMessages } = opened();
    toggle(dom).click();
    sendDuckdbData(dom, gridPayload({ reload: { at: '2026-01-01T00:00:00.000Z' } }));
    assert.strictEqual(requests(postedMessages).length, 1, 'nothing is asked for while it is closed');
    toggle(dom).click();
    assert.strictEqual(requests(postedMessages).length, 2, 'the old picture is of the old database');
    assert.match(area(dom).textContent ?? '', /Loading diagram/);
    assert.strictEqual(nodes(dom).length, 0);
    answer(dom, postedMessages);
    assert.strictEqual(nodes(dom).length, 5);
  });

  it('does not keep an error as the answer, nor lose the choices because of it', () => {
    const { dom, postedMessages } = opened();
    click(dom, node(dom, 'orders').querySelector('.erd-focus-button')!);
    const failed = requests(postedMessages).at(-1)!;
    reply(dom, { seq: failed.seq, schema: 'main', schemas: [], tables: [], hops: 1, error: 'The file is not open' });
    assert.match(area(dom).textContent ?? '', /The file is not open/);
    toggle(dom).click();
    toggle(dom).click();
    const retry = requests(postedMessages).at(-1)!;
    assert.ok(retry.seq > failed.seq, 'opening it again asks again');
    assert.strictEqual(retry.focus, 'orders', 'the focus the user chose is kept');
    answer(dom, postedMessages);
    assert.strictEqual(nodes(dom).length > 0, true);
  });

  it('a double-click on the focus target focuses; it does not also open the table', () => {
    const { dom, postedMessages } = opened();
    const target = node(dom, 'orders').querySelector('.erd-focus-button')!;
    target.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    assert.strictEqual(postedMessages.filter((m) => (m as { type: string }).type === 'select-table').length, 0);
    assert.strictEqual(area(dom).hidden, false);
  });

  it('gives way to the grid when a table is picked', () => {
    const { dom } = opened();
    sendDuckdbData(dom, gridPayload({ selectedTable: 'orders' }));
    assert.strictEqual(area(dom).hidden, true);
    assert.strictEqual(toggle(dom).getAttribute('aria-pressed'), 'false');
  });

  it('starts from the shown table when the schema is too large to draw whole, once', () => {
    const { dom, postedMessages } = loadWebview(undefined, null);
    sendDuckdbData(dom, gridPayload());
    toggle(dom).click();
    const tooLarge = { seq: requests(postedMessages).at(-1)!.seq, schema: 'main', schemas: ['main'], tables: [{ name: 'customers', type: 'table' as const }], hops: 1 as const, tooLarge: { tables: 900, max: 150 } };
    reply(dom, tooLarge);
    assert.strictEqual(requests(postedMessages).length, 2);
    assert.strictEqual(requests(postedMessages)[1].focus, 'customers');
    // Still too large around that table: no third request, the user is told.
    reply(dom, { ...tooLarge, seq: requests(postedMessages).at(-1)!.seq, focus: 'customers' });
    assert.strictEqual(requests(postedMessages).length, 2);
    assert.match(doc(dom).querySelector('.erd-area .message')!.textContent!, /900 tables, too many/);
  });

  it('says so when there are no foreign keys, when the file was cut short, and when it failed', () => {
    const plain: ErdModel = { schemas: ['main'], tables: [erdTable('a'), erdTable('b')], edges: [], truncated: true };
    const { dom, postedMessages } = opened(plain);
    const notes = Array.from(doc(dom).querySelectorAll('.erd-note')).map((n) => n.textContent);
    assert.strictEqual(notes.length, 2);
    assert.match(notes[0]!, /No foreign keys are declared in this file/);
    assert.match(notes[1]!, /more tables or columns/);
    assert.strictEqual(nodes(dom).length, 2);

    click(dom, node(dom, 'a').querySelector('.erd-focus-button')!);
    reply(dom, { seq: requests(postedMessages).at(-1)!.seq, schema: 'main', schemas: [], tables: [], hops: 1, error: 'boom' });
    assert.strictEqual(doc(dom).querySelector('.erd-area .message.error')!.textContent, 'boom');
    assert.strictEqual(doc(dom).querySelector('.erd-canvas'), null);
  });

  it('draws what the database does not declare dotted, says what it is, and focuses across schemas', () => {
    const dbt: ErdModel = {
      schemas: ['main', 'staging'],
      tables: [erdTable('orders', ['id', 'customer_id']), erdTable('staging.customers', ['id'], { schema: 'staging', table: 'customers' })],
      edges: [{ from: 'orders', fromColumns: ['customer_id'], to: 'staging.customers', toColumns: ['id'], origin: 'dbt-test' }],
    };
    const { dom, postedMessages } = opened(dbt);
    assert.strictEqual(doc(dom).querySelectorAll('.erd-edge.is-undeclared').length, 1);
    const notes = Array.from(doc(dom).querySelectorAll('.erd-note')).map((n) => n.textContent);
    assert.strictEqual(notes.length, 1, 'one note, not also "no foreign keys"');
    assert.match(notes[0]!, /Dotted lines come from dbt/);
    assert.deepStrictEqual(Array.from(doc(dom).querySelectorAll('.erd-relation')).map((b) => b.textContent), [
      'orders(customer_id) → staging.customers(id) (dbt relationships test)',
    ]);
    assert.strictEqual(node(dom, 'staging.customers').querySelector('.erd-title')!.textContent, 'staging.customers');

    key(dom, node(dom, 'staging.customers'), 'f');
    answer(dom, postedMessages, dbt);
    assert.strictEqual(doc(dom).querySelector<HTMLSelectElement>('select.erd-select')!.value, 'staging');
    assert.strictEqual(node(dom, 'orders').querySelector('.erd-title')!.textContent, 'main.orders');
  });

  it('offers a schema picker for several schemas and draws the chosen one', () => {
    const two: ErdModel = {
      schemas: ['main', 'hr'],
      tables: [erdTable('a'), erdTable('hr.staff', ['id'], { schema: 'hr', table: 'staff' })],
      edges: [],
    };
    const { dom, postedMessages } = opened(two);
    const select = doc(dom).querySelector<HTMLSelectElement>('select.erd-select')!;
    assert.deepStrictEqual(Array.from(select.options).map((o) => o.value), ['main', 'hr']);
    select.value = 'hr';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(requests(postedMessages).at(-1)!.schema, 'hr');
    answer(dom, postedMessages, two);
    assert.deepStrictEqual(nodes(dom).map((n) => n.getAttribute('data-name')), ['hr.staff']);
    assert.strictEqual(doc(dom).querySelector('.erd-label') !== null, true);
  });

  it('has no Diagram button when the file has no tables', () => {
    const { dom } = loadWebview(undefined, null);
    sendDuckdbData(dom, { success: true, errors: [], data: { ...(gridPayload() as { data: MultiTableData }).data, tables: [] } });
    assert.strictEqual(doc(dom).querySelector('button.erd-toggle'), null);
  });
});
