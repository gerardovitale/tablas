// @ts-check
'use strict';

(function () {
  const vscode = acquireVsCodeApi();

  // Above this row count, switch to table-layout: fixed (see styles.css)
  // to skip the full-content layout pass. Below it, auto layout looks
  // better (columns hug their actual content) and the pass is cheap
  // enough not to matter.
  const LARGE_TABLE_ROW_THRESHOLD = 500;
  // Row virtualization: a table with more rows than this draws only the rows around the
  // viewport (plus ROW_OVERSCAN beyond each edge) between two spacer rows that stand in for the
  // rest, so a 200k-row table costs a screenful of DOM, not 200k x columns of it. The window is
  // redrawn once the viewport gets within ROW_WINDOW_MARGIN rows of an edge of what is drawn.
  const VIRTUALIZE_ABOVE_ROWS = LARGE_TABLE_ROW_THRESHOLD;
  const ROW_OVERSCAN = 30;
  const ROW_WINDOW_MARGIN = 10;
  /** Rows drawn to measure how tall one is (every row is one line, so they are all alike). */
  const ROW_MEASURE_SAMPLE = 20;

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /**
   * How each ColumnStats.type is shown: a 16x16 outline icon (stroked with
   * currentColor by `.type-icon`, so it follows the theme) and a name. Kinds are
   * told apart by shape first; the per-kind colour in styles.css only adds to
   * that, so high-contrast themes and colour-blind users lose nothing. Each
   * shape is `[tag, attributes]`; `solid: '1'` marks a filled dot.
   * @typedef {{ icon: Array<[string, Record<string, string>]>, name: string }} KindInfo
   * @type {Record<string, KindInfo>}
   */
  const KIND_INFO = {
    // #
    integer: { name: 'integer', icon: [['path', { d: 'M6.5 2.5 5.5 13.5M11 2.5 10 13.5M3 6h10.5M2.5 10h10.5' }]] },
    // # with a decimal point
    float: {
      name: 'float',
      icon: [
        ['path', { d: 'M5.5 2.5 4.5 11.5M10 2.5 9 11.5M2.5 5.5h9M2 9h9' }],
        ['circle', { cx: '13', cy: '12.5', r: '1.3', solid: '1' }],
      ],
    },
    // a switch
    boolean: {
      name: 'boolean',
      icon: [
        ['rect', { x: '1.5', y: '4.5', width: '13', height: '7', rx: '3.5' }],
        ['circle', { cx: '10.5', cy: '8', r: '1.6', solid: '1' }],
      ],
    },
    // a calendar
    date: {
      name: 'date/time',
      icon: [
        ['rect', { x: '2.5', y: '3.5', width: '11', height: '10', rx: '1.5' }],
        ['path', { d: 'M2.5 6.5h11M5.5 2v3M10.5 2v3' }],
      ],
    },
    // lines of text
    text: { name: 'text', icon: [['path', { d: 'M2.5 4h11M2.5 8h11M2.5 12h6.5' }]] },
    // two arrows crossing
    mixed: { name: 'mixed types', icon: [['path', { d: 'M2 4.5h2.5L11 11.5h3M2 11.5h2.5L11 4.5h3M12 2.5l2 2-2 2M12 9.5l2 2-2 2' }]] },
    // { }
    other: {
      name: 'nested or binary',
      icon: [['path', { d: 'M6 2.5c-1.5 0-2 .8-2 2v2c0 1-.6 1.5-1.5 1.5.9 0 1.5.5 1.5 1.5v2c0 1.2.5 2 2 2M10 2.5c1.5 0 2 .8 2 2v2c0 1 .6 1.5 1.5 1.5-.9 0-1.5.5-1.5 1.5v2c0 1.2-.5 2-2 2' }]],
    },
    // a crossed-out circle
    empty: {
      name: 'no values',
      icon: [
        ['circle', { cx: '8', cy: '8', r: '5.5' }],
        ['path', { d: 'M4.2 11.8 11.8 4.2' }],
      ],
    },
  };

  /**
   * @typedef {Object} ColumnModel
   * @property {number} index
   * @property {string} name
   * @property {import('../../src/tableData').ColumnStats} column
   * @property {KindInfo} info
   * @property {number} nonNull
   * @property {number} nullFrac
   * @property {string} nullText   "0", or "N (P%)"
   * @property {string} nullPct    percentage text without the % sign
   * @property {string} distinctText
   * @property {number | undefined} distinctRatio  distinct / non-null, 0..1
   * @property {string | undefined} distinctTag    "unique" | "constant"
   * @property {string | undefined} rangeText      "min → max" for date columns
   * @property {string} summary    accessible name for the profile button
   * @property {string | undefined} description  the column's description (dbt docs), if the host has one
   */

  /**
   * A column sort, as the `filter` request carries it (see src/filterMessage.ts).
   * @typedef {{ column: number, dir: 'asc' | 'desc' }} SortSpec
   */

  /**
   * The rendered table plus everything the stats UI needs after the fact.
   * Reassigned on every renderTable; undefined while no table is shown.
   *
   * Statistics are always on but still arrive after the rows: `stats` walks
   * idle -> pending (a `get-stats` request is in flight) -> ready (profile
   * strips attached) | skipped (the host deliberately didn't compute them;
   * `skippedReason` says why) | failed. The table itself never waits on any
   * of it.
   *
   * Column filtering is a second, independent state machine on the same view:
   * `filter` walks none -> pending (a `filter` request is in flight) -> active
   * (the tbody shows the host's matches) | invalid (some box didn't parse; rows
   * unchanged) | failed (the host couldn't run it; original rows restored). The
   * header, the profile strips and the focused input are never re-rendered --
   * only the tbody is swapped. A column sort rides on the same request (`sort`,
   * set by the header's sort buttons): `none` means the original rows in their
   * own order, so a sort alone also makes the view `pending`/`active`.
   * `shownSort` is the sort of the rows on screen, which the header falls back
   * to when a request with a new sort was not run (invalid filter text). When a
   * request with filters and a sort fails, the filters are asked for again alone
   * (`sortNote` says why the sort went, with that answer).
   *
   * `found` is the in-table find's result over the rows on screen, `findUi` its bar.
   * `matchCount` is how many rows the host's filter/sort reply covers (undefined while the
   * original rows show), `partial` marks a query result that has more rows than it holds:
   * together they say whether the find sees every row (see `rowsNotLoaded`).
   * @type {{ wrapper: HTMLElement, thead: HTMLElement, tbody: HTMLElement, ths: HTMLElement[],
   *          gutterTh: HTMLElement, statusEl: HTMLElement, statsBar: HTMLElement,
   *          tableName: string | undefined, headers: string[], rowCount: number, totalRowCount?: number,
   *          coverNote: string | undefined, models: ColumnModel[] | undefined,
   *          skippedReason: string | undefined,
   *          stats: 'idle' | 'pending' | 'ready' | 'skipped' | 'failed',
   *          originalRows: Array<Array<string | null>>, baseStatsText: string,
   *          filterInputs: HTMLInputElement[], clearButton: HTMLButtonElement,
   *          sortButtons: HTMLButtonElement[], sort?: SortSpec, shownSort?: SortSpec,
   *          sentFilters?: boolean, sortNote?: string,
   *          findUi: FindUi, found: FindResults, matchCount?: number, partial?: boolean,
   *          filterSeq: number, filterTimer: number | undefined,
   *          pendingScroll?: { top: number, left: number },
   *          rowsHidden?: boolean, statsSeq?: number,
   *          numEligible?: Array<'integer' | 'float' | undefined>, numChosen?: boolean[],
   *          numDecimals?: Array<number | null | undefined>, numKey?: string,
   *          numFormat?: Array<{ decimals?: number | null, plain?: boolean } | null>,
   *          kinds?: import('../../src/tableData').ColumnKind[],
   *          numCols?: Array<NumCol | null>,
   *          resultSeq?: number, isResult?: boolean,
   *          rowHeight?: number, scrollQueued?: boolean,
   *          shownRows?: Array<Array<string | null>>, sel?: Selection, selectionEl?: HTMLElement,
   *          win?: { rows: Array<Array<string | null>>, rowHeight: number, start: number, end: number, top: HTMLElement, bottom: HTMLElement },
   *          descriptions: Array<string | undefined>,
   *          filter: 'none' | 'pending' | 'active' | 'invalid' | 'failed' } | undefined}
   */
  let currentView;

  // Webview-wide `filter` request counter: every request takes the next number
  // and only a reply carrying the newest one is applied. Never reset, so a
  // reply for a table that has since been replaced can't collide with a new one.
  let filterSeqCounter = 0;
  // The same for `get-stats` requests.
  let statsSeqCounter = 0;
  const FILTER_DEBOUNCE_MS = 250;
  // Mirrors filterLimits.maxTextLength in src/filter.ts: the host rejects longer text.
  const MAX_FILTER_TEXT_LENGTH = 1000;
  const FILTER_HELP =
    'Filter this column. text: contains · !text: does not contain · =text: equals · =: empty · !=: not empty · ' +
    '> >= < <=: compare numbers or dates · \\text: literal. Esc clears. Alt+click a cell to filter by its value.';

  /** @type {{ card: HTMLElement, trigger: HTMLElement, th: HTMLElement } | undefined} */
  let openCard;

  /**
   * The table picker's open popup, if any (at most one). `root` is the whole
   * picker (trigger + popup), so a press on the trigger is "inside".
   * @type {{ root: HTMLElement, close: (restoreFocus: boolean) => void } | undefined}
   */
  let openPicker;
  let pickerIdCounter = 0;

  /** @param {string} tag @param {Record<string, string>=} attrs @returns {HTMLElement} */
  function el(tag, attrs) {
    const elem = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        elem.setAttribute(k, v);
      }
    }
    return elem;
  }

  /** @param {string} tag @param {Record<string, string>=} attrs @returns {SVGElement} */
  function svgEl(tag, attrs) {
    const elem = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        elem.setAttribute(k, v);
      }
    }
    return elem;
  }

  function clearApp() {
    if (openPicker) { openPicker.close(false); }
    closeCard(false);
    closeSuggest();
    const app = document.getElementById('app');
    if (app) { app.textContent = ''; }
  }

  // Appends a message paragraph without clearing #app first -- used by
  // renderTable's empty-data branch so a sibling table selector (multi-table
  // sources) survives. showMessage (below) is the clear-then-append version
  // used everywhere else, where #app should be replaced wholesale.
  function appendMessage(text, isError, host) {
    const app = host || document.getElementById('app');
    if (!app) { return; }
    const p = el('p', { class: isError ? 'message error' : 'message' });
    p.textContent = text;
    app.appendChild(p);
  }

  function showMessage(text, isError) {
    clearApp();
    appendMessage(text, isError);
  }

  // ── Statistics: formatting and per-column view models ─────────────────

  /** @param {number} n */
  function formatNumber(n) {
    // `n === 0` is also true for -0, which would otherwise print as "-0"
    // (bin edges just below zero round to it).
    const value = n === 0 ? 0 : n;
    return Number.isInteger(value) ? value.toLocaleString() : String(Number(value.toPrecision(6)));
  }

  /** @param {number} pct 0..100 */
  function formatPercent(pct) {
    return pct > 0 && pct < 0.1 ? '<0.1' : String(Number(pct.toFixed(1)));
  }

  /** @param {number} n */
  function trimWidth(n) {
    return String(Number(n.toFixed(2)));
  }

  /**
   * Everything the header strip and the detail card need
   * to say about one column, computed once per render.
   * @param {import('../../src/tableData').TableStats} stats
   * @param {{ headers: string[], rowCount: number, totalRowCount?: number }} data
   * @returns {ColumnModel[]}
   */
  function buildColumnModels(stats, data) {
    // Stats cover the whole table, which can be more rows than are shown.
    const totalRows = data.totalRowCount != null ? data.totalRowCount : data.rowCount;
    return stats.columns.map((column, index) => {
      const info = KIND_INFO[column.type] || KIND_INFO.other;
      const name = data.headers[index] !== undefined ? data.headers[index] : '';
      const nonNull = Math.max(0, totalRows - column.nullCount);
      const nullFrac = totalRows > 0 ? column.nullCount / totalRows : 0;
      const nullPct = formatPercent(nullFrac * 100);
      const nullText = column.nullCount > 0
        ? `${column.nullCount.toLocaleString()}${totalRows > 0 ? ` (${nullPct}%)` : ''}`
        : '0';

      const distinctText = column.distinctCount === undefined
        ? '—'
        : (column.distinctIsLowerBound ? '≥ ' : '') + column.distinctCount.toLocaleString();
      const distinctRatio = column.distinctCount !== undefined && nonNull > 0
        ? Math.min(1, column.distinctCount / nonNull)
        : undefined;
      /** @type {string | undefined} */
      let distinctTag;
      if (column.distinctCount !== undefined && !column.distinctIsLowerBound && nonNull > 1) {
        if (column.distinctCount === 1) {
          distinctTag = 'constant';
        } else if (column.distinctCount === nonNull) {
          distinctTag = 'unique';
        }
      }
      const rangeText = column.type === 'date' && column.min !== undefined && column.max !== undefined
        ? `${column.min} → ${column.max}`
        : undefined;

      const typeName = column.nativeType ? `${info.name}, ${column.nativeType}` : info.name;
      const summary = `Details for ${name}: ${typeName}, `
        + (column.nullCount > 0 ? `${nullText} nulls` : 'no nulls')
        + (column.distinctCount !== undefined ? `, ${distinctText} distinct` : '');

      return {
        index, name, column, info, nonNull, nullFrac, nullText, nullPct,
        distinctText, distinctRatio, distinctTag, rangeText, summary,
        description: data.descriptions ? data.descriptions[index] : undefined,
      };
    });
  }

  // ── Statistics: histogram ─────────────────────────────────────────────

  /** @param {number} v */
  function snap(v) {
    return Math.round(v * 1e6) / 1e6;
  }

  /**
   * Value range covered by histogram bin `i`. The webview never receives bin
   * edges; it re-derives them from (type, lo, hi, bin count), which is all
   * planHistogram in src/columnStats.ts computes them from. Mirrors it:
   * integer columns use width (hi-lo+1)/bins so a small span gets one bin per
   * value, floats use (hi-lo)/bins. Keep both in sync -- render.test.ts
   * brute-forces this against planHistogram/bucketIndex.
   * @param {string} kind
   * @param {import('../../src/tableData').HistogramStats} histogram
   * @param {number} i
   */
  function binLabel(kind, histogram, i) {
    const bins = histogram.counts.length;
    const last = i === bins - 1;
    if (kind === 'integer') {
      const width = (histogram.hi - histogram.lo + 1) / bins;
      const first = Math.ceil(snap(histogram.lo + i * width));
      const end = last ? histogram.hi : Math.ceil(snap(histogram.lo + (i + 1) * width)) - 1;
      return first >= end ? formatNumber(first) : `${formatNumber(first)}–${formatNumber(end)}`;
    }
    const width = (histogram.hi - histogram.lo) / bins;
    const from = formatNumber(histogram.lo + i * width);
    const to = formatNumber(last ? histogram.hi : histogram.lo + (i + 1) * width);
    return last ? `[${from}, ${to}]` : `[${from}, ${to})`;
  }

  /**
   * Bar chart of a numeric column's distribution. Built as SVG with
   * setAttribute only: the CSP has no 'unsafe-inline' for styles, so bar
   * geometry can't go through style="" attributes.
   * @param {ColumnModel} model
   * @param {{ width: number, height: number, className: string, tooltips: 'none' | 'group',
   *           decorative?: boolean, stretch?: boolean }} opts
   *   tooltips: 'group' wraps each bin in a <g> with a <title> and a
   *   full-height transparent hit rect so empty bins are hoverable.
   */
  function renderHistogram(model, opts) {
    const histogram = /** @type {import('../../src/tableData').HistogramStats} */ (model.column.histogram);
    const { width, height } = opts;
    const svg = svgEl('svg', {
      class: `stats-hist ${opts.className}`,
      viewBox: `0 0 ${width} ${height}`,
    });
    if (opts.stretch) {
      svg.setAttribute('preserveAspectRatio', 'none');
    }
    const counts = histogram.counts;
    const total = counts.reduce((a, b) => a + b, 0);
    const maxCount = Math.max(...counts);
    if (opts.decorative) {
      svg.setAttribute('aria-hidden', 'true');
    } else {
      const peak = counts.indexOf(maxCount);
      svg.setAttribute('role', 'img');
      svg.setAttribute(
        'aria-label',
        `Distribution from ${formatNumber(histogram.lo)} to ${formatNumber(histogram.hi)}` +
          (opts.tooltips === 'group' ? `. Most values: ${binLabel(model.column.type, histogram, peak)} (${counts[peak].toLocaleString()})` : '')
      );
    }
    const slot = width / counts.length;
    counts.forEach((count, i) => {
      // 1px minimum so a small but non-empty bin stays visible next to a tall one.
      const barHeight = count === 0 ? 0 : Math.max(1, (count / maxCount) * (height - 2));
      const bar = svgEl('rect', {
        class: 'bar',
        x: String(i * slot),
        y: String(height - barHeight),
        width: String(Math.max(1, slot - 1)),
        height: String(barHeight),
      });
      if (opts.tooltips === 'group') {
        const tip = svgEl('title');
        const share = total > 0 ? ` (${formatPercent((count / total) * 100)}%)` : '';
        tip.textContent = `${binLabel(model.column.type, histogram, i)}: ${count.toLocaleString()} value${count !== 1 ? 's' : ''}${share}`;
        const group = svgEl('g', { class: 'bin' });
        group.appendChild(tip);
        group.appendChild(svgEl('rect', {
          class: 'bin-hit', x: String(i * slot), y: '0', width: String(slot), height: String(height),
        }));
        group.appendChild(bar);
        svg.appendChild(group);
      } else {
        svg.appendChild(bar);
      }
    });
    return svg;
  }

  // ── Statistics: small shared widgets ──────────────────────────────────

  /** @param {ColumnModel} model */
  function renderTypeBadge(model) {
    const label = typeLabel(model);
    const badge = el('span', {
      class: `type-badge type-${model.column.type}`,
      'data-kind': model.column.type,
      role: 'img',
      'aria-label': label,
      title: label,
    });
    const svg = svgEl('svg', { class: 'type-icon', width: '14', height: '14', viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    for (const [tag, attrs] of model.info.icon) {
      const { solid, ...rest } = attrs;
      svg.appendChild(svgEl(tag, solid ? { ...rest, class: 'type-icon-solid' } : rest));
    }
    badge.appendChild(svg);
    return badge;
  }

  /** "integer", or "integer · BIGINT" when the source names its own type. @param {ColumnModel} model */
  function typeLabel(model) {
    return model.column.nativeType ? `${model.info.name} · ${model.column.nativeType}` : model.info.name;
  }

  /**
   * Valid-vs-null bar. A tiny null share still keeps one visible unit of
   * width, so "a few nulls" never looks identical to "no nulls".
   * @param {ColumnModel} model
   * @param {boolean=} large
   */
  function renderNullBar(model, large) {
    const svg = svgEl('svg', {
      class: large ? 'nullbar nullbar-lg' : 'nullbar',
      viewBox: '0 0 100 4',
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
    });
    const validWidth = model.column.nullCount > 0 ? Math.min(99, (1 - model.nullFrac) * 100) : 100;
    svg.appendChild(svgEl('rect', { class: 'nullbar-null', x: '0', y: '0', width: '100', height: '4' }));
    svg.appendChild(svgEl('rect', { class: 'nullbar-valid', x: '0', y: '0', width: trimWidth(validWidth), height: '4' }));
    return svg;
  }

  /** @param {number} ratio 0..1 */
  function renderDistinctBar(ratio) {
    const svg = svgEl('svg', {
      class: 'distbar',
      viewBox: '0 0 100 4',
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
    });
    svg.appendChild(svgEl('rect', { class: 'distbar-track', x: '0', y: '0', width: '100', height: '4' }));
    svg.appendChild(svgEl('rect', {
      class: 'distbar-fill', x: '0', y: '0', width: trimWidth(ratio > 0 ? Math.max(1, ratio * 100) : 0), height: '4',
    }));
    return svg;
  }

  // ── Statistics: column header profile strip ───────────────────────────

  /**
   * The compact strip inside a column header: type
   * badge + null bar on top, a distribution summary underneath. It is a
   * <button> so it is keyboard-reachable and opens the detail card.
   * @param {ColumnModel} model
   */
  function renderProfileStrip(model) {
    const button = el('button', {
      type: 'button',
      class: 'col-profile',
      'data-col': String(model.index),
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      'aria-label': model.summary,
    });
    button.title = model.summary;

    const top = el('span', { class: 'profile-row' });
    top.appendChild(renderTypeBadge(model));
    top.appendChild(renderNullBar(model));
    if (model.column.nullCount > 0) {
      const pct = el('span', { class: 'null-pct' });
      pct.textContent = `${model.nullPct}%`;
      top.appendChild(pct);
    }
    button.appendChild(top);

    // Fixed height whatever it holds, so every header in the row stays aligned.
    const dist = el('span', { class: 'profile-dist' });
    const kind = model.column.type;
    /** @param {string} text @param {string} cls */
    const addText = (text, cls) => {
      const span = el('span', { class: cls });
      span.textContent = text;
      dist.appendChild(span);
    };
    if (kind === 'integer' || kind === 'float') {
      if (model.column.histogram) {
        dist.appendChild(renderHistogram(model, {
          width: 100, height: 24, className: 'hist-mini', tooltips: 'none', decorative: true, stretch: true,
        }));
      } else {
        addText(model.distinctTag === 'constant' ? 'constant' : '—', 'dist-text');
      }
    } else if (kind === 'text') {
      if (model.distinctRatio !== undefined) {
        dist.appendChild(renderDistinctBar(model.distinctRatio));
      }
      addText(`${model.distinctText} distinct`, 'dist-text');
      if (model.distinctTag) {
        addText(model.distinctTag, 'dist-tag');
      }
    } else if (kind === 'date') {
      addText(model.rangeText !== undefined ? model.rangeText : '—', 'range-text');
    } else if (kind === 'boolean' || kind === 'mixed') {
      addText(`${model.distinctText} distinct`, 'dist-text');
    }
    button.appendChild(dist);
    return button;
  }

  // ── Statistics: status ────────────────────────────────────────────────

  /** A live-region span beside the stats bar. Empty (and so invisible) when there is nothing to say. */
  function renderStatsStatus() {
    return el('span', { class: 'stats-status', role: 'status', 'aria-live': 'polite' });
  }

  function applyStatsStatus() {
    const view = currentView;
    if (!view) { return; }
    let text = '';
    if (view.stats === 'pending') {
      text = 'Computing…';
    } else if (view.stats === 'failed') {
      text = 'Statistics unavailable for this table';
    } else if (view.stats === 'skipped') {
      text = view.skippedReason || '';
    }
    view.statusEl.textContent = text;
    // A long skip reason is ellipsised in the bar; the title keeps it readable.
    if (view.stats === 'skipped') {
      view.statusEl.title = text;
    } else {
      view.statusEl.removeAttribute('title');
    }
  }

  // ── Statistics: loading ───────────────────────────────────────────────

  /**
   * Asks the extension host for this table's statistics, once per rendered
   * view, right after its rows are in the DOM. The state flips to 'pending'
   * *before* posting, so a reply that lands synchronously (as it does in
   * tests) finds the view ready to receive it.
   */
  function requestStats() {
    const view = currentView;
    if (!view || view.stats !== 'idle') { return; }
    view.stats = 'pending';
    const seq = ++statsSeqCounter;
    view.statsSeq = seq;
    applyStatsStatus();
    vscode.postMessage(withTable(view, { type: 'get-stats', seq }));
  }

  /**
   * Attaches a `stats-data` reply to the view it was requested for. Replies
   * for another table, or after the view was re-rendered, are dropped (the
   * host echoes `table`; CSV/Parquet have none, so `undefined` matches).
   * @param {{ table?: string, stats?: import('../../src/tableData').TableStats } | undefined} payload
   */
  function handleStatsData(payload) {
    const view = currentView;
    // The seq is what tells this view's reply from a slower one for the same table's previous view
    // (a refresh re-renders the table while the old handle's scan may still be running).
    if (
      !view || view.stats !== 'pending' || !payload || payload.table !== view.tableName ||
      payload.result !== view.resultSeq || payload.seq !== view.statsSeq
    ) { return; }
    const stats = payload.stats;
    if (!stats || (!stats.skippedReason && (!Array.isArray(stats.columns) || stats.columns.length !== view.headers.length))) {
      view.stats = 'failed';
      clearNumericEligibility(view);
    } else if (stats.skippedReason) {
      view.stats = 'skipped';
      view.skippedReason = stats.skippedReason;
      clearNumericEligibility(view);
    } else {
      attachStats(view, stats);
    }
    applyStatsStatus();
  }

  /**
   * Appends a profile strip to every header of an already-rendered table, so
   * the table is never re-rendered.
   * @param {NonNullable<typeof currentView>} view
   * @param {import('../../src/tableData').TableStats} stats
   */
  function attachStats(view, stats) {
    const models = buildColumnModels(stats, view);
    view.models = models;
    view.stats = 'ready';
    models.forEach((model, i) => view.ths[i].appendChild(renderProfileStrip(model)));
    // The column types are known: the numeric ones can be aligned (if the user ticked them).
    view.numEligible = stats.columns.map((column) =>
      column.type === 'integer' ? 'integer' : column.type === 'float' ? 'float' : undefined);
    applyNumericFormat(view, true);
  }

  /**
   * Statistics that are skipped or failed (also on a refresh) say nothing about the types, so a
   * column the old statistics called numeric is drawn as text again.
   * @param {NonNullable<typeof currentView>} view
   */
  function clearNumericEligibility(view) {
    view.numEligible = undefined;
    applyNumericFormat(view, true);
  }

  /**
   * The user's choice for one column (the checkbox in its detail card).
   * @param {NonNullable<typeof currentView>} view
   * @param {number} column
   * @param {boolean} on
   */
  function setNumericChosen(view, column, on) {
    const chosen = view.numChosen ? view.numChosen.slice() : [];
    chosen[column] = on;
    view.numChosen = chosen;
    applyNumericFormat(view, true);
  }

  /** Most digits after the point the card offers (a stored value has at most `MAX_NUMBER_PART`). */
  const MAX_ACCOUNTING_DECIMALS = 10;

  /**
   * How many digits after the point a column in the Accounting format shows: the user's setting
   * (`null` = every stored digit), else Excel's 2 for a decimal column and 0 for an integer one.
   * @param {NonNullable<typeof currentView>} view
   * @param {number} column
   * @returns {number | null}
   */
  function effectiveDecimals(view, column) {
    const chosen = view.numDecimals ? view.numDecimals[column] : undefined;
    if (chosen !== undefined) { return chosen; }
    return view.numEligible && view.numEligible[column] === 'integer' ? 0 : 2;
  }

  /**
   * The user's decimals for one column (the box in its detail card); null = every stored digit.
   * @param {NonNullable<typeof currentView>} view
   * @param {number} column
   * @param {number | null} decimals
   */
  function setNumericDecimals(view, column, decimals) {
    const all = view.numDecimals ? view.numDecimals.slice() : [];
    all[column] = decimals;
    view.numDecimals = all;
    applyNumericFormat(view, true);
  }

  /**
   * Decides how the numeric columns are drawn: every column that is numeric by its type (the
   * statistics', else the kind the host sent with the rows; never by sniffing the shown cells:
   * `007` in a text column must stay left) is right-aligned, and the ones the user also ticked get
   * the Accounting format. It is drawing only (see `buildRows`); the cell text is never changed. With `redraw` the rows
   * on screen are drawn again, but only when what the columns show changed.
   * @param {NonNullable<typeof currentView>} view
   * @param {boolean} redraw
   */
  function applyNumericFormat(view, redraw) {
    const eligible = view.numEligible || [];
    const chosen = view.numChosen || [];
    // Per column: the Accounting format (ticked, by the statistics' type), or only the alignment
    // (every numeric column), or null for text.
    const format = view.headers.map((_, i) => {
      if (eligible[i] && chosen[i]) { return { decimals: effectiveDecimals(view, i) }; }
      return numericKindAt(view, i) !== undefined ? { plain: true } : null;
    });
    const key = format.some(Boolean) ? JSON.stringify(format) : '';
    if (key === (view.numKey || '')) { return; }
    view.numKey = key;
    view.numFormat = format;
    if (format.some((f) => f && !f.plain)) { applyNumberMarks(); }
    format.forEach((f, i) => { if (view.ths[i]) { view.ths[i].classList.toggle('is-num', !!f); } });
    if (!view.shownRows) { return; }
    view.numCols = key !== '' ? computeNumCols(format, view.shownRows) : undefined;
    // Rows hidden for a pending filter reply are drawn by that reply (`showRows`).
    if (!redraw || view.rowsHidden) { return; }
    if (view.win) {
      syncWindow(view, true);
    } else {
      renderRows(view.tbody, view.shownRows, view.numCols);
      paintSelection(view);
    }
  }

  /**
   * The numeric kind of a column, or undefined for anything else: the statistics' type once they
   * (or a refresh's restored copy) are known, else the kind the host sent with the rows, so a
   * numeric column is right-aligned from the first paint and also when the statistics are skipped.
   * @param {NonNullable<typeof currentView>} view
   * @param {number} column
   * @returns {'integer' | 'float' | undefined}
   */
  function numericKindAt(view, column) {
    const kind = view.numEligible ? view.numEligible[column] : view.kinds && view.kinds[column];
    return kind === 'integer' || kind === 'float' ? kind : undefined;
  }

  /**
   * How one numeric column is drawn: `plain` = only right-aligned with tabular digits (every
   * integer/decimal column, the text untouched); otherwise the Accounting format (see below).
   * @typedef {{ fracWidth: number, decimals: number | null, plain?: boolean }} NumCol
   */
  /** @type {NumCol} */
  const PLAIN_NUMBER_COLUMN = { fracWidth: 0, decimals: null, plain: true };

  const NUMBER_PARTS = /^([+-]?)(\d*)(\.\d*)?$/;
  // Longer runs are drawn as plain right-aligned text: the ghost padding below is one attribute per cell.
  const MAX_NUMBER_PART = 40;

  /**
   * A plain decimal number's parts (`-1234.5` -> `-`, `1234`, `.5`), or undefined for anything
   * else (an exponent, `infinity`, spaces, a very long run of digits).
   * @param {string} text
   * @returns {{ sign: string, int: string, frac: string } | undefined}
   */
  function splitNumber(text) {
    const m = NUMBER_PARTS.exec(text);
    if (!m) { return undefined; }
    const int = m[2];
    const frac = m[3] || '';
    if ((int.length === 0 && frac.length < 2) || int.length > MAX_NUMBER_PART || frac.length > MAX_NUMBER_PART) {
      return undefined;
    }
    return { sign: m[1], int, frac };
  }

  /**
   * Per column: null for text, `PLAIN_NUMBER_COLUMN` for a column that is only aligned, else for the
   * Accounting format the width of its
   * fractions (the point included) that every cell is filled up to so the points line up: the
   * chosen decimals plus the point, or, for every stored digit (`decimals` null), the widest
   * fraction among the rows being shown.
   * @param {Array<{ decimals?: number | null, plain?: boolean } | null>} format
   * @param {Array<Array<string | null>>} rows
   * @returns {Array<NumCol | null>}
   */
  function computeNumCols(format, rows) {
    return format.map((f, c) => {
      if (!f) { return null; }
      if (f.plain) { return PLAIN_NUMBER_COLUMN; }
      if (f.decimals !== null && f.decimals !== undefined) { return { fracWidth: f.decimals === 0 ? 0 : f.decimals + 1, decimals: f.decimals }; }
      let fracWidth = 0;
      for (const row of rows) {
        const cell = row[c];
        if (cell == null) { continue; }
        const parts = splitNumber(cell);
        if (parts && parts.frac.length > fracWidth) { fracWidth = parts.frac.length; }
      }
      return { fracWidth, decimals: null };
    });
  }

  // ── Accounting format ─────────────────────────────────────────────────
  //
  // Excel's Accounting number format, as a display-only layer over the stored text: digits in
  // groups of three with the language's separators, the decimal points lined up, a negative in
  // parentheses, zero as a dash, and room kept on the right for the closing parenthesis so
  // positives line up with negatives. A column shows a number of decimals (Excel's 2 by default,
  // adjustable in its card, or every stored digit): a value with more is rounded half away from
  // zero for display, one with fewer is filled with zeros. Every character the format adds or
  // changes is generated by CSS (`::before`/`::after`), and every stored character it hides stays
  // in the cell inside a zero-width `span.acc-raw`, so `textContent`, copy, Alt+click, the
  // tooltip, the filters and the selection sum read the stored value. Text nodes and spans only.

  /**
   * The thousands and decimal marks of the webview's language (VS Code's display language, which
   * the host puts in `<html lang>`; grouping is always by three, whatever the language's own pattern),
   * as CSS strings on the root: `--acc-group` / `--acc-decimal`, read by `.grp::before` and
   * `.acc-dec::before`. Values come from `Intl`, never from the data.
   */
  function applyNumberMarks() {
    const root = document.documentElement;
    let group = ',';
    let decimal = '.';
    try {
      const lang = root.lang || window.navigator.language || 'en-US';
      for (const part of new Intl.NumberFormat(lang).formatToParts(1234567.5)) {
        if (part.type === 'group') { group = part.value; }
        if (part.type === 'decimal') { decimal = part.value; }
      }
    } catch {
      // An unknown language tag: the en-US marks.
    }
    // CSSOM, not a style attribute: the CSP has no 'unsafe-inline' for styles.
    root.style.setProperty('--acc-group', JSON.stringify(group));
    root.style.setProperty('--acc-decimal', JSON.stringify(decimal));
  }

  /**
   * @param {string} classes
   * @param {string=} text
   */
  function accSpan(classes, text) {
    const span = el('span', { class: classes });
    // What CSS draws (marks, filler, rounded digits) is not the cell's value: a screen reader
    // gets the stored text, which stays in the cell.
    if (/\bacc-(open|close|dash|dec|gen|fill|pad)\b/.test(classes)) { span.setAttribute('aria-hidden', 'true'); }
    if (text !== undefined) { span.textContent = text; }
    return span;
  }

  /** The room a closing parenthesis takes, drawn only for a negative number. @param {boolean} negative */
  function accClose(negative) {
    return accSpan(negative ? 'acc-close is-shown' : 'acc-close');
  }

  /**
   * The zeros that fill a cell's fraction up to the column's widest one (`data-pad`, drawn
   * invisibly by CSS), so the points line up. @param {number} zeros
   */
  function accPad(zeros) {
    const pad = accSpan('acc-pad');
    pad.setAttribute('data-pad', '0'.repeat(zeros));
    return pad;
  }

  /**
   * A span whose text CSS draws from `data-t` (`.acc-gen::after`): what is shown is not the
   * stored text, so it must not be part of the cell's text.
   * @param {string} classes
   * @param {string} text
   */
  function accGen(classes, text) {
    const span = accSpan(classes);
    span.setAttribute('data-t', text);
    return span;
  }

  /** Zeros after the stored digits, up to the column's decimals. Visible, unlike `accPad`. @param {number} zeros */
  function accFill(zeros) {
    const fill = accSpan('acc-fill');
    fill.setAttribute('data-pad', '0'.repeat(zeros));
    return fill;
  }

  /**
   * `digits` rounded to `n` places after the point, half away from zero, with the carry into
   * `int`. On the digits' text, never through a float. Only for a fraction longer than `n`.
   * @param {string} int
   * @param {string} digits
   * @param {number} n
   * @returns {{ int: string, digits: string }}
   */
  function roundDigits(int, digits, n) {
    const keep = digits.slice(0, n);
    if (digits.charCodeAt(n) < 53) { return { int, digits: keep }; } // the next digit is 0-4
    const all = (int + keep).split('');
    let i = all.length - 1;
    while (i >= 0 && all[i] === '9') { all[i] = '0'; i--; }
    if (i >= 0) { all[i] = String(Number(all[i]) + 1); } else { all.unshift('1'); }
    const joined = all.join('');
    return { int: joined.slice(0, joined.length - n), digits: joined.slice(joined.length - n) };
  }

  /**
   * The integer digits in groups of three (`span.grp`, whose separator CSS draws). Real text, or
   * with `generated` drawn from `data-t` (a rounded value).
   * @param {HTMLElement} td
   * @param {string} int
   * @param {boolean} generated
   */
  function appendGroups(td, int, generated) {
    if (int === '') { td.appendChild(accGen('acc-gen', '0')); return; }
    const head = int.length % 3 || 3;
    td.appendChild(generated ? accGen('acc-gen', int.slice(0, head)) : document.createTextNode(int.slice(0, head)));
    for (let i = head; i < int.length; i += 3) {
      const group = int.slice(i, i + 3);
      td.appendChild(generated ? accGen('grp acc-gen', group) : accSpan('grp', group));
    }
  }

  /**
   * Draws a plain decimal number (see `splitNumber`) in the Accounting format.
   * @param {HTMLElement} td
   * @param {{ sign: string, int: string, frac: string }} parts
   * @param {{ fracWidth: number, decimals: number | null }} num the column's decimals, and the
   *   width of its fractions with the point (0 = none)
   */
  function appendAccountingNumber(td, parts, num) {
    const { sign, int, frac } = parts;
    const { fracWidth, decimals } = num;
    const digits = frac.slice(1);
    const isZero = /^0*$/.test(int) && /^0*$/.test(digits);
    const negative = sign === '-' && !isZero;
    if (isZero) {
      // The stored text stays, unseen; a dash stands where the point would be.
      td.appendChild(accSpan('acc-raw', sign + int + frac));
      td.appendChild(accSpan('acc-dash'));
      if (fracWidth > 0) {
        td.appendChild(accSpan('acc-dec acc-ghost'));
        if (fracWidth > 1) { td.appendChild(accPad(fracWidth - 1)); }
      }
      td.appendChild(accClose(false));
      return;
    }
    if (sign !== '') { td.appendChild(accSpan('acc-raw', sign)); }
    if (negative) { td.appendChild(accSpan('acc-open')); }
    if (decimals !== null && digits.length > decimals) {
      // Rounded: what is shown is not the stored digits, so it is all generated and the stored
      // text stays, unseen.
      td.appendChild(accSpan('acc-raw', int + frac));
      const rounded = roundDigits(int, digits, decimals);
      appendGroups(td, rounded.int, true);
      if (decimals > 0) {
        td.appendChild(accSpan('acc-dec'));
        td.appendChild(accGen('acc-gen', rounded.digits));
      }
    } else if (decimals !== null) {
      // The stored digits as they are, filled with zeros up to the decimals.
      appendGroups(td, int, false);
      if (frac !== '') { td.appendChild(accSpan('acc-raw', '.')); }
      if (decimals > 0) {
        td.appendChild(accSpan('acc-dec'));
        if (digits !== '') { td.appendChild(document.createTextNode(digits)); }
        if (digits.length < decimals) { td.appendChild(accFill(decimals - digits.length)); }
      }
    } else {
      // Every stored digit, the points lined up by invisible zeros.
      appendGroups(td, int, false);
      if (frac !== '') {
        td.appendChild(accSpan('acc-raw', '.'));
        td.appendChild(accSpan('acc-dec'));
        if (digits !== '') { td.appendChild(document.createTextNode(digits)); }
        if (fracWidth > frac.length) { td.appendChild(accPad(fracWidth - frac.length)); }
      } else if (fracWidth > 0) {
        td.appendChild(accSpan('acc-dec acc-ghost'));
        if (fracWidth > 1) { td.appendChild(accPad(fracWidth - 1)); }
      }
    }
    td.appendChild(accClose(negative));
  }

  // ── Statistics: detail card ───────────────────────────────────────────

  /**
   * @param {ColumnModel} model
   * @param {string | undefined} coverNote
   */
  function buildDetailCard(model, coverNote) {
    const { column } = model;
    const card = el('div', {
      id: 'stats-card',
      class: 'stats-card',
      role: 'dialog',
      'aria-labelledby': 'stats-card-title',
      tabindex: '-1',
    });

    const head = el('div', { class: 'card-head' });
    head.appendChild(renderTypeBadge(model));
    const title = el('h2', { id: 'stats-card-title', class: 'card-title' });
    title.textContent = model.name;
    title.title = model.name;
    head.appendChild(title);
    const close = el('button', { type: 'button', class: 'card-close', 'aria-label': 'Close column details' });
    close.textContent = '×';
    close.addEventListener('click', () => closeCard(true));
    head.appendChild(close);
    card.appendChild(head);

    const sub = el('p', { class: 'card-sub' });
    sub.textContent = typeLabel(model);
    card.appendChild(sub);
    if (model.description) {
      const about = el('p', { class: 'card-description' });
      about.textContent = model.description;
      card.appendChild(about);
    }

    const grid = el('dl', { class: 'card-grid' });
    /** @param {string} label @param {string} text @param {SVGElement=} extra */
    const addRow = (label, text, extra) => {
      const dt = el('dt');
      dt.textContent = label;
      const dd = el('dd');
      const span = el('span', { class: 'card-value' });
      span.textContent = text;
      span.title = text;
      dd.appendChild(span);
      if (extra) { dd.appendChild(extra); }
      grid.appendChild(dt);
      grid.appendChild(dd);
    };
    addRow('Nulls', model.nullText, renderNullBar(model, true));
    addRow(
      'Distinct',
      model.distinctText + (model.distinctRatio !== undefined ? ` · ${formatPercent(model.distinctRatio * 100)}% of non-null` : '')
    );
    if (column.min !== undefined) { addRow('Min', column.min); }
    if (column.max !== undefined) { addRow('Max', column.max); }
    if (column.mean !== undefined) { addRow('Mean', formatNumber(column.mean)); }
    card.appendChild(grid);

    if (column.histogram) {
      const hist = el('div', { class: 'card-hist' });
      hist.appendChild(renderHistogram(model, {
        width: 280, height: 96, className: 'hist-large', tooltips: 'group', stretch: true,
      }));
      const axis = el('div', { class: 'hist-axis' });
      const lo = el('span');
      lo.textContent = formatNumber(column.histogram.lo);
      const hi = el('span');
      hi.textContent = formatNumber(column.histogram.hi);
      axis.appendChild(lo);
      axis.appendChild(hi);
      hist.appendChild(axis);
      card.appendChild(hist);
    }
    const view = currentView;
    if (view && (column.type === 'integer' || column.type === 'float')) {
      // Opt-in, per column: right-aligns on the decimal point and leaves a gap every three digits.
      const label = el('label', {
        class: 'card-format',
        title: "Like Excel's Accounting format: thousands separators, decimal points lined up, negatives in parentheses, zero as a dash. Display only: the values, copying and filters are not changed.",
      });
      const box = /** @type {HTMLInputElement} */ (el('input', { type: 'checkbox' }));
      box.checked = !!(view.numChosen && view.numChosen[model.index]);
      const caption = el('span');
      caption.textContent = 'Accounting format';
      label.appendChild(box);
      label.appendChild(caption);
      card.appendChild(label);

      // How many digits after the point it shows (Excel's 2 by default); empty = every stored digit.
      const decimalsLabel = el('label', {
        class: 'card-format card-decimals',
        title: 'Digits after the decimal point, rounded for display only. Empty: every stored digit.',
      });
      const decimalsText = el('span');
      decimalsText.textContent = 'Decimals';
      const decimalsBox = /** @type {HTMLInputElement} */ (el('input', {
        type: 'number', min: '0', max: String(MAX_ACCOUNTING_DECIMALS), step: '1', placeholder: 'all',
        class: 'card-decimals-input', 'aria-label': 'Decimals shown, empty for all digits',
      }));
      const current = effectiveDecimals(view, model.index);
      decimalsBox.value = current === null ? '' : String(current);
      decimalsBox.disabled = !box.checked;
      // Applied as it is typed (not only on Enter/blur): a click on the table or Tab closes this
      // card, and the browser may not send `change` for a box that is removed with it.
      /** @param {boolean} normalize rewrite the box with the value that was applied */
      const commitDecimals = (normalize) => {
        const text = decimalsBox.value.trim();
        const typed = Math.round(Number(text));
        if (text !== '' && !Number.isFinite(typed)) { return; }
        const decimals = text === '' ? null : Math.min(MAX_ACCOUNTING_DECIMALS, Math.max(0, typed));
        if (normalize) { decimalsBox.value = decimals === null ? '' : String(decimals); }
        setNumericDecimals(view, model.index, decimals);
        positionCard(); // the column may now be wider or narrower
      };
      decimalsBox.addEventListener('input', () => commitDecimals(false));
      decimalsBox.addEventListener('change', () => commitDecimals(true));
      box.addEventListener('change', () => {
        decimalsBox.disabled = !box.checked;
        setNumericChosen(view, model.index, box.checked);
        positionCard();
      });
      decimalsLabel.appendChild(decimalsText);
      decimalsLabel.appendChild(decimalsBox);
      card.appendChild(decimalsLabel);
    }
    if (coverNote) {
      const note = el('p', { class: 'card-note' });
      note.textContent = coverNote;
      card.appendChild(note);
    }
    return card;
  }

  function positionCard() {
    if (!openCard) { return; }
    const { card, th } = openCard;
    const anchor = th.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const cardWidth = card.offsetWidth || 300;
    // Keep the card clear of the sticky row-number gutter, then inside the viewport.
    const gutterRight = currentView ? currentView.gutterTh.getBoundingClientRect().right : 0;
    const left = Math.max(8, gutterRight + 4, Math.min(anchor.left, viewportWidth - cardWidth - 8));
    // Under the whole sticky header (profile strips + filter row), so the
    // card never covers the column's own filter box.
    const headBottom = currentView ? currentView.thead.getBoundingClientRect().bottom : 0;
    const top = Math.max(anchor.bottom, headBottom) + 4;
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
    if (viewportHeight > 0) {
      card.style.maxHeight = `${Math.max(120, viewportHeight - top - 8)}px`;
    }
  }

  /** Scroll/resize: close the card if its column was scrolled out of view, else re-anchor it. */
  function repositionOrCloseCard() {
    if (!openCard || !currentView) { return; }
    const anchor = openCard.th.getBoundingClientRect();
    // An all-zero rect means "not measurable" (e.g. jsdom), not "off-screen".
    if (anchor.width > 0 || anchor.height > 0) {
      const gutterRight = currentView.gutterTh.getBoundingClientRect().right;
      const wrapperRight = currentView.wrapper.getBoundingClientRect().right;
      if (anchor.right <= gutterRight || anchor.left >= wrapperRight) {
        closeCard(false);
        return;
      }
    }
    positionCard();
  }

  /**
   * @param {ColumnModel} model
   * @param {HTMLElement} trigger
   * @param {HTMLElement} th
   */
  function openDetailCard(model, trigger, th) {
    closeCard(false);
    closeSuggest();
    const app = document.getElementById('app');
    if (!app || !currentView) { return; }
    const filterNote = currentView.filter !== 'none' && currentView.sentFilters ? 'Statistics ignore the active filter.' : undefined;
    const note = [currentView.coverNote, filterNote].filter(Boolean).join(' ') || undefined;
    const card = buildDetailCard(model, note);
    app.appendChild(card);
    openCard = { card, trigger, th };
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', 'stats-card');
    positionCard();
    card.focus();
  }

  /** @param {boolean} restoreFocus */
  function closeCard(restoreFocus) {
    if (!openCard) { return; }
    const { card, trigger } = openCard;
    openCard = undefined;
    card.remove();
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    if (restoreFocus && trigger.isConnected) {
      trigger.focus();
    }
  }

  // Document-level listeners are registered once; every one is a no-op while
  // no card is open. (`document` is the webview's own document, so there's
  // nothing to unregister.)
  document.addEventListener('pointerdown', (event) => {
    if (!openCard) { return; }
    const target = /** @type {Node} */ (event.target);
    if (!openCard.card.contains(target) && !openCard.trigger.contains(target)) {
      closeCard(false);
    }
  }, true);

  document.addEventListener('keydown', (event) => {
    if (!openCard) { return; }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeCard(true);
      return;
    }
    if (event.key === 'Tab') {
      // Non-modal dialog: tabbing out of it closes it and hands focus back to
      // its trigger, so the next Tab continues from where the user was.
      const { card } = openCard;
      const focusables = Array.from(card.querySelectorAll('button:not(:disabled), input:not(:disabled)'));
      const active = document.activeElement;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const leaving = event.shiftKey
        ? active === card || active === first
        : active === last || (focusables.length === 0 && active === card);
      if (leaving) {
        closeCard(true);
      }
    }
  });

  document.addEventListener('scroll', (event) => {
    if (openCard && !openCard.card.contains(/** @type {Node} */ (event.target))) {
      repositionOrCloseCard();
    }
  }, true);
  window.addEventListener('resize', repositionOrCloseCard);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { closeCard(false); }
  });

  // ── Selection ─────────────────────────────────────────────────────────
  //
  // Click a cell, a row number or a column name to select it (JetBrains-style): Shift extends
  // from the anchor, Cmd/Ctrl adds another range, dragging sweeps, the arrow keys move and
  // Cmd/Ctrl+C copies the selection as tab-separated text. State is by row *index* into
  // `view.shownRows` (the rows the table is showing), never by DOM node: with row
  // virtualization most rows are not in the DOM, and the ones that are get redrawn.

  /** Above this many cells a selection is counted but not summed. */
  const SELECTION_SCAN_CAP = 250000;
  const NUMERIC_CELL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

  /**
   * @typedef {{ r0: number, r1: number, c0: number, c1: number }} SelRange
   * @typedef {{ r: number, c: number }} SelSpot
   * @typedef {{ ranges: SelRange[], kind: 'cells' | 'rows' | 'cols', anchor: SelSpot, cursor: SelSpot }} Selection
   */

  /** The mouse gesture in progress (a drag extends the selection it started). @type {{ view: NonNullable<typeof currentView>, kind: 'cells' | 'rows' | 'cols' } | undefined} */
  let selectionDrag;
  /** Set only while Cmd/Ctrl+Shift+C asks the `copy` handler to add the header line. */
  let copyWithHeaders = false;

  /**
   * The range between two spots: a rectangle of cells, or whole rows / whole columns.
   * @param {'cells' | 'rows' | 'cols'} kind
   * @param {SelSpot} a
   * @param {SelSpot} b
   * @param {NonNullable<typeof currentView>} view
   * @returns {SelRange}
   */
  function makeRange(kind, a, b, view) {
    const rows = view.shownRows ? view.shownRows.length : 0;
    const cols = view.headers.length;
    const r0 = Math.min(a.r, b.r);
    const r1 = Math.max(a.r, b.r);
    const c0 = Math.min(a.c, b.c);
    const c1 = Math.max(a.c, b.c);
    if (kind === 'rows') { return { r0, r1, c0: 0, c1: cols - 1 }; }
    if (kind === 'cols') { return { r0: 0, r1: rows - 1, c0, c1 }; }
    return { r0, r1, c0, c1 };
  }

  /**
   * Plain click replaces the selection, Shift extends the active range from the anchor, Cmd/Ctrl adds a range.
   * @param {NonNullable<typeof currentView>} view
   * @param {'cells' | 'rows' | 'cols'} kind
   * @param {SelSpot} spot
   * @param {boolean} extend
   * @param {boolean} add
   */
  function applySelection(view, kind, spot, extend, add) {
    const sel = view.sel;
    if (extend && sel && sel.kind === kind) {
      const ranges = sel.ranges.slice(0, -1);
      ranges.push(makeRange(kind, sel.anchor, spot, view));
      view.sel = { ranges, kind, anchor: sel.anchor, cursor: spot };
    } else if (add && sel) {
      view.sel = { ranges: [...sel.ranges, makeRange(kind, spot, spot, view)], kind, anchor: spot, cursor: spot };
    } else {
      view.sel = { ranges: [makeRange(kind, spot, spot, view)], kind, anchor: spot, cursor: spot };
    }
    paintSelection(view);
  }

  /** @param {NonNullable<typeof currentView>} view */
  function selectAll(view) {
    const rows = view.shownRows ? view.shownRows.length : 0;
    if (rows === 0) { return; }
    const last = { r: rows - 1, c: view.headers.length - 1 };
    view.sel = { ranges: [makeRange('cells', { r: 0, c: 0 }, last, view)], kind: 'cells', anchor: { r: 0, c: 0 }, cursor: last };
    paintSelection(view);
  }

  /** @param {NonNullable<typeof currentView>} view */
  function clearSelection(view) {
    if (!view.sel) { return; }
    view.sel = undefined;
    paintSelection(view);
  }

  /** The row index a drawn <tr> stands for: its gutter number minus one. @param {Element | null} tr */
  function rowIndexOf(tr) {
    const gutter = tr && /** @type {HTMLTableRowElement} */ (tr).cells && /** @type {HTMLTableRowElement} */ (tr).cells[0];
    return gutter ? Number(gutter.textContent) - 1 : -1;
  }

  /**
   * Which cell, row or column an element is, for the kind of gesture under way.
   * @param {Element} target
   * @param {'cells' | 'rows' | 'cols'} kind
   * @param {SelSpot} fallback used for the part the element does not say (the column of a gutter cell, ...)
   * @returns {SelSpot | undefined}
   */
  function spotOf(target, kind, fallback) {
    const cell = target.closest('td, th');
    if (!cell || cell.classList.contains('spacer-cell')) { return undefined; }
    const inBody = cell.tagName === 'TD';
    const column = cell.classList.contains('row-num') ? fallback.c : /** @type {HTMLTableCellElement} */ (cell).cellIndex - 1;
    if (kind === 'cols') {
      return inBody || !(cell.parentElement && cell.parentElement.classList.contains('filter-row'))
        ? { r: 0, c: Math.max(0, column) }
        : undefined;
    }
    if (!inBody) { return undefined; }
    const r = rowIndexOf(cell.parentElement);
    return r < 0 ? undefined : { r, c: kind === 'rows' ? 0 : Math.max(0, column) };
  }

  /**
   * @param {NonNullable<typeof currentView>} view
   * @param {MouseEvent} event
   */
  function onTableMouseDown(view, event) {
    if (event.button !== 0 || event.altKey) { return; } // Alt+click is the filter shortcut
    const target = /** @type {Element | null} */ (event.target);
    if (!target || !target.closest || target.closest('input, button, textarea, select, a')) { return; }
    const cell = target.closest('td, th');
    if (!cell || !view.shownRows || cell.classList.contains('spacer-cell')) { return; }
    const extend = event.shiftKey;
    const add = event.metaKey || event.ctrlKey;
    /** @type {'cells' | 'rows' | 'cols'} */
    let kind = 'cells';
    if (cell.tagName === 'TH') {
      if (cell.parentElement && cell.parentElement.classList.contains('filter-row')) { return; }
      if (cell.classList.contains('row-num')) {
        event.preventDefault();
        view.wrapper.focus({ preventScroll: true });
        selectAll(view);
        return;
      }
      kind = 'cols';
    } else if (cell.classList.contains('row-num')) {
      kind = 'rows';
    }
    const spot = spotOf(target, kind, view.sel ? view.sel.cursor : { r: 0, c: 0 });
    if (!spot) { return; }
    // No default: it would start a native text selection and drag the page around.
    event.preventDefault();
    view.wrapper.focus({ preventScroll: true });
    applySelection(view, kind, spot, extend, add);
    selectionDrag = { view, kind };
  }

  document.addEventListener('mousemove', (event) => {
    const drag = selectionDrag;
    if (!drag) { return; }
    if (currentView !== drag.view || !(event.buttons & 1)) { selectionDrag = undefined; return; }
    const sel = drag.view.sel;
    const target = /** @type {Element | null} */ (event.target);
    if (!sel || !target || !target.closest) { return; }
    const spot = spotOf(target, drag.kind, sel.cursor);
    if (!spot || (spot.r === sel.cursor.r && spot.c === sel.cursor.c)) { return; }
    applySelection(drag.view, drag.kind, spot, true, false);
  });
  document.addEventListener('mouseup', () => { selectionDrag = undefined; });

  /**
   * Arrow keys, Home/End, PageUp/PageDown and Cmd/Ctrl+A on the focused table; Escape clears.
   * With no selection the keys are left alone (they scroll the table natively).
   * @param {NonNullable<typeof currentView>} view
   * @param {KeyboardEvent} event
   */
  function onTableKeyDown(view, event) {
    const target = /** @type {Element | null} */ (event.target);
    if (target && target.closest && target.closest('input, textarea, button, select')) { return; }
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key;
    if (mod && !event.altKey && key.toLowerCase() === 'a') {
      event.preventDefault();
      selectAll(view);
      return;
    }
    if (mod && event.shiftKey && key.toLowerCase() === 'c') {
      if (view.sel && typeof document.execCommand === 'function') {
        event.preventDefault();
        copyWithHeaders = true;
        try { document.execCommand('copy'); } finally { copyWithHeaders = false; }
      }
      return;
    }
    const sel = view.sel;
    if (key === 'Escape') {
      // An open statistics card closes first (its own handler, one level up).
      if (sel && !openCard) {
        event.stopPropagation();
        clearSelection(view);
      }
      return;
    }
    if (!sel || !view.shownRows || event.altKey) { return; }
    const rows = view.shownRows.length;
    const cols = view.headers.length;
    const { r, c } = sel.cursor;
    const page = Math.max(1, Math.floor((view.wrapper.clientHeight || 400) / rowHeightOf(view)) - 1);
    /** @type {SelSpot | undefined} */
    let next;
    switch (key) {
      case 'ArrowUp': next = { r: mod ? 0 : r - 1, c }; break;
      case 'ArrowDown': next = { r: mod ? rows - 1 : r + 1, c }; break;
      case 'ArrowLeft': next = { r, c: mod ? 0 : c - 1 }; break;
      case 'ArrowRight': next = { r, c: mod ? cols - 1 : c + 1 }; break;
      case 'Home': next = { r: mod ? 0 : r, c: 0 }; break;
      case 'End': next = { r: mod ? rows - 1 : r, c: cols - 1 }; break;
      case 'PageUp': next = { r: r - page, c }; break;
      case 'PageDown': next = { r: r + page, c }; break;
      default: return;
    }
    event.preventDefault();
    const spot = { r: Math.max(0, Math.min(rows - 1, next.r)), c: Math.max(0, Math.min(cols - 1, next.c)) };
    if (event.shiftKey) {
      // Rows/columns stay whole while extended along their own axis.
      applySelection(view, sel.kind, spot, true, false);
    } else {
      applySelection(view, 'cells', spot, false, false);
    }
    revealCell(view, spot);
  }

  /**
   * Puts a selection back after a refresh, cut to the rows the table has now (it may have shrunk).
   * @param {NonNullable<typeof currentView>} view
   * @param {Selection | undefined} previous
   */
  function restoreSelection(view, previous) {
    const rows = view.shownRows ? view.shownRows.length : 0;
    if (!previous || rows === 0) { return; }
    const last = rows - 1;
    const ranges = previous.ranges
      .filter((g) => g.r0 <= last)
      .map((g) => ({ ...g, r1: Math.min(g.r1, last) }));
    if (ranges.length === 0) { return; }
    const clamp = (/** @type {SelSpot} */ spot) => ({ r: Math.min(spot.r, last), c: spot.c });
    view.sel = { ranges, kind: previous.kind, anchor: clamp(previous.anchor), cursor: clamp(previous.cursor) };
    paintSelection(view);
  }

  /** One row's height in px: measured, else read from a drawn row, else a typical one. @param {NonNullable<typeof currentView>} view */
  function rowHeightOf(view) {
    if (view.win) { return view.win.rowHeight; }
    if (view.rowHeight) { return view.rowHeight; }
    const row = view.tbody.rows[0];
    return (row && row.getBoundingClientRect().height) || 24;
  }

  /**
   * Scrolls so the cell is in view, clear of the sticky header and gutter.
   * @param {NonNullable<typeof currentView>} view
   * @param {SelSpot} spot
   */
  function revealCell(view, spot) {
    const wrapper = view.wrapper;
    const headerHeight = view.thead.getBoundingClientRect().height;
    if (view.win) {
      // The row may not be drawn: bring its position into the viewport arithmetically, then draw it.
      const top = spot.r * view.win.rowHeight;
      const viewport = (wrapper.clientHeight || 400) - headerHeight;
      if (top < wrapper.scrollTop) { wrapper.scrollTop = top; }
      else if (top + view.win.rowHeight > wrapper.scrollTop + viewport) { wrapper.scrollTop = top + view.win.rowHeight - viewport; }
      syncWindow(view);
    }
    const tr = view.win
      ? view.tbody.rows[spot.r - view.win.start + 1]
      : view.tbody.rows[spot.r];
    const td = tr && tr.cells[spot.c + 1];
    if (!td) { return; }
    const box = td.getBoundingClientRect();
    const frame = wrapper.getBoundingClientRect();
    const gutter = view.gutterTh.getBoundingClientRect().width;
    if (box.top < frame.top + headerHeight) { wrapper.scrollTop -= frame.top + headerHeight - box.top; }
    else if (box.bottom > frame.bottom) { wrapper.scrollTop += box.bottom - frame.bottom; }
    if (box.left < frame.left + gutter) { wrapper.scrollLeft -= frame.left + gutter - box.left; }
    else if (box.right > frame.right) { wrapper.scrollLeft += box.right - frame.right; }
    syncWindow(view);
  }

  /**
   * Marks the drawn cells, row numbers and column headers that the selection covers.
   * Cheap enough to run on every redraw: only the (few) drawn rows are visited.
   * @param {NonNullable<typeof currentView>} view
   */
  function paintSelection(view) {
    const sel = view.sel;
    const ranges = sel ? sel.ranges : [];
    const cols = view.headers.length;
    const total = view.shownRows ? view.shownRows.length : 0;
    const rows = view.tbody.rows;
    for (let i = 0; i < rows.length; i++) {
      const tr = rows[i];
      if (tr.classList.contains('row-spacer')) { continue; }
      const r = rowIndexOf(tr);
      const hit = ranges.filter((g) => r >= g.r0 && r <= g.r1);
      tr.cells[0].classList.toggle('is-selected', hit.some((g) => g.c0 === 0 && g.c1 === cols - 1));
      for (let c = 0; c < cols; c++) {
        const td = tr.cells[c + 1];
        if (!td) { break; }
        td.classList.toggle('is-selected', hit.some((g) => c >= g.c0 && c <= g.c1));
        td.classList.toggle('is-cursor', !!sel && sel.kind === 'cells' && sel.cursor.r === r && sel.cursor.c === c);
      }
    }
    view.ths.forEach((th, c) => {
      th.classList.toggle('is-selected', ranges.some((g) => g.r0 === 0 && g.r1 === total - 1 && c >= g.c0 && c <= g.c1));
    });
    view.gutterTh.classList.toggle(
      'is-selected',
      ranges.some((g) => g.r0 === 0 && g.r1 === total - 1 && g.c0 === 0 && g.c1 === cols - 1)
    );
    if (view.selectionEl) {
      const text = selectionSummary(view);
      view.selectionEl.textContent = text;
      view.selectionEl.hidden = text === '';
    }
    paintFind(view);
  }

  /**
   * "12 cells selected · Sum 340 · Avg 28.3 · Min 1 · Max 99"; the figures only when every
   * non-empty selected cell is a number, and nothing for a single cell.
   * @param {NonNullable<typeof currentView>} view
   */
  function selectionSummary(view) {
    const sel = view.sel;
    const shown = view.shownRows;
    if (!sel || !shown) { return ''; }
    const cols = view.headers.length;
    let area = 0;
    for (const g of sel.ranges) { area += (g.r1 - g.r0 + 1) * (g.c1 - g.c0 + 1); }
    if (area <= 1) { return ''; }
    if (area > SELECTION_SCAN_CAP) { return `${area.toLocaleString()} cells selected`; }
    const seen = sel.ranges.length > 1 ? new Set() : undefined;
    let cells = 0;
    let nonEmpty = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    let numeric = true;
    for (const g of sel.ranges) {
      for (let r = g.r0; r <= g.r1; r++) {
        const row = shown[r] || [];
        for (let c = g.c0; c <= g.c1; c++) {
          if (seen) {
            const key = r * cols + c;
            if (seen.has(key)) { continue; }
            seen.add(key);
          }
          cells++;
          const text = (row[c] == null ? '' : row[c]).trim();
          if (text === '') { continue; }
          nonEmpty++;
          const n = NUMERIC_CELL.test(text) ? Number(text) : NaN;
          if (Number.isFinite(n)) {
            sum += n;
            if (n < min) { min = n; }
            if (n > max) { max = n; }
          } else {
            numeric = false;
          }
        }
      }
    }
    const label = `${cells.toLocaleString()} cells selected`;
    if (!numeric || nonEmpty === 0) { return label; }
    return `${label} · Sum ${formatNumber(sum)} · Avg ${formatNumber(sum / nonEmpty)} · Min ${formatNumber(min)} · Max ${formatNumber(max)}`;
  }

  /** Longest tooltip a cell gets: a multi-megabyte value must not become a tooltip. */
  const MAX_CELL_TITLE = 2000;

  /**
   * A cell's text, exactly: the cell keeps spaces (`white-space: pre`), and each tab or line
   * break is drawn as a dim glyph (`→`, `↵`) so the row stays one line and the character is
   * still visible. Text nodes and `textContent` only.
   * @param {HTMLElement} td
   * @param {string} text
   */
  function appendCellText(td, text) {
    if (!/[\t\r\n]/.test(text)) {
      td.textContent = text;
      return;
    }
    for (const part of text.split(/(\r\n|\r|\n|\t)/)) {
      if (part === '') { continue; }
      if (part === '\t' || part === '\n' || part === '\r' || part === '\r\n') {
        const glyph = el('span', { class: 'ctrl', 'aria-hidden': 'true' });
        glyph.textContent = part === '\t' ? '→' : '↵';
        td.appendChild(glyph);
      } else {
        td.appendChild(document.createTextNode(part));
      }
    }
  }

  /** One cell as a spreadsheet pastes it: quoted when it holds a tab, a line break or a quote. @param {string} text */
  function tsvCell(text) {
    return /[\t\r\n"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  /**
   * The selection as tab-separated text, one block per range. Reads the data, not the DOM,
   * so rows that are not drawn are copied too.
   * @param {NonNullable<typeof currentView>} view
   * @param {boolean} withHeaders add the column names above the first range
   */
  function selectionToTsv(view, withHeaders) {
    const sel = view.sel;
    const shown = view.shownRows;
    if (!sel || !shown) { return ''; }
    const blocks = sel.ranges.map((g, index) => {
      const lines = [];
      if (withHeaders && index === 0) {
        lines.push(view.headers.slice(g.c0, g.c1 + 1).map(tsvCell).join('\t'));
      }
      for (let r = g.r0; r <= g.r1; r++) {
        const row = shown[r] || [];
        const cells = [];
        for (let c = g.c0; c <= g.c1; c++) { cells.push(tsvCell(row[c] == null ? '' : row[c])); }
        lines.push(cells.join('\t'));
      }
      return lines.join('\n');
    });
    return blocks.join('\n');
  }

  // Registered once. Leaves a copy alone when the user is copying from a text box or has
  // selected text elsewhere (the statistics card), so those keep working.
  document.addEventListener('copy', (event) => {
    // The ER diagram's "Copy as Mermaid" button asked for this text.
    if (erd.pendingCopy !== undefined && event.clipboardData) {
      event.clipboardData.setData('text/plain', erd.pendingCopy);
      event.preventDefault();
      erd.pendingCopy = undefined;
      return;
    }
    const view = currentView;
    if (!view || !view.sel || !event.clipboardData) { return; }
    const active = document.activeElement;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) { return; }
    const selected = window.getSelection ? window.getSelection() : null;
    if (selected && selected.toString() !== '') { return; }
    event.clipboardData.setData('text/plain', selectionToTsv(view, copyWithHeaders));
    event.preventDefault();
  });


  // ── Column filtering ──────────────────────────────────────────────────

  /**
   * Replaces the body's rows. The only thing a filter reply (or a clear)
   * re-renders: the header, the profile strips and the focused filter input
   * stay exactly as they are.
   * @param {HTMLElement} tbody
   * @param {Array<Array<string | null>>} rows
   * @param {Array<NumCol | null>=} numCols see `buildRows`
   */
  function renderRows(tbody, rows, numCols) {
    tbody.textContent = '';
    tbody.appendChild(buildRows(rows, 0, rows.length, numCols));
  }

  /**
   * The <tr>s for rows [start, end), numbered by their index in `rows` (so a window
   * starting at row 5000 still counts from 5001). Odd-numbered rows are `alt` for the
   * zebra stripes, which `:nth-child` cannot do once spacer rows shift the parity.
   * @param {Array<Array<string | null>>} rows
   * @param {number} start
   * @param {number} end
   * @param {Array<NumCol | null>=} numCols per column: null (or absent) for a column drawn as text,
   *   `plain` for a numeric column that is only right-aligned, else what a column in the Accounting
   *   format needs to line up on its decimal point (see `applyNumericFormat`)
   */
  function buildRows(rows, start, end, numCols) {
    const fragment = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const tr = el('tr', i % 2 === 1 ? { class: 'alt' } : undefined);

      // Row number cell
      const rnCell = el('td', { class: 'row-num' });
      rnCell.textContent = String(i + 1);
      tr.appendChild(rnCell);

      const cells = rows[i];
      for (let c = 0; c < cells.length; c++) {
        const cell = cells[c];
        const td = el('td');
        const num = numCols ? numCols[c] : null;
        if (cell === null) {
          // NULL, unlike an empty string: the word is drawn by CSS (`td.is-null::before`), so the
          // cell holds no text and copy and filters see the data, not the label.
          td.className = !num ? 'is-null' : num.plain ? 'is-null is-number' : 'is-null num';
          td.title = 'NULL';
          if (num && !num.plain) { td.appendChild(accClose(false)); }
        } else {
          if (num && num.plain) {
            td.className = 'is-number';
            appendCellText(td, cell);
          } else if (num) {
            // A column in the Accounting format (see "Accounting format"): drawn around the text, never instead of it.
            td.className = 'num';
            const parts = splitNumber(cell);
            if (parts) {
              appendAccountingNumber(td, parts, num);
            } else {
              appendCellText(td, cell);
              td.appendChild(accClose(false));
            }
          } else {
            appendCellText(td, cell);
          }
          td.title = cell.length > MAX_CELL_TITLE ? cell.slice(0, MAX_CELL_TITLE) + '…' : cell;
        }
        tr.appendChild(td);
      }
      fragment.appendChild(tr);
    }
    return fragment;
  }

  /**
   * Shows `rows` in the view's body and brings the find (if it is open) up to date with them.
   * @param {NonNullable<typeof currentView>} view
   * @param {Array<Array<string | null>>} rows
   */
  function showRows(view, rows) {
    drawRows(view, rows);
    refreshFind(view);
  }

  /**
   * Draws `rows` in the view's body: all of them for a small table, else a window of them
   * (see VIRTUALIZE_ABOVE_ROWS). Without layout (a hidden panel, or a test DOM) one row's
   * height cannot be measured, and the whole table is drawn as before.
   * @param {NonNullable<typeof currentView>} view
   * @param {Array<Array<string | null>>} rows
   */
  function drawRows(view, rows) {
    view.win = undefined;
    // New rows: what was selected by index no longer means anything.
    view.sel = undefined;
    view.shownRows = rows;
    // The widest fraction depends on the rows being shown (a filter's matches, a sort's first rows).
    view.numCols = view.numFormat && view.numFormat.some(Boolean) ? computeNumCols(view.numFormat, rows) : undefined;
    if (rows.length <= VIRTUALIZE_ABOVE_ROWS) {
      renderRows(view.tbody, rows, view.numCols);
      paintSelection(view);
      return;
    }
    let rowHeight = view.rowHeight;
    if (!rowHeight) {
      const sample = Math.min(rows.length, ROW_MEASURE_SAMPLE);
      renderRows(view.tbody, rows.slice(0, sample), view.numCols);
      const measured = view.tbody.getBoundingClientRect().height / sample;
      if (!(measured > 0)) {
        renderRows(view.tbody, rows, view.numCols);
        paintSelection(view);
        return;
      }
      rowHeight = view.rowHeight = measured;
    }
    const columns = view.headers.length + 1; // plus the row-number gutter
    const spacer = () => {
      const tr = el('tr', { class: 'row-spacer', 'aria-hidden': 'true' });
      tr.appendChild(el('td', { class: 'spacer-cell', colspan: String(columns) }));
      return tr;
    };
    view.win = { rows, rowHeight, start: -1, end: -1, top: spacer(), bottom: spacer() };
    syncWindow(view, true);
  }

  /**
   * Redraws the window around the viewport if the viewport has moved close to an edge of
   * what is drawn (or `force`). Call it after anything that moves the scroll position from
   * script: the `scroll` event is asynchronous.
   * @param {NonNullable<typeof currentView> | undefined} view
   * @param {boolean=} force
   */
  function syncWindow(view, force) {
    const win = view && view.win;
    if (!view || !win) { return; }
    const total = win.rows.length;
    const scrollTop = view.wrapper.scrollTop;
    // A panel that is not laid out reports 0; assume a tall one rather than draw nothing.
    const viewport = view.wrapper.clientHeight || 1000;
    const needFirst = Math.floor(scrollTop / win.rowHeight);
    const needLast = Math.min(total, Math.ceil((scrollTop + viewport) / win.rowHeight));
    if (!force) {
      const topOk = win.start === 0 || needFirst >= win.start + ROW_WINDOW_MARGIN;
      const bottomOk = win.end === total || needLast <= win.end - ROW_WINDOW_MARGIN;
      if (topOk && bottomOk) { return; }
    }
    const first = Math.max(0, needFirst - ROW_OVERSCAN);
    const last = Math.min(total, Math.max(needLast, first + 1) + ROW_OVERSCAN);
    win.start = first;
    win.end = last;
    // CSSOM, not a style attribute: the CSP has no 'unsafe-inline' for styles.
    /** @type {HTMLElement} */ (win.top.firstElementChild).style.height = `${first * win.rowHeight}px`;
    /** @type {HTMLElement} */ (win.bottom.firstElementChild).style.height = `${(total - last) * win.rowHeight}px`;
    view.tbody.textContent = '';
    view.tbody.appendChild(win.top);
    view.tbody.appendChild(buildRows(win.rows, first, last, view.numCols));
    view.tbody.appendChild(win.bottom);
    paintSelection(view);
  }

  /** `scroll` events come in bursts: redraw at most once a frame. @param {NonNullable<typeof currentView>} view */
  function queueWindowSync(view) {
    if (!view.win || view.scrollQueued) { return; }
    view.scrollQueued = true;
    const run = () => {
      view.scrollQueued = false;
      if (currentView === view) { syncWindow(view); }
    };
    if (window.requestAnimationFrame) { window.requestAnimationFrame(run); } else { window.setTimeout(run, 0); }
  }

  /**
   * Addresses a request to what the view shows: its table, or the query result the host keeps
   * as a table (`result`, the seq of the run that made it). CSV/Parquet have neither.
   * @param {NonNullable<typeof currentView>} view @param {Record<string, unknown>} message
   */
  function withTable(view, message) {
    if (view.resultSeq !== undefined) { return { ...message, result: view.resultSeq }; }
    return view.tableName !== undefined ? { ...message, table: view.tableName } : message;
  }

  /**
   * Forgets the rendered table. A new table replaces the old one's filters: tell
   * the host if there were any, so it can release what it cached (and drop a
   * filter still running).
   */
  function releaseCurrentView() {
    const previous = currentView;
    if (previous) {
      cancelFilterTimer(previous);
      if (previous.filter !== 'none') {
        vscode.postMessage(withTable(previous, { type: 'filter', seq: ++filterSeqCounter, filters: [] }));
      }
      cancelFindWork(previous);
    }
    currentView = undefined;
  }

  /** @param {NonNullable<typeof currentView>} view */
  function cancelFilterTimer(view) {
    if (view.filterTimer !== undefined) {
      window.clearTimeout(view.filterTimer);
      view.filterTimer = undefined;
    }
  }

  /** The clear-all button is only there while some box holds text. @param {NonNullable<typeof currentView>} view */
  function updateFilterChrome(view) {
    view.clearButton.hidden = !view.filterInputs.some((input) => input.value !== '');
  }

  /** Back to the unfiltered table, without asking the host. @param {NonNullable<typeof currentView>} view */
  function restoreOriginalRows(view) {
    view.rowsHidden = false;
    view.matchCount = undefined;
    view.wrapper.scrollTop = 0;
    showRows(view, view.originalRows);
    view.shownSort = undefined;
    view.statsBar.textContent = view.baseStatsText;
  }

  /**
   * Sends the boxes' current text and the sort to the host (blank boxes are dropped; the
   * host parses what's left). With nothing left to filter or sort the original rows
   * are put back locally -- no round trip -- and the host is only told so it
   * can release anything it cached for this table.
   * @param {NonNullable<typeof currentView>} view
   * @param {boolean=} keepPendingScroll true only for a request sent on the user's behalf (a reload's, or the retry after a failed sort)
   * @param {string=} sortNote why the sort was dropped, shown with this request's answer (see handleFilterData)
   */
  function sendFilter(view, keepPendingScroll, sortNote) {
    cancelFilterTimer(view);
    if (currentView !== view) { return; }
    // The scroll position a reload wants back only belongs to the request the
    // reload itself sends; any filter the user changes after that starts at the top.
    if (!keepPendingScroll) { view.pendingScroll = undefined; }
    view.sortNote = sortNote;
    for (const input of view.filterInputs) {
      input.removeAttribute('aria-invalid');
      input.title = FILTER_HELP;
    }
    updateFilterChrome(view);
    const filters = view.filterInputs
      .map((input, column) => ({ column, text: input.value }))
      .filter((f) => f.text.trim() !== '');
    const sort = view.sort;
    const seq = ++filterSeqCounter;
    view.filterSeq = seq;
    if (filters.length === 0 && !sort) {
      if (view.filter !== 'none') {
        view.filter = 'none';
        restoreOriginalRows(view);
        vscode.postMessage(withTable(view, { type: 'filter', seq, filters: [] }));
      }
      return;
    }
    view.filter = 'pending';
    view.sentFilters = filters.length > 0;
    vscode.postMessage(withTable(view, {
      type: 'filter',
      seq,
      filters,
      ...(sort && { sort: { column: sort.column, dir: sort.dir } }),
    }));
  }

  /** @param {NonNullable<typeof currentView>} view */
  function scheduleFilter(view) {
    cancelFilterTimer(view);
    view.filterTimer = window.setTimeout(() => {
      view.filterTimer = undefined;
      sendFilter(view);
    }, FILTER_DEBOUNCE_MS);
  }

  /**
   * Puts back the scroll position a reload captured, once, however its filter
   * request ended (applied, invalid or failed).
   * @param {NonNullable<typeof currentView>} view
   */
  function restorePendingScroll(view) {
    const scroll = view.pendingScroll;
    view.pendingScroll = undefined;
    if (!scroll) { return; }
    view.wrapper.scrollTop = scroll.top;
    view.wrapper.scrollLeft = scroll.left;
    syncWindow(view);
  }

  /**
   * Applies a `filter-data` reply to the view it was requested for. Replies
   * that were overtaken by a newer request (or belong to another table) are
   * dropped, so a slow answer can never overwrite a newer one.
   * @param {import('../../src/filterMessage').FilterPayload | undefined} payload
   */
  function handleFilterData(payload) {
    const view = currentView;
    if (
      !view || view.filter !== 'pending' || !payload || payload.seq !== view.filterSeq ||
      payload.table !== view.tableName || payload.result !== view.resultSeq
    ) {
      return;
    }
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      // Keep whatever rows are showing; just point at the boxes that didn't parse.
      view.filter = 'invalid';
      // Nothing ran: the header goes back to the order of the rows on screen.
      setSort(view, view.shownSort);
      // A reload hid the rows while it waited for this answer; there is no answer, so the table comes back.
      if (view.rowsHidden) { restoreOriginalRows(view); }
      restorePendingScroll(view);
      for (const error of payload.errors) {
        const input = view.filterInputs[error.column];
        if (input) {
          input.setAttribute('aria-invalid', 'true');
          input.title = String(error.message);
        }
      }
      return;
    }
    // Whether the request had filter text (else it only sorted): what the stats bar says.
    const filtered = view.sentFilters !== false;
    // Why the sort was dropped before this request, if it was (said once, with this answer).
    const sortNote = view.sortNote;
    view.sortNote = undefined;
    if (typeof payload.failedReason === 'string' || !Array.isArray(payload.rows) || typeof payload.matchCount !== 'number') {
      const reason = typeof payload.failedReason === 'string' ? payload.failedReason : 'unexpected reply';
      if (filtered && view.sort) {
        // Filters with a sort: the sort may be what failed (SQLite's size cap, a time limit), and
        // the filters worked on their own. Ask for them alone, keeping the rows on screen until
        // they come, and say then why the sort went. If they fail too, the branch below says so.
        setSort(view, undefined);
        sendFilter(view, true, `sort unavailable: ${reason}`);
        return;
      }
      view.filter = 'failed';
      restoreOriginalRows(view);
      // The rows are back in their own order: so is the header.
      setSort(view, undefined);
      restorePendingScroll(view);
      const what = filtered ? 'filter' : 'sort';
      view.statsBar.textContent = `${view.baseStatsText} — ${what} unavailable: ${reason}`;
      return;
    }
    view.filter = 'active';
    view.rowsHidden = false;
    view.matchCount = payload.matchCount;
    // After a reload the user's scroll position comes back with the filtered rows.
    view.wrapper.scrollTop = 0;
    showRows(view, payload.rows);
    view.shownSort = view.sort;
    restorePendingScroll(view);
    if (!filtered) {
      // Sorted only: every row is there, in another order.
      view.statsBar.textContent = view.baseStatsText;
      return;
    }
    const total = view.totalRowCount != null ? view.totalRowCount : view.rowCount;
    let text = `${payload.matchCount.toLocaleString()} of ${total.toLocaleString()} row${total !== 1 ? 's' : ''} match`;
    if (payload.matchCount > payload.rows.length) {
      text += ` (showing first ${payload.rows.length.toLocaleString()} — increase tablas.maxRows in settings to see more)`;
    }
    if (sortNote) { text += ` — ${sortNote}`; }
    view.statsBar.textContent = text;
  }

  /**
   * Wires the filter row's inputs, the clear-all button and Alt+click. Called
   * once the view exists; every handler closes over that view, so a handler
   * that outlives a re-render finds `currentView !== view` and does nothing.
   * @param {NonNullable<typeof currentView>} view
   */
  function wireFilterRow(view) {
    view.filterInputs.forEach((input) => {
      input.addEventListener('input', () => {
        updateFilterChrome(view);
        scheduleFilter(view);
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          sendFilter(view);
        } else if (event.key === 'Escape' && input.value !== '') {
          // Clears the box, and stops here so it doesn't also close an open card.
          event.preventDefault();
          event.stopPropagation();
          input.value = '';
          sendFilter(view);
        }
      });
    });

    view.clearButton.addEventListener('click', () => {
      for (const input of view.filterInputs) { input.value = ''; }
      sendFilter(view);
      if (view.filterInputs[0]) { view.filterInputs[0].focus(); }
    });

    // Alt+click a cell: filter its column to exactly that value.
    view.tbody.addEventListener('click', (event) => {
      if (!event.altKey) { return; }
      const cell = /** @type {Element} */ (event.target).closest('td');
      if (!cell || cell.classList.contains('row-num') || cell.classList.contains('spacer-cell')) { return; }
      const column = /** @type {HTMLTableCellElement} */ (cell).cellIndex - 1; // minus the row-number gutter
      const input = view.filterInputs[column];
      // The value from the data, not the DOM (which draws NULL with CSS and tabs/line breaks as
      // glyphs). NULL becomes "=", which matches NULL and empty cells alike.
      const row = view.shownRows && view.shownRows[rowIndexOf(cell.parentElement)];
      const raw = row ? row[column] : undefined;
      const text = raw == null ? '' : raw;
      const value = '=' + text;
      // A one-line box can't hold a line break, the host rejects over-long text,
      // and it trims the box: trailing spaces would turn "=abc " into "=abc",
      // which matches nothing. (A whitespace-only cell is fine: "=" means empty.)
      if (!input || /[\r\n]/.test(value) || value.length > MAX_FILTER_TEXT_LENGTH
        || (text.trim() !== '' && /\s$/.test(text))) { return; }
      event.preventDefault();
      input.value = value;
      sendFilter(view);
    });
  }

  // ── Column sort ───────────────────────────────────────────────────────

  /**
   * A sort button's arrow: up (ascending), down (descending), or a faint pair when the
   * column is not sorted. Filled with currentColor by `.sort-icon`.
   * @param {'asc' | 'desc' | undefined} dir
   */
  function renderSortIcon(dir) {
    const svg = svgEl('svg', { class: 'sort-icon', width: '12', height: '12', viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    if (dir === 'asc') {
      svg.appendChild(svgEl('path', { d: 'M8 1.5 13 7H9.5v7.5h-3V7H3z' }));
    } else if (dir === 'desc') {
      svg.appendChild(svgEl('path', { d: 'M8 14.5 13 9H9.5V1.5h-3V9H3z' }));
    } else {
      svg.appendChild(svgEl('path', { d: 'M8 1.5 12 6.5H4zM8 14.5 12 9.5H4z' }));
    }
    return svg;
  }

  /**
   * Shows `sort` in the header: `aria-sort` on the sorted column, and every button's arrow and
   * label (which names what a click does next).
   * @param {NonNullable<typeof currentView>} view
   * @param {SortSpec | undefined} sort
   */
  function setSort(view, sort) {
    view.sort = sort;
    view.sortButtons.forEach((button, column) => {
      const dir = sort && sort.column === column ? sort.dir : undefined;
      const th = view.ths[column];
      if (dir) {
        th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
      } else {
        th.removeAttribute('aria-sort');
      }
      button.classList.toggle('is-active', !!dir);
      const name = view.headers[column];
      let label = `Sort by ${name}, ascending`;
      let title = 'Sort ascending';
      if (dir === 'asc') {
        label = `Sorted by ${name}, ascending. Sort descending`;
        title = 'Sorted ascending. Click to sort descending';
      } else if (dir === 'desc') {
        label = `Sorted by ${name}, descending. Stop sorting`;
        title = 'Sorted descending. Click to stop sorting';
      }
      button.setAttribute('aria-label', label);
      button.title = title;
      button.textContent = '';
      button.appendChild(renderSortIcon(dir));
    });
  }

  /**
   * A sort button was pressed: ascending, then descending, then the table's own order again.
   * Another column starts at ascending. The host sorts the whole table (with the filters).
   * @param {NonNullable<typeof currentView>} view
   * @param {number} column
   */
  function cycleSort(view, column) {
    if (!(column >= 0 && column < view.sortButtons.length)) { return; }
    const current = view.sort && view.sort.column === column ? view.sort.dir : undefined;
    /** @type {SortSpec | undefined} */
    let next;
    if (current === undefined) {
      next = { column, dir: 'asc' };
    } else if (current === 'asc') {
      next = { column, dir: 'desc' };
    }
    setSort(view, next);
    sendFilter(view);
  }

  // ── In-table find ─────────────────────────────────────────────────────
  //
  // Cmd/Ctrl+F opens a find bar above the grid (VS Code's own find does nothing in a webview).
  // It searches the rows the table is showing (`view.shownRows`: all of them, or a filter's
  // matches, in the sort order) and the column names, and moves the selection cursor from match
  // to match. Everything happens here: the webview already holds exactly those rows. A cell
  // matches when its text contains the search text (case-insensitive unless "Match case" is on,
  // the way a filter box's plain text does, but not trimmed and with no operators). A match is
  // one number, `(row + 1) * columns + column`, with the column names as row -1, so ascending
  // order is the navigation order.
  //
  // `find` is module state, like `query`: the bar's text and options survive a refresh, a table
  // switch and a query result. `view.found` is the result for one view and dies with it.

  const FIND_DEBOUNCE_MS = 100;
  /** Matches kept; one more and the count reads "20,000+". */
  const FIND_MAX_MATCHES = 20000;
  /** A table up to this many cells is searched in one go; a bigger one in slices, so the page stays responsive. */
  const FIND_SYNC_CELLS = 250000;
  const FIND_SLICE_CELLS = 100000;

  const find = { open: false, text: '', matchCase: false };

  /**
   * @typedef {{ positions: number[], capped: boolean, current: number, currentPos: number,
   *   scanning: boolean, painted: boolean, token: number, timer: number | undefined }} FindResults
   * @typedef {{ bar: HTMLElement, input: HTMLInputElement, caseButton: HTMLButtonElement, status: HTMLElement,
   *   prev: HTMLButtonElement, next: HTMLButtonElement, close: HTMLButtonElement }} FindUi
   */

  /** @returns {FindResults} */
  function newFindResults() {
    return { positions: [], capped: false, current: -1, currentPos: -1, scanning: false, painted: false, token: 0, timer: undefined };
  }

  /** Index of the first position >= x in an ascending list. @param {number[]} positions @param {number} x */
  function lowerBound(positions, x) {
    let lo = 0;
    let hi = positions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (positions[mid] < x) { lo = mid + 1; } else { hi = mid; }
    }
    return lo;
  }

  /** @param {number[]} positions @param {number} x */
  function hasPosition(positions, x) {
    const i = lowerBound(positions, x);
    return i < positions.length && positions[i] === x;
  }

  /**
   * @param {string} cls
   * @param {string} text
   * @param {string} label
   * @param {string} title
   * @returns {HTMLButtonElement}
   */
  function findButton(cls, text, label, title) {
    const button = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: `find-button ${cls}`, 'aria-label': label, title }));
    button.textContent = text;
    return button;
  }

  /** The find bar, hidden unless `find.open`; wired by `wireFind` once its view exists. @returns {FindUi} */
  function buildFindBar() {
    const bar = el('div', { class: 'find-bar', role: 'search', 'aria-label': 'Find in table' });
    bar.hidden = !find.open;
    const input = /** @type {HTMLInputElement} */ (el('input', {
      type: 'text',
      class: 'find-input',
      placeholder: 'Find',
      'aria-label': 'Find in table',
      autocomplete: 'off',
      spellcheck: 'false',
    }));
    input.value = find.text;
    const caseButton = findButton('find-case', 'Aa', 'Match case', 'Match case (Alt+C)');
    caseButton.setAttribute('aria-pressed', String(find.matchCase));
    const status = el('span', { class: 'find-status', role: 'status' });
    const prev = findButton('find-prev', '↑', 'Previous match', 'Previous match (Shift+Enter)');
    const next = findButton('find-next', '↓', 'Next match', 'Next match (Enter)');
    const close = findButton('find-close', '×', 'Close find', 'Close (Escape)');
    for (const child of [input, caseButton, status, prev, next, close]) { bar.appendChild(child); }
    return { bar, input, caseButton, status, prev, next, close };
  }

  /**
   * Every handler closes over the view, so one that outlives a re-render finds `currentView !== view`.
   * @param {NonNullable<typeof currentView>} view
   */
  function wireFind(view) {
    const { bar, input, caseButton, prev, next, close } = view.findUi;
    input.addEventListener('input', () => {
      find.text = input.value;
      if (find.text === '') { runFind(view, true); } else { scheduleFind(view); }
    });
    caseButton.addEventListener('click', () => toggleMatchCase(view));
    prev.addEventListener('click', () => stepFind(view, -1));
    next.addEventListener('click', () => stepFind(view, 1));
    close.addEventListener('click', () => closeFind(view, true));
    bar.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeFind(view, true);
      } else if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyC') {
        // `code`, not `key`: with Option held, macOS reports `ç`.
        event.preventDefault();
        toggleMatchCase(view);
      } else if (event.key === 'Enter' && event.target === input && !event.isComposing) {
        event.preventDefault();
        stepFind(view, event.shiftKey ? -1 : 1);
      }
    });
  }

  /** Stops a pending or running search of the view (a newer search, a new view or a closed bar). @param {NonNullable<typeof currentView>} view */
  function cancelFindWork(view) {
    const found = view.found;
    if (found.timer !== undefined) {
      window.clearTimeout(found.timer);
      found.timer = undefined;
    }
    found.token++;
    found.scanning = false;
  }

  /** @param {NonNullable<typeof currentView>} view */
  function scheduleFind(view) {
    cancelFindWork(view);
    view.found.timer = window.setTimeout(() => {
      view.found.timer = undefined;
      if (currentView === view) { runFind(view, true); }
    }, FIND_DEBOUNCE_MS);
  }

  /** @param {NonNullable<typeof currentView>} view */
  function toggleMatchCase(view) {
    find.matchCase = !find.matchCase;
    view.findUi.caseButton.setAttribute('aria-pressed', String(find.matchCase));
    runFind(view, true);
  }

  /**
   * The match position the selection cursor stands for, if there is a selection: a column
   * selection is the column's name, anything else the cursor cell.
   * @param {NonNullable<typeof currentView>} view
   * @returns {number | undefined}
   */
  function cursorPosition(view) {
    const sel = view.sel;
    if (!sel) { return undefined; }
    if (sel.kind === 'cols') { return sel.cursor.c; }
    return (sel.cursor.r + 1) * view.headers.length + sel.cursor.c;
  }

  /** Where a search starts from: the cursor, else the last match gone to, else before everything (-1). @param {NonNullable<typeof currentView>} view */
  function findFrom(view) {
    const cursor = cursorPosition(view);
    return cursor !== undefined ? cursor : view.found.currentPos;
  }

  /**
   * Looks for `find.text` in the column names and the rows on screen. With `jump` it then goes to
   * the first match at or after where the user is (typing, the case toggle); without, it only
   * counts and highlights (the rows changed under an open bar).
   * @param {NonNullable<typeof currentView>} view
   * @param {boolean} jump
   */
  function runFind(view, jump) {
    const found = view.found;
    const from = jump ? findFrom(view) : -1;
    cancelFindWork(view);
    found.positions = [];
    found.capped = false;
    found.current = -1;
    found.currentPos = -1;
    // Nothing found yet: clears what an earlier search painted (the rows may be new ones), so a
    // search that runs in slices does not leave stale highlights until its last slice.
    paintFind(view);
    const needle = find.text;
    if (!find.open || needle === '') {
      updateFindStatus(view);
      return;
    }
    const lowered = needle.toLowerCase();
    const test = find.matchCase
      ? (/** @type {string} */ text) => text.includes(needle)
      : (/** @type {string} */ text) => text.toLowerCase().includes(lowered);
    const cols = view.headers.length;
    const positions = found.positions;
    for (let c = 0; c < cols; c++) {
      if (test(view.headers[c])) { positions.push(c); }
    }
    const rows = view.shownRows || [];
    const sliceRows = rows.length * cols <= FIND_SYNC_CELLS ? rows.length : Math.max(1, Math.floor(FIND_SLICE_CELLS / cols));
    const token = found.token;
    let r = 0;
    const scanSlice = () => {
      if (currentView !== view || found.token !== token) { return; }
      const end = Math.min(rows.length, r + sliceRows);
      for (; r < end && !found.capped; r++) {
        const row = rows[r];
        for (let c = 0; c < cols; c++) {
          const cell = row[c];
          if (cell === null || cell === undefined || !test(cell)) { continue; }
          if (positions.length >= FIND_MAX_MATCHES) {
            found.capped = true;
            break;
          }
          positions.push((r + 1) * cols + c);
        }
      }
      if (r < rows.length && !found.capped) {
        found.scanning = true;
        updateFindStatus(view);
        window.setTimeout(scanSlice, 0);
        return;
      }
      found.scanning = false;
      if (jump && positions.length > 0) {
        const index = lowerBound(positions, from);
        goToMatch(view, index < positions.length ? index : 0);
        return;
      }
      paintFind(view);
      updateFindStatus(view);
    };
    scanSlice();
  }

  /**
   * The next (`1`) or previous (`-1`) match from where the user is, wrapping round at the ends.
   * @param {NonNullable<typeof currentView>} view
   * @param {1 | -1} direction
   */
  function stepFind(view, direction) {
    const found = view.found;
    // Typed but not searched yet: the search is what the user asked for.
    if (found.timer !== undefined) { runFind(view, true); return; }
    const count = found.positions.length;
    if (found.scanning || count === 0) { return; }
    const from = findFrom(view);
    let index;
    if (direction > 0) {
      index = lowerBound(found.positions, from + 1);
      if (index >= count) { index = 0; }
    } else {
      index = lowerBound(found.positions, from) - 1;
      if (index < 0) { index = count - 1; }
    }
    goToMatch(view, index);
  }

  /**
   * Makes the `index`th match the current one and selects it: a cell becomes the cursor cell and
   * scrolls into view, a column name selects the column (the header is always in view vertically).
   * @param {NonNullable<typeof currentView>} view
   * @param {number} index
   */
  function goToMatch(view, index) {
    const found = view.found;
    const position = found.positions[index];
    found.current = index;
    found.currentPos = position;
    const cols = view.headers.length;
    const row = Math.floor(position / cols) - 1;
    const column = position % cols;
    if (row < 0) {
      applySelection(view, 'cols', { r: 0, c: column }, false, false);
      revealHeader(view, column);
    } else {
      applySelection(view, 'cells', { r: row, c: column }, false, false);
      revealCell(view, { r: row, c: column });
    }
    updateFindStatus(view);
  }

  /** Scrolls sideways until a column's name is in view, clear of the gutter. @param {NonNullable<typeof currentView>} view @param {number} column */
  function revealHeader(view, column) {
    const th = view.ths[column];
    if (!th) { return; }
    const wrapper = view.wrapper;
    const box = th.getBoundingClientRect();
    const frame = wrapper.getBoundingClientRect();
    const gutter = view.gutterTh.getBoundingClientRect().width;
    if (box.left < frame.left + gutter) { wrapper.scrollLeft -= frame.left + gutter - box.left; }
    else if (box.right > frame.right) { wrapper.scrollLeft += box.right - frame.right; }
  }

  /**
   * Shows the bar and focuses its box (the text is selected, so typing replaces it).
   * @param {NonNullable<typeof currentView>} view
   * @param {boolean} focus
   */
  function openFind(view, focus) {
    const wasOpen = find.open;
    if (openPicker) { openPicker.close(false); }
    find.open = true;
    view.findUi.bar.hidden = false;
    if (focus) {
      view.findUi.input.focus();
      view.findUi.input.select();
    }
    if (!wasOpen) { runFind(view, false); }
  }

  /**
   * Hides the bar and the highlights; the selection stays where the last match put it.
   * @param {NonNullable<typeof currentView>} view
   * @param {boolean} restoreFocus
   */
  function closeFind(view, restoreFocus) {
    find.open = false;
    view.findUi.bar.hidden = true;
    runFind(view, false);
    if (restoreFocus) { view.wrapper.focus({ preventScroll: true }); }
  }

  /** The rows on screen changed (or the view was just drawn): search them again, without moving. @param {NonNullable<typeof currentView>} view */
  function refreshFind(view) {
    if (find.open) { runFind(view, false); }
  }

  /**
   * Whether rows that match are not on screen at all, so the find cannot see them: the host sends
   * the first `tablas.maxRows` of a table, of a filter's matches, of a query result.
   * @param {NonNullable<typeof currentView>} view
   */
  function rowsNotLoaded(view) {
    const shown = view.shownRows ? view.shownRows.length : 0;
    const total = view.matchCount !== undefined ? view.matchCount : (view.totalRowCount != null ? view.totalRowCount : view.rowCount);
    return !!view.partial || total > shown;
  }

  /** The count beside the box: "3 of 12", "No results", "Searching…". @param {NonNullable<typeof currentView>} view */
  function updateFindStatus(view) {
    const ui = view.findUi;
    const found = view.found;
    const count = found.positions.length;
    const searched = find.open && find.text !== '';
    let text = '';
    let title = '';
    if (searched) {
      if (found.scanning) {
        text = 'Searching…';
      } else {
        const plus = found.capped ? '+' : '';
        if (count === 0) {
          text = 'No results';
        } else if (found.current >= 0) {
          text = `${(found.current + 1).toLocaleString()} of ${count.toLocaleString()}${plus}`;
        } else {
          text = `${count.toLocaleString()}${plus} ${count === 1 && !plus ? 'match' : 'matches'}`;
        }
        if (rowsNotLoaded(view)) {
          const shown = view.shownRows ? view.shownRows.length : 0;
          text += `${count === 0 ? ' ' : ' · '}in the first ${shown.toLocaleString()} rows`;
          title = 'Only the rows loaded in the table are searched. Increase tablas.maxRows in settings to search more.';
        }
      }
    }
    // Identical text is not rewritten: the element is a live region.
    if (ui.status.textContent !== text) { ui.status.textContent = text; }
    ui.status.title = title;
    ui.input.classList.toggle('is-no-match', searched && !found.scanning && count === 0);
    ui.prev.disabled = count === 0;
    ui.next.disabled = count === 0;
  }

  /**
   * Marks the drawn cells and column names that match (the current one is `is-find-current`).
   * Like `paintSelection`, which calls it, only what is drawn is visited; it does nothing while
   * there is nothing to show and nothing left from before.
   * @param {NonNullable<typeof currentView>} view
   */
  function paintFind(view) {
    const found = view.found;
    const show = find.open && found.positions.length > 0;
    if (!show && !found.painted) { return; }
    const cols = view.headers.length;
    const positions = found.positions;
    const rows = view.tbody.rows;
    for (let i = 0; i < rows.length; i++) {
      const tr = rows[i];
      if (tr.classList.contains('row-spacer')) { continue; }
      const base = (rowIndexOf(tr) + 1) * cols;
      for (let c = 0; c < cols; c++) {
        const td = tr.cells[c + 1];
        if (!td) { break; }
        const hit = show && hasPosition(positions, base + c);
        td.classList.toggle('is-find-match', hit);
        td.classList.toggle('is-find-current', hit && base + c === found.currentPos);
      }
    }
    view.ths.forEach((th, c) => {
      const hit = show && hasPosition(positions, c);
      th.classList.toggle('is-find-match', hit);
      th.classList.toggle('is-find-current', hit && c === found.currentPos);
    });
    found.painted = show;
  }

  // Registered once, like the card's. Cmd/Ctrl+F opens the bar, F3 (and Cmd+G on macOS; Ctrl+G is
  // VS Code's Go to Line) steps through the matches. A key handled here is not passed on: the
  // webview host would forward it to the workbench. The SQL box is left alone.
  document.addEventListener('keydown', (event) => {
    const view = currentView;
    // The grid is not on screen while the diagram is.
    if (!view || erd.open) { return; }
    const key = (event.key || '').toLowerCase();
    const mod = event.metaKey || event.ctrlKey;
    /** @type {'open' | 'next' | 'prev' | undefined} */
    let action;
    if (mod && !event.altKey && !event.shiftKey && key === 'f') {
      action = 'open';
    } else if (!mod && !event.altKey && key === 'f3') {
      action = event.shiftKey ? 'prev' : 'next';
    } else if (event.metaKey && !event.ctrlKey && !event.altKey && key === 'g') {
      action = event.shiftKey ? 'prev' : 'next';
    }
    if (!action) { return; }
    const target = /** @type {Element | null} */ (event.target);
    if (target && target.closest && target.closest('.query-editor')) { return; }
    event.preventDefault();
    event.stopPropagation();
    if (action === 'open' || find.text === '') {
      openFind(view, true);
    } else {
      if (!find.open) { openFind(view, false); }
      stepFind(view, action === 'next' ? 1 : -1);
    }
  });

  // ── Table ─────────────────────────────────────────────────────────────

  /**
   * Renders the stats bar + table into #app. Does NOT clear #app itself --
   * callers clear first, so a multi-table source (e.g. SQLite) can render a
   * table selector as #app's first child and this as a sibling after it.
   * Empty data likewise only appends a message (via appendMessage, not
   * showMessage) rather than clearing -- otherwise selecting a table/view
   * with zero columns would wipe out the selector that was just rendered.
   * @param {{ headers: string[], rows: Array<Array<string | null>>, rowCount: number, columnCount: number, totalRowCount?: number, sourceNote?: string }} data
   * @param {string=} tableName the selected table/sheet of a multi-table source; undefined for CSV/Parquet
   * @param {string=} tableError why reading `tableName` failed; shown instead of the table
   * @param {{ host?: HTMLElement, result?: { truncated: boolean, seq?: number, capped?: boolean }, columnDescriptions?: Record<string, string>, deferStats?: boolean }=} opts
   *   `host` is where to render instead of #app; `result` marks the rows of a query. With a `seq` the host
   *   keeps the result as a table, so it gets the filter row, statistics and type badges like any table
   *   (requests carry `result: seq` instead of a table name); without one (no table could be made) it is
   *   rows only, with a note. `capped`: the query had more rows than the host's table holds, so statistics
   *   and filters cover only the first `data.totalRowCount`. `columnDescriptions` (by column name, matched ignoring case) are shown in the header
   *   tooltip and the detail card; `deferStats` leaves the `get-stats` request to the caller (it must call
   *   `requestStats()` itself): a reload sends the filter first so the filtered rows are not queued behind a
   *   whole-table statistics scan.
   */
  function renderTable(data, tableName, tableError, opts) {
    const app = opts && opts.host ? opts.host : document.getElementById('app');
    if (!app) { return; }
    const result = opts && opts.result;
    // A result the host kept as a table is served like one; the rest is rows only.
    const addressable = !result || result.seq !== undefined;
    releaseCurrentView();

    if (tableError !== undefined) {
      appendMessage('Could not read "' + tableName + '":\n' + tableError, true, app);
      return;
    }
    if (data.columnCount === 0) {
      appendMessage('Empty file — no data to display.', false, app);
      return;
    }

    const heldRows = data.totalRowCount != null ? data.totalRowCount : data.rowCount;
    let coverNote = data.totalRowCount != null && data.totalRowCount > data.rowCount
      ? `Statistics cover all ${data.totalRowCount.toLocaleString()} rows, not just the ${data.rowCount.toLocaleString()} shown.`
      : undefined;
    if (result && result.capped) {
      coverNote = `Statistics and filters cover the first ${heldRows.toLocaleString()} rows of this result` +
        (heldRows > data.rowCount ? `, not just the ${data.rowCount.toLocaleString()} shown.` : '.');
    }

    // Stats header: the text-only stats bar plus a status span. Column
    // statistics themselves aren't in `data`: they're requested once the rows
    // are in the DOM (see requestStats) and drawn into the headers on arrival.
    const statsHeader = el('div', { class: 'stats-header' });
    // A live region: the filter's "N of M rows match" is announced as it changes.
    const statsBar = el('div', { class: 'stats-bar', 'aria-live': 'polite' });
    let statsText = `${data.rowCount} row${data.rowCount !== 1 ? 's' : ''} × ${data.columnCount} column${data.columnCount !== 1 ? 's' : ''}`;
    if (result && result.capped) {
      statsText += ` (the query returned more than ${heldRows.toLocaleString()} rows — statistics and filters cover the first ${heldRows.toLocaleString()}` +
        (heldRows > data.rowCount ? `; showing ${data.rowCount.toLocaleString()}, increase tablas.maxRows in settings to see more` : '') + ')';
    } else if (data.totalRowCount != null && data.totalRowCount > data.rowCount) {
      statsText += ` (showing first ${data.rowCount} of ${data.totalRowCount} — increase tablas.maxRows in settings to see more)`;
    } else if (result && result.truncated) {
      statsText += ` (the query returned more — showing the first ${data.rowCount} rows; increase tablas.maxRows in settings to see more)`;
    }
    statsBar.textContent = statsText;
    const baseStatsText = statsText;
    statsHeader.appendChild(statsBar);

    const statusEl = renderStatsStatus();
    statsHeader.appendChild(statusEl);
    // How the source was read (a CSV's delimiter and encoding, ragged rows): beside the bar, not in it.
    if (data.sourceNote) {
      const note = el('span', { class: 'source-note' });
      note.textContent = data.sourceNote;
      note.title = data.sourceNote;
      statsHeader.appendChild(note);
    }
    // Beside the stats bar, not in it (the bar's text is asserted exactly): what is selected.
    const selectionEl = el('span', { class: 'selection-summary' });
    selectionEl.hidden = true;
    statsHeader.appendChild(selectionEl);
    app.appendChild(statsHeader);

    // The find bar sits between the stats line and the grid, hidden until Cmd/Ctrl+F.
    const findUi = buildFindBar();
    app.appendChild(findUi.bar);

    // Scroll wrapper
    const wrapper = el('div', { class: 'scroll-wrapper', tabindex: '0', 'aria-label': 'Table data' });

    const table = el('table', {
      id: 'csv-table',
      ...(data.rows.length > LARGE_TABLE_ROW_THRESHOLD ? { class: 'table-fixed' } : {}),
    });

    // <thead>
    const thead = el('thead');
    const headerRow = el('tr');
    // Row number gutter header
    const rnHeader = el('th', { class: 'row-num' });
    rnHeader.textContent = '#';
    headerRow.appendChild(rnHeader);

    /** @type {HTMLElement[]} */
    const ths = [];
    /** @type {HTMLButtonElement[]} */
    const sortButtons = [];
    const descriptionByName = new Map(
      Object.entries((opts && opts.columnDescriptions) || {}).map(([column, text]) => [column.toLowerCase(), text])
    );
    const descriptions = data.headers.map((header) => descriptionByName.get(header.toLowerCase()));
    data.headers.forEach((header, i) => {
      const th = el('th');
      // The name and, when the host can sort this table, its sort button (an icon only, so the
      // header's text stays the column name).
      const head = el('div', { class: 'col-head' });
      const name = el('span', { class: 'col-name' });
      name.textContent = header;
      head.appendChild(name);
      if (addressable) {
        const sortButton = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'col-sort', 'data-col': String(i) }));
        head.appendChild(sortButton);
        sortButtons.push(sortButton);
      }
      th.appendChild(head);
      const description = descriptions[i];
      th.title = description ? `${header}\n${description}` : header;
      if (description) { th.classList.add('has-description'); }
      headerRow.appendChild(th);
      ths.push(th);
    });
    thead.appendChild(headerRow);

    // Filter row: one box per column, under the header (and its profile strips).
    // Same cell order as the header row, which Alt+click and the tests rely on.
    // A query result the host did not keep as a table has none: there is nothing to filter against.
    const filterRow = el('tr', { class: 'filter-row' });
    const filterGutter = el('th', { class: 'row-num' });
    const clearButton = /** @type {HTMLButtonElement} */ (el('button', {
      type: 'button',
      class: 'filter-clear',
      'aria-label': 'Clear all filters',
      title: 'Clear all filters',
    }));
    clearButton.textContent = '×';
    clearButton.hidden = true;
    filterGutter.appendChild(clearButton);
    filterRow.appendChild(filterGutter);
    /** @type {HTMLInputElement[]} */
    const filterInputs = [];
    (addressable ? data.headers : []).forEach((header) => {
      const cell = el('th', { class: 'filter-cell' });
      const input = /** @type {HTMLInputElement} */ (el('input', {
        type: 'search',
        class: 'col-filter',
        placeholder: 'Filter…',
        maxlength: String(MAX_FILTER_TEXT_LENGTH),
        autocomplete: 'off',
        spellcheck: 'false',
        'aria-label': `Filter ${header}`,
        title: FILTER_HELP,
      }));
      cell.appendChild(input);
      filterRow.appendChild(cell);
      filterInputs.push(input);
    });
    if (addressable) { thead.appendChild(filterRow); }
    table.appendChild(thead);

    // Installed once; the strips it reacts to only exist after attachStats,
    // and it reads the models from the current view at click time.
    thead.addEventListener('click', (event) => {
      const target = /** @type {Element} */ (event.target);
      const view = currentView;
      const sortButton = target.closest('button.col-sort');
      if (sortButton) {
        if (view && view.thead === thead) { cycleSort(view, Number(sortButton.getAttribute('data-col'))); }
        return;
      }
      const trigger = target.closest('button.col-profile');
      if (!trigger || !view || !view.models) { return; }
      const index = Number(trigger.getAttribute('data-col'));
      const wasOpen = !!openCard && openCard.trigger === trigger;
      closeCard(false);
      if (!wasOpen) {
        openDetailCard(view.models[index], /** @type {HTMLElement} */ (trigger), ths[index]);
      }
    });

    const tbody = el('tbody');
    table.appendChild(tbody);
    wrapper.appendChild(table);
    app.appendChild(wrapper);

    currentView = {
      wrapper,
      thead,
      tbody,
      ths,
      gutterTh: rnHeader,
      selectionEl,
      statusEl,
      statsBar,
      tableName,
      headers: data.headers,
      kinds: data.columnKinds,
      descriptions,
      rowCount: data.rowCount,
      totalRowCount: data.totalRowCount,
      coverNote,
      models: undefined,
      skippedReason: undefined,
      resultSeq: result ? result.seq : undefined,
      isResult: !!result,
      stats: addressable ? 'idle' : 'skipped',
      originalRows: data.rows,
      baseStatsText,
      filterInputs,
      clearButton,
      sortButtons,
      findUi,
      found: newFindResults(),
      partial: !!(result && (result.truncated || result.capped)),
      filterSeq: 0,
      filterTimer: undefined,
      filter: 'none',
    };
    // After the view exists and is in the document: a large table measures a row to size its window.
    const created = /** @type {NonNullable<typeof currentView>} */ (currentView);
    setSort(created, undefined);
    wireFind(created);
    // Numeric columns (by the host's kinds) are aligned before the first row is drawn.
    applyNumericFormat(created, false);
    showRows(created, data.rows);
    wrapper.addEventListener('scroll', () => queueWindowSync(created), { passive: true });
    wrapper.addEventListener('mousedown', (event) => onTableMouseDown(created, event));
    wrapper.addEventListener('keydown', (event) => onTableKeyDown(created, event));
    if (addressable) {
      wireFilterRow(currentView);
      if (!(opts && opts.deferStats)) { requestStats(); }
    } else {
      created.skippedReason = 'Statistics and filters are not available for this result.';
      applyStatsStatus();
    }
  }

  /**
   * @param {import('../../src/tableData').TableParseOutcome} outcome
   */
  function renderOutcome(outcome) {
    clearApp();
    if (!outcome.success) {
      const msgs = outcome.errors.map((e) => e.message).join('\n');
      showMessage('Failed to parse file:\n' + msgs, true);
      return;
    }
    const canQuery = !!(outcome.capabilities && outcome.capabilities.query);
    if (!canQuery) {
      forgetQueryResult();
      query.panelOpen = false;
      renderTable(outcome.data);
      return;
    }
    // A single-table source whose host can run queries: the same toolbar, panel and grid area as a
    // multi-table one, without a picker.
    const app = document.getElementById('app');
    if (!app) { return; }
    query.suggestion = outcome.querySuggestion || '';
    query.note = outcome.queryNote || '';
    if (!query.textEdited) { query.text = query.suggestion; }
    const toolbar = el('div', { class: 'table-toolbar' });
    toolbar.appendChild(renderSqlToggle());
    app.appendChild(toolbar);
    app.appendChild(renderQueryPanel());
    const area = el('div', { class: 'table-area' });
    app.appendChild(area);
    query.area = area;
    query.drawTable = tableDrawer(area, outcome.data, undefined, undefined, undefined);
    query.drawTable(undefined);
  }

  // Tracks the most recently user-requested table name, so a stale
  // select-table response (superseded by a newer request already in
  // flight, if they resolve out of order) can be dropped instead of
  // flashing outdated data. undefined until the user changes the dropdown
  // for the first time -- the initial load's response is always accepted.
  let requestedTable;
  /**
   * The toolbar's "Updated 14:32 · rows ..." / "Refreshing…" line, when the
   * source can refresh. Replaced on every multi-table render.
   * @type {HTMLElement | undefined}
   */
  let reloadStatusEl;
  let statusBeforeRefresh = { text: '', isError: false, title: '' };

  // ── SQL box (sources whose host advertises `capabilities.query`) ──────
  // Module state, not DOM: every payload (reload, table switch) rebuilds the page, and the text,
  // the result on screen and what a refresh re-runs must survive that. The box lives in a collapsible
  // panel above the grid; a result *replaces the grid* (with a chip to go back), it is not a separate view.
  const MAX_QUERY_LENGTH = 100000; // mirrors queryLimits.maxSqlLength in src/duckdbParser.ts
  /**
   * After this long without an answer the status says the run is still going (the host's own budget
   * is 30 s per query, but a query can wait behind a statistics scan or a filter first). Nothing is
   * given up: the answer is still applied when it comes, and Cancel stops waiting at any time.
   */
  const QUERY_STALL_NOTICE_MS = 40000;
  const query = {
    /** The panel (editor + Run) is open. */
    panelOpen: false,
    text: '',
    /**
     * Whether the user has changed the box. Until then it holds the host's suggestion for the table
     * being viewed (re-read on every payload); after that the text is theirs and is kept.
     */
    textEdited: false,
    /** The SQL that produced `result` (set when a run succeeds); what a refresh re-runs, not unsent edits. */
    runSql: /** @type {string | undefined} */ (undefined),
    /** The SQL of the run in flight. */
    pendingSql: /** @type {string | undefined} */ (undefined),
    /** Webview-wide `run-query` counter; only a reply carrying the newest number is applied. */
    seqCounter: 0,
    /** The seq of the run in flight, so closing the result can also close what that run will make. */
    runSeq: /** @type {number | undefined} */ (undefined),
    running: false,
    /**
     * What the grid shows instead of the table, or undefined when it shows the table. `seq` is the
     * host's address of the result as a table (stats/filters); without one it is rows only.
     * @type {{ data: import('../../src/tableData').ParsedTable, truncated: boolean, elapsedMs: number, seq?: number, capped?: boolean } | undefined}
     */
    result: undefined,
    /** Under the box: an error, or a note about a statement that returned no columns. @type {{ text: string, isError: boolean } | undefined} */
    message: undefined,
    /** A refresh landed while a query was still running: re-run once it has answered. */
    rerun: false,
    /** The run in flight was started by a refresh: its answer keeps the result's filters and scroll. */
    refreshRun: false,
    /** The table's filters and scroll, kept while a result replaces it; `✕` puts them back. @type {ReturnType<typeof captureReloadState>} */
    savedTableState: undefined,
    /** The host's starting query for the table shown (`MultiTableData.querySuggestion`). */
    suggestion: '',
    /** A line under the box from the host (`queryNote`), or ''. */
    note: '',
    /** @type {HTMLTextAreaElement | undefined} */ input: undefined,
    /** @type {HTMLElement | undefined} */ panel: undefined,
    /** @type {HTMLElement | undefined} */ statusEl: undefined,
    /** @type {HTMLElement | undefined} */ messageEl: undefined,
    /** @type {HTMLElement | undefined} */ toggleButton: undefined,
    /** Shown only while a run is in flight. @type {HTMLButtonElement | undefined} */ cancelButton: undefined,
    /** Fires when a run has had no answer for `QUERY_STALL_NOTICE_MS`. @type {number | undefined} */
    stallTimer: undefined,
    /** The run in flight has had no answer for that long: the status says so. */
    stalled: false,
    /** Where the table or the result is drawn. @type {HTMLElement | undefined} */
    area: undefined,
    /** Draws the current payload's table into `area`; filters/scroll to restore are passed in. @type {((restoring: ReturnType<typeof captureReloadState>) => void) | undefined} */
    drawTable: undefined,
  };

  // ── Table picker ──────────────────────────────────────────────────────

  /**
   * Small outline icon: a grid for a table, a dashed grid for a view. SVG built
   * with setAttribute only (the CSP forbids inline style).
   * @param {'table' | 'view'} type
   */
  function tableKindIcon(type) {
    const svg = pickerSvg('picker-icon', '1.2');
    const box = { x: '2', y: '3', width: '12', height: '10', rx: '1' };
    svg.appendChild(svgEl('rect', type === 'view' ? { ...box, 'stroke-dasharray': '2 1.5' } : box));
    svg.appendChild(svgEl('path', { d: 'M2 7h12M6.5 7v6' }));
    return svg;
  }

  /** @param {string} d */
  function pickerGlyph(d) {
    const svg = pickerSvg('picker-glyph', '1.4');
    svg.appendChild(svgEl('path', { d }));
    return svg;
  }

  /** The empty 14px outline-icon canvas shared by the picker's icons. @param {string} cls @param {string} strokeWidth */
  function pickerSvg(cls, strokeWidth) {
    return svgEl('svg', {
      class: cls, width: '14', height: '14', viewBox: '0 0 16 16',
      fill: 'none', stroke: 'currentColor', 'stroke-width': strokeWidth, 'aria-hidden': 'true',
    });
  }

  /**
   * Appends `name` to `parent`, wrapping the case-insensitive match of `query`
   * in <mark>. Text nodes only. Skipped when lower-casing changes the string's
   * length (e.g. "İ"), where the match offsets would no longer line up.
   * @param {HTMLElement} parent @param {string} name @param {string} query already lower-cased
   */
  function appendHighlighted(parent, name, query) {
    const index = query === '' || name.toLocaleLowerCase().length !== name.length
      ? -1
      : name.toLocaleLowerCase().indexOf(query);
    if (index < 0) {
      parent.appendChild(document.createTextNode(name));
      return;
    }
    const mark = el('mark');
    mark.textContent = name.slice(index, index + query.length);
    parent.appendChild(document.createTextNode(name.slice(0, index)));
    parent.appendChild(mark);
    parent.appendChild(document.createTextNode(name.slice(index + query.length)));
  }

  /**
   * "1,204" -> "1.2K": the row-count hint beside a table in the picker.
   * @param {number} n
   */
  const compactFormat = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
  function compactCount(n) {
    return compactFormat.format(n);
  }

  /**
   * Builds the table/view picker for a multi-table source (SQLite, DuckDB,
   * XLSX): a trigger button showing the current table that opens a searchable
   * listbox (a combobox: the search input owns focus, `aria-activedescendant`
   * names the highlighted option). Picking a different table posts
   * `select-table` to the extension host, which re-queries the already-open
   * source and answers with a fresh payload of the same message type -- see
   * renderMultiTableOutcome below. A source with tables in several schemas
   * (DuckDB, e.g. dbt's `staging`/`marts`) is grouped by schema, the group
   * header carrying the schema so the rows show the short table name; otherwise
   * Tables/Views group headers only appear when the source has both (XLSX sheets
   * are all "tables"). A table with a row-count estimate shows it as "~1.2K".
   * The ER diagram reuses it to choose the table to focus on: `onPick` then replaces the
   * `select-table` post (nothing is requested or marked busy), and `placeholder` is what the trigger
   * says while `selectedTable` is undefined.
   * @param {import('../../src/tableData').TableRef[]} tables
   * @param {string | undefined} selectedTable
   * @param {{ onPick?: (name: string) => void, placeholder?: string }=} options
   */
  function renderTableSelector(tables, selectedTable, options) {
    const uid = 'table-picker-' + (++pickerIdCounter);
    const hasBothKinds = tables.some((t) => t.type === 'view') && tables.some((t) => t.type !== 'view');
    // A ref without a schema is in DuckDB's `main` (and other sources have none at all).
    const schemaOf = (/** @type {import('../../src/tableData').TableRef} */ t) => t.schema !== undefined ? t.schema : 'main';
    const bySchema = new Set(tables.map(schemaOf)).size > 1;
    let current = selectedTable;
    // Lower-cased once: the filter runs on every keystroke over every name. With
    // schema groups a `main` table is searched as `main.<name>` too, so typing
    // the header's name ("main", "main.raw") finds what is listed under it.
    const lowerNames = new Map(tables.map((t) => [
      t.name,
      (t.schema !== undefined || bySchema ? `${schemaOf(t)}.${t.table ?? t.name}` : t.table ?? t.name).toLocaleLowerCase(),
    ]));

    // How a table reads outside the list: by its plain names, unless that would name two tables,
    // in which case by its id (which quotes a name holding a dot).
    const plainName = (/** @type {import('../../src/tableData').TableRef} */ t) =>
      t.table === undefined ? t.name : t.schema === undefined ? t.table : `${t.schema}.${t.table}`;
    const labelFor = (/** @type {string} */ id) => {
      const ref = tables.find((t) => t.name === id);
      if (!ref) { return id; }
      const plain = plainName(ref);
      return tables.some((t) => t !== ref && plainName(t) === plain) ? id : plain;
    };

    const wrapper = el('div', { class: 'table-selector' });
    const trigger = el('button', {
      type: 'button', class: 'table-picker-trigger',
      'aria-haspopup': 'listbox', 'aria-expanded': 'false',
    });
    wrapper.appendChild(trigger);

    function renderTrigger() {
      if (current === undefined) {
        const label = (options && options.placeholder) || 'Choose a table';
        trigger.textContent = '';
        trigger.setAttribute('aria-label', label);
        trigger.title = label;
        const name = el('span', { class: 'picker-name picker-placeholder' });
        name.textContent = label;
        trigger.appendChild(name);
        trigger.appendChild(pickerGlyph('M4 6l4 4 4-4'));
        return;
      }
      const ref = tables.find((t) => t.name === current);
      const type = ref && ref.type === 'view' ? 'view' : 'table';
      trigger.textContent = '';
      const label = labelFor(current);
      trigger.setAttribute('aria-label', 'Table: ' + label + (type === 'view' ? ' (view)' : ''));
      trigger.title = label;
      trigger.appendChild(tableKindIcon(type));
      const name = el('span', { class: 'picker-name' });
      name.textContent = label;
      trigger.appendChild(name);
      if (type === 'view') {
        const tag = el('span', { class: 'picker-tag' });
        tag.textContent = 'view';
        trigger.appendChild(tag);
      }
      trigger.appendChild(pickerGlyph('M4 6l4 4 4-4'));
    }
    renderTrigger();

    /** @type {HTMLElement | undefined} */
    let popup;

    /** @param {boolean} restoreFocus */
    function close(restoreFocus) {
      if (!popup) { return; }
      popup.remove();
      popup = undefined;
      openPicker = undefined;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) { trigger.focus(); }
    }

    /** @param {string} name */
    function pick(name) {
      if (name === current) {
        close(true);
        return;
      }
      current = name;
      renderTrigger();
      if (options && options.onPick) {
        close(true);
        options.onPick(name);
        return;
      }
      requestedTable = name;
      // Cleared by the re-render that the host's reply triggers.
      wrapper.setAttribute('aria-busy', 'true');
      // Close (and refocus the trigger) before posting: a reply that lands
      // synchronously re-renders and must find focus already on the trigger.
      close(true);
      vscode.postMessage({ type: 'select-table', table: name });
    }

    function open() {
      if (popup) { return; }
      if (openPicker) { openPicker.close(false); }
      closeCard(false);
      closeSuggest();

      const popupEl = el('div', { class: 'table-picker-popup' });
      popup = popupEl;
      const search = /** @type {HTMLInputElement} */ (el('input', {
        type: 'text', class: 'table-picker-search', role: 'combobox',
        'aria-label': 'Filter tables', 'aria-controls': uid + '-list',
        'aria-expanded': 'true', 'aria-autocomplete': 'list',
        placeholder: `Filter ${tables.length} ${tables.length === 1 ? 'table' : 'tables'}…`,
        spellcheck: 'false', autocomplete: 'off',
      }));
      const list = el('ul', { class: 'table-picker-list', role: 'listbox', id: uid + '-list', 'aria-label': 'Tables' });
      popupEl.appendChild(search);
      popupEl.appendChild(list);

      /** @type {HTMLElement[]} */
      let options = [];
      /** @type {string[]} table name of each entry in `options` */
      let optionNames = [];
      let active = -1;

      /** @param {number} index @param {boolean} scroll */
      function setActive(index, scroll) {
        if (options.length === 0) { return; }
        const next = Math.max(0, Math.min(options.length - 1, index));
        if (active >= 0 && options[active]) { options[active].classList.remove('active'); }
        active = next;
        const option = options[next];
        option.classList.add('active');
        search.setAttribute('aria-activedescendant', option.id);
        if (scroll && typeof option.scrollIntoView === 'function') {
          option.scrollIntoView({ block: 'nearest' });
        }
      }

      /** @param {string} rawQuery */
      function renderList(rawQuery) {
        const query = rawQuery.trim().toLocaleLowerCase();
        list.textContent = '';
        options = [];
        optionNames = [];
        active = -1;
        search.removeAttribute('aria-activedescendant');
        const matches = tables.filter((t) => lowerNames.get(t.name).includes(query));
        if (matches.length === 0) {
          const empty = el('li', { class: 'table-picker-empty', role: 'presentation' });
          empty.textContent = 'No matching tables';
          list.appendChild(empty);
          return;
        }
        /** @type {Array<{ label: string | undefined, items: import('../../src/tableData').TableRef[] }>} */
        let groups;
        if (bySchema) {
          // The host lists `main` first, then schemas alphabetically; keep that order.
          const bySchemaName = new Map();
          for (const t of matches) {
            const key = schemaOf(t);
            if (!bySchemaName.has(key)) { bySchemaName.set(key, []); }
            bySchemaName.get(key).push(t);
          }
          groups = Array.from(bySchemaName, ([label, items]) => ({ label, items }));
        } else {
          groups = hasBothKinds
            ? [
              { label: 'Tables', items: matches.filter((t) => t.type !== 'view') },
              { label: 'Views', items: matches.filter((t) => t.type === 'view') },
            ]
            : [{ label: undefined, items: matches }];
        }
        for (const group of groups) {
          if (group.items.length === 0) { continue; }
          // Options go straight into the listbox, or into a labelled role=group
          // so a screen reader hears "Views (2)" (the visible header is hidden
          // from it to avoid reading the same text twice).
          let container = list;
          if (group.label !== undefined) {
            const groupText = `${group.label} (${group.items.length})`;
            const groupEl = el('li', { role: 'group', 'aria-label': groupText });
            const header = el('div', { class: 'table-picker-group', 'aria-hidden': 'true' });
            header.textContent = groupText;
            container = el('ul', { role: 'presentation', class: 'table-picker-group-items' });
            groupEl.appendChild(header);
            groupEl.appendChild(container);
            list.appendChild(groupEl);
          }
          for (const table of group.items) {
            const selected = table.name === current;
            const option = el('li', {
              class: 'table-picker-option', role: 'option',
              id: `${uid}-opt-${options.length}`, 'aria-selected': selected ? 'true' : 'false',
            });
            option.title = table.approxRows !== undefined
              ? `${table.name} · about ${table.approxRows.toLocaleString()} row${table.approxRows === 1 ? '' : 's'}`
              : table.name;
            option.appendChild(tableKindIcon(table.type === 'view' ? 'view' : 'table'));
            const name = el('span', { class: 'picker-name' });
            // Under a schema header the short name is enough; the full one is the tooltip.
            const short = table.table !== undefined && (bySchema || table.schema === undefined);
            appendHighlighted(name, short ? /** @type {string} */ (table.table) : table.name, query);
            option.appendChild(name);
            if (table.type === 'view') {
              const tag = el('span', { class: 'picker-tag' });
              tag.textContent = 'view';
              option.appendChild(tag);
            }
            if (table.approxRows !== undefined) {
              const meta = el('span', { class: 'picker-meta' });
              meta.textContent = '~' + compactCount(table.approxRows);
              option.appendChild(meta);
            }
            if (selected) { option.appendChild(pickerGlyph('M3.5 8.5l3 3 6-7')); }
            const tableName = table.name;
            const optionIndex = options.length;
            option.addEventListener('mousemove', () => {
              if (optionIndex !== active) { setActive(optionIndex, false); }
            });
            option.addEventListener('click', () => pick(tableName));
            options.push(option);
            optionNames.push(tableName);
            container.appendChild(option);
          }
        }
        const currentIndex = options.findIndex((o) => o.getAttribute('aria-selected') === 'true');
        setActive(currentIndex >= 0 ? currentIndex : 0, true);
      }

      search.addEventListener('input', () => renderList(search.value));
      search.addEventListener('keydown', (event) => {
        // Enter/arrows while an IME composition is open belong to the IME.
        if (event.isComposing) { return; }
        switch (event.key) {
          case 'ArrowDown': event.preventDefault(); setActive(active + 1, true); break;
          case 'ArrowUp': event.preventDefault(); setActive(active - 1, true); break;
          case 'PageDown': event.preventDefault(); setActive(active + 10, true); break;
          case 'PageUp': event.preventDefault(); setActive(active - 10, true); break;
          case 'Enter':
            event.preventDefault();
            if (active >= 0) { pick(optionNames[active]); }
            break;
          case 'Escape':
            // Must not also reach the card's document-level Escape handling.
            event.preventDefault();
            event.stopPropagation();
            close(true);
            break;
          case 'Tab':
            // Focus goes back to the trigger first, so Tab continues from there.
            close(true);
            break;
          default: break;
        }
      });

      wrapper.appendChild(popupEl);
      trigger.setAttribute('aria-expanded', 'true');
      openPicker = { root: wrapper, close };
      renderList('');
      search.focus();
    }

    trigger.addEventListener('click', () => {
      if (popup) { close(true); } else { open(); }
    });
    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' && !popup) {
        event.preventDefault();
        open();
      }
    });
    return wrapper;
  }

  // Registered once, a no-op while no picker is open (like the card's below).
  document.addEventListener('pointerdown', (event) => {
    if (openPicker && !openPicker.root.contains(/** @type {Node} */ (event.target))) {
      openPicker.close(false);
    }
  }, true);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && openPicker) { openPicker.close(false); }
  });

  /**
   * A function that draws the table into `area`, optionally putting back the filters and scroll the
   * table had (after a reload, or back from a result). Statistics are requested only after the filter,
   * so the filtered rows are not queued behind a whole-table scan.
   * @param {HTMLElement} area
   * @param {import('../../src/tableData').ParsedTable} data
   * @param {string | undefined} tableName
   * @param {string | undefined} tableError
   * @param {Record<string, string> | undefined} columnDescriptions
   */
  function tableDrawer(area, data, tableName, tableError, columnDescriptions) {
    return (/** @type {ReturnType<typeof captureReloadState>} */ restoring) => {
      renderTable(data, tableName, tableError, { host: area, columnDescriptions, deferStats: !!restoring });
      if (restoring) {
        restoreReloadState(restoring);
        requestStats();
      }
    };
  }

  /**
   * The toolbar's ↻ button and its status line ("Updated 14:32 · rows …", "Refreshing…"), for a
   * source whose host can re-read it. Sets `reloadStatusEl`.
   * @param {HTMLElement} toolbar
   * @param {import('../../src/tableData').MultiTableData | undefined} data the payload, whose `reload` is summarized
   * @returns {HTMLElement} the button
   */
  function appendRefreshControls(toolbar, data) {
    const refresh = el('button', {
      type: 'button',
      class: 'toolbar-button refresh-button',
      'aria-label': 'Refresh from disk',
      title: 'Re-read the file from disk (also happens automatically when it changes)',
    });
    refresh.textContent = '↻';
    refresh.addEventListener('click', () => { vscode.postMessage({ type: 'refresh' }); });
    toolbar.appendChild(refresh);
    reloadStatusEl = el('span', { class: 'reload-status', role: 'status' });
    if (data && data.reload) {
      setReloadStatus(reloadSummary(data), false);
    }
    toolbar.appendChild(reloadStatusEl);
    return refresh;
  }

  /**
   * A multi-table payload with nothing to show: the source failed to load, or has no tables.
   * A source whose host can re-read it keeps its ↻ (and the refresh status line), so a file a
   * build is still writing can be loaded without reopening the tab.
   * @param {import('../../src/tableData').MultiTableParseOutcome} outcome
   * @param {boolean} refreshHadFocus
   */
  function renderNoTables(outcome, refreshHadFocus) {
    // No table, no box: nothing of a query or of the old table's filters is relevant any more.
    forgetQueryResult();
    releaseCurrentView();
    query.panel = undefined;
    query.input = undefined;
    query.cancelButton = undefined;
    const capabilities = outcome.success ? outcome.data.capabilities : outcome.capabilities;
    const app = document.getElementById('app');
    if (app && capabilities && capabilities.refresh) {
      const toolbar = el('div', { class: 'table-toolbar' });
      const refresh = appendRefreshControls(toolbar, outcome.success ? outcome.data : undefined);
      app.appendChild(toolbar);
      if (refreshHadFocus) { refresh.focus(); }
    }
    if (!outcome.success) {
      // No pick to protect any more: whatever the host shows next (a refresh) is what the user sees.
      requestedTable = undefined;
      appendMessage('Failed to parse file:\n' + outcome.errors.map((e) => e.message).join('\n'), true);
    } else {
      // Generic wording -- this function is shared by every multi-table
      // source (SQLite tables/views, XLSX sheets), not just databases.
      appendMessage('No tables found in this file.', false);
    }
  }

  /**
   * @param {import('../../src/tableData').MultiTableParseOutcome} outcome
   */
  function renderMultiTableOutcome(outcome) {
    const isReload = outcome.success && outcome.data.reload !== undefined;
    // A reload swaps the database under the box: what it completes from may have changed.
    if (isReload) { resetCompletionCatalog(); }
    if (outcome.success && outcome.data.hostSelected) {
      // The host chose this table (dbt "Preview Model"): it is the user's pick from
      // now on, wherever they were (a pick still in flight is stale, and a query
      // result gives way to the table).
      requestedTable = outcome.data.selectedTable;
      forgetQueryResult();
    } else if (outcome.success) {
      const selected = outcome.data.selectedTable;
      if (requestedTable !== undefined && selected !== requestedTable) {
        // A response to an older select-table request, superseded by a newer
        // one already in flight -- drop it rather than momentarily showing a
        // table the user already moved away from. The same goes for a reload
        // that was still reading the table the user has since left. The one
        // exception is a table that is gone from the file (dropped by a
        // rebuild): the host fell back to another table, and that is what the
        // user is looking at from now on.
        if (outcome.data.tables.some((t) => t.name === requestedTable)) { return; }
        requestedTable = selected;
      }
      // A table was picked (or the file just opened): any result was the old table's business.
      if (!isReload) { forgetQueryResult(); }
    }
    // A reload re-renders everything; remember what the user was doing: the filters and scroll of
    // whatever the grid shows (the table, or the result), and the box's focus, caret and scroll.
    const carried = isReload ? captureReloadState() : undefined;
    const carriedBox = captureQueryUiState();
    // A table pick (or the file opening) means "show me that table": the diagram gives way to the
    // grid. A reload keeps it, and asks the host again below.
    if (!isReload) { erd.open = false; }
    if (outcome.success) {
      erd.shownTable = outcome.data.selectedTable === '' ? undefined : outcome.data.selectedTable;
      const shown = outcome.data.tables.find((t) => t.name === outcome.data.selectedTable);
      erd.shownSchema = shown ? (shown.schema !== undefined ? shown.schema : 'main') : undefined;
    }
    // A result on screen through a reload is kept as it is (its filters, strips and selection), only
    // moved into the rebuilt page; the re-run's answer then replaces it. (Scroll does not survive a move.)
    const canKeepResult = outcome.success && !!(outcome.data.capabilities && outcome.data.capabilities.query);
    const keptArea = isReload && canKeepResult && query.result && query.area && query.area.isConnected ? query.area : undefined;
    if (keptArea) { keptArea.remove(); }
    // A keyboard user who just picked a table has focus on the picker's
    // trigger; the re-render below replaces it, so hand focus to the new one.
    const active = document.activeElement;
    const pickerHadFocus = !!active && active.closest('.table-selector') !== null;
    const refreshHadFocus = !!active && active.classList.contains('refresh-button');
    const sqlButtonHadFocus = !!active && active.classList.contains('sql-toggle');
    const erdButtonHadFocus = !!active && active.classList.contains('erd-toggle');
    const cancelHadFocus = !!active && active.classList.contains('query-cancel');
    const findInput = active && active.classList.contains('find-input') ? /** @type {HTMLInputElement} */ (active) : undefined;
    const findSelection = findInput ? [findInput.selectionStart, findInput.selectionEnd] : undefined;
    clearApp();
    reloadStatusEl = undefined;
    if (!outcome.success || outcome.data.tables.length === 0) {
      erd.open = false;
      forgetErdData();
      erd.area = undefined;
      erd.tableArea = undefined;
      erd.toggleButton = undefined;
      renderNoTables(outcome, refreshHadFocus);
      return;
    }
    const app = document.getElementById('app');
    if (!app) { return; }
    const canQuery = !!(outcome.data.capabilities && outcome.data.capabilities.query);
    if (!canQuery) {
      forgetQueryResult();
      query.panelOpen = false;
    }
    query.suggestion = outcome.data.querySuggestion || '';
    query.note = outcome.data.queryNote || '';
    // The untouched box offers the suggestion of whichever table is shown.
    if (!query.textEdited) { query.text = query.suggestion; }
    const canErd = !!(outcome.data.capabilities && outcome.data.capabilities.erd);
    if (!canErd) {
      erd.open = false;
      forgetErdData();
    }
    const selector = renderTableSelector(outcome.data.tables, outcome.data.selectedTable);
    const toolbar = el('div', { class: 'table-toolbar' });
    toolbar.appendChild(selector);
    /** @type {HTMLElement | undefined} */
    let sqlButton;
    if (canQuery) {
      sqlButton = renderSqlToggle();
      toolbar.appendChild(sqlButton);
    }
    /** @type {HTMLElement | undefined} */
    let erdButton;
    if (canErd) {
      erdButton = renderErdToggle();
      toolbar.appendChild(erdButton);
    } else {
      erd.toggleButton = undefined;
    }
    /** @type {HTMLElement | undefined} */
    let refreshButton;
    if (outcome.data.capabilities && outcome.data.capabilities.refresh) {
      refreshButton = appendRefreshControls(toolbar, outcome.data);
    }
    app.appendChild(toolbar);
    // The reload a click on the refresh button causes replaces that button; focus
    // can only move once the new one is in the document.
    if (refreshHadFocus && refreshButton) { refreshButton.focus(); }
    if (pickerHadFocus) {
      const newTrigger = selector.querySelector('button');
      if (newTrigger) { newTrigger.focus(); }
    }
    if (sqlButtonHadFocus && sqlButton) { sqlButton.focus(); }
    if (erdButtonHadFocus && erdButton) { erdButton.focus(); }

    if (canQuery) { app.appendChild(renderQueryPanel()); } else { query.panel = undefined; query.input = undefined; query.cancelButton = undefined; }
    const area = keptArea || el('div', { class: 'table-area' });
    app.appendChild(area);
    query.area = area;
    erd.tableArea = area;
    area.hidden = erd.open;
    if (erd.open && query.panel) { query.panel.hidden = true; }
    if (canErd) {
      renderErdArea(app);
      // A refresh changed the database under the picture: draw it again from the new one, keeping the zoom.
      if (isReload && erd.open) {
        requestErd();
      } else if (isReload) {
        // Closed: what was drawn last is of the old database, so the next opening asks again.
        forgetErdData();
      }
    } else {
      erd.area = undefined;
    }
    const data = outcome.data;
    query.drawTable = tableDrawer(area, data.data, data.selectedTable, data.tableError, data.columnDescriptions);
    if (query.result) {
      // A refresh keeps the result on screen and re-runs what produced it, so it follows the data.
      if (keptArea) {
        if (carried && currentView) {
          currentView.wrapper.scrollTop = carried.top;
          currentView.wrapper.scrollLeft = carried.left;
          syncWindow(currentView);
        }
      } else {
        drawResult(carried);
      }
      if (isReload && query.runSql !== undefined) {
        if (query.running) {
          // Not a second run on top of a running one: it follows the running one's answer.
          query.rerun = true;
        } else {
          runQuery(query.runSql, { refresh: true });
        }
      }
    } else {
      query.drawTable(carried);
    }
    // After the panel exists: the box's focus, caret and scroll come back.
    if (carriedBox) { restoreQueryUiState(carriedBox); }
    paintRunState();
    if (cancelHadFocus && query.running && query.cancelButton) { query.cancelButton.focus(); }
    // A refresh rebuilt the find bar (or moved a result's): the box keeps the focus and caret.
    if (findInput && currentView) {
      const box = currentView.findUi.input;
      box.focus();
      if (findSelection && findSelection[0] !== null && findSelection[1] !== null) {
        box.setSelectionRange(findSelection[0], findSelection[1]);
      }
    }
  }

  // ── ER diagram (sources whose host advertises `capabilities.erd`) ─────
  //
  // The host sends a finished layout (src/erd.ts: boxes and edges in character cells / text lines);
  // this only draws it as SVG and lets the user pan, zoom, follow a table's relationships and open a
  // table in the grid. Module state, like `query`: every payload rebuilds the page, and what the user
  // chose (the schema, the focus table, the zoom) must survive that. The diagram is a sibling of the
  // grid's `.table-area` (one is `hidden` while the other shows), so the grid's filters, scroll and
  // any SQL result are untouched by looking at it.
  const ERD_MIN_ZOOM = 0.1;
  const ERD_MAX_ZOOM = 3;
  /** Used when the font cannot be measured (hidden panel, jsdom). */
  const ERD_FALLBACK_CELL = { w: 7.8, h: 20 };
  const ERD_COPIED_NOTE_MS = 2000;
  const ERD_PAN_STEP = 48;
  const ERD_HOPS = /** @type {Array<{ value: 1 | 2 | 'all', label: string }>} */ ([
    { value: 1, label: '1' },
    { value: 2, label: '2' },
    { value: 'all', label: 'All' },
  ]);

  const erd = {
    open: false,
    /** The user's choices; the host echoes what it used (a schema or table that is gone falls back). @type {string | undefined} */
    schema: undefined,
    /** @type {string | undefined} */
    focus: undefined,
    /** @type {1 | 2 | 'all'} */
    hops: 1,
    /** Webview-wide `get-erd` counter; only the newest reply is applied. */
    seqCounter: 0,
    /** @type {number | undefined} */
    pending: undefined,
    /** The last reply applied. @type {import('../../src/erdMessage').ErdPayload | undefined} */
    data: undefined,
    /** The next drawing is a new subject (not a refresh of the same one): fit it to the window. */
    fit: true,
    /** Pan and zoom, in px. */
    view: { x: 16, y: 16, k: 1 },
    /** The table the grid shows, and its schema: where "open" goes, and the first schema drawn. @type {string | undefined} */
    shownTable: undefined,
    /** @type {string | undefined} */
    shownSchema: undefined,
    /** A table too large to draw whole was answered with the shown table as focus once. */
    autoFocusTried: false,
    /** Text the next `copy` event puts on the clipboard (the Mermaid button). @type {string | undefined} */
    pendingCopy: undefined,
    /** @type {string} */
    note: '',
    /** @type {number | undefined} */
    noteTimer: undefined,
    /** @type {HTMLElement | undefined} */ area: undefined,
    /** @type {HTMLElement | undefined} */ tableArea: undefined,
    /** @type {HTMLElement | undefined} */ toggleButton: undefined,
    /** @type {HTMLElement | undefined} */ statusEl: undefined,
    /** @type {HTMLElement | undefined} */ canvas: undefined,
    /** @type {SVGElement | undefined} */ svg: undefined,
    /** @type {SVGElement | undefined} */ viewport: undefined,
    /** Drawn boxes and edges by table name, for highlighting. @type {Map<string, SVGElement>} */
    nodeEls: new Map(),
    /** @type {Array<{ el: SVGElement, from: string, to: string }>} */
    edgeEls: [],
    cell: ERD_FALLBACK_CELL,
  };

  /** The toolbar button that shows and hides the diagram. */
  function renderErdToggle() {
    const button = el('button', {
      type: 'button',
      class: 'toolbar-button erd-toggle',
      'aria-pressed': String(erd.open),
      'aria-controls': 'erd-area',
      title: 'Show the entity-relationship diagram',
    });
    button.textContent = 'Diagram';
    button.addEventListener('click', () => setErdOpen(!erd.open));
    erd.toggleButton = button;
    return button;
  }

  /**
   * Shows the diagram instead of the grid (and the SQL box), or the grid again. Neither is rebuilt.
   * @param {boolean} open
   */
  function setErdOpen(open) {
    erd.open = open;
    if (erd.toggleButton) { erd.toggleButton.setAttribute('aria-pressed', String(open)); }
    if (erd.area) { erd.area.hidden = !open; }
    if (erd.tableArea) { erd.tableArea.hidden = open; }
    if (open) {
      // One transient popup at a time, and the diagram takes the grid's place, SQL box included.
      if (openPicker) { openPicker.close(false); }
      closeCard(false);
      closeSuggest();
      if (query.panelOpen) { setPanelOpen(false); }
      if (erd.schema === undefined) { erd.schema = erd.shownSchema; }
      if (erd.data && !erd.data.error) {
        drawErd();
      } else {
        // Nothing yet, or the last answer was an error: ask again.
        drawErdLoading();
        if (erd.pending === undefined) { requestErd(); }
      }
    } else {
      cancelErdNoteTimer();
      const active = document.activeElement;
      if (erd.area && active && erd.area.contains(active) && erd.toggleButton) { erd.toggleButton.focus(); }
    }
  }

  /** Drops the answer on hand and any request in flight: the next opening asks again. */
  function forgetErdData() {
    erd.data = undefined;
    erd.pending = undefined;
  }

  /** Asks the host for the diagram of the chosen schema / focus / hops. */
  function requestErd() {
    const seq = ++erd.seqCounter;
    erd.pending = seq;
    /** @type {Record<string, unknown>} */
    const message = { type: 'get-erd', seq, hops: erd.hops };
    if (erd.schema !== undefined) { message.schema = erd.schema; }
    if (erd.focus !== undefined) { message.focus = erd.focus; }
    paintErdStatus();
    vscode.postMessage(message);
  }

  /** A choice that changes what is drawn: ask again and fit the new picture to the window. */
  function changeErdChoice() {
    erd.fit = true;
    erd.autoFocusTried = erd.autoFocusTried && erd.focus === undefined;
    requestErd();
  }

  /** @param {import('../../src/erdMessage').ErdPayload} payload */
  function handleErdData(payload) {
    if (payload.seq !== erd.pending) { return; }
    erd.pending = undefined;
    if (payload.tooLarge && erd.focus === undefined && !erd.autoFocusTried && erd.shownTable !== undefined) {
      // Too many tables for one picture: start from the table the user was looking at.
      erd.autoFocusTried = true;
      erd.schema = erd.shownSchema;
      erd.focus = erd.shownTable;
      erd.fit = true;
      erd.data = payload;
      requestErd();
      return;
    }
    erd.data = payload;
    if (!payload.error) {
      // An error echoes defaults, which must not replace the user's choices.
      erd.schema = payload.schema;
      erd.focus = payload.focus;
      erd.hops = payload.hops;
    }
    if (erd.open) { drawErd(); }
  }

  function cancelErdNoteTimer() {
    if (erd.noteTimer !== undefined) {
      window.clearTimeout(erd.noteTimer);
      erd.noteTimer = undefined;
    }
  }

  /** @param {string} text */
  function setErdNote(text) {
    cancelErdNoteTimer();
    erd.note = text;
    paintErdStatus();
    erd.noteTimer = window.setTimeout(() => {
      erd.noteTimer = undefined;
      erd.note = '';
      paintErdStatus();
    }, ERD_COPIED_NOTE_MS);
  }

  function paintErdStatus() {
    const status = erd.statusEl;
    if (!status) { return; }
    const data = erd.data;
    let text = '';
    if (erd.pending !== undefined) {
      text = 'Loading diagram…';
    } else if (erd.note) {
      text = erd.note;
    } else if (data && data.layout) {
      const tables = data.layout.nodes.length;
      const links = data.layout.edges.length;
      text = tables + (tables === 1 ? ' table' : ' tables') + ' · ' + links + (links === 1 ? ' relationship' : ' relationships');
    }
    if (status.textContent !== text) { status.textContent = text; }
  }

  /**
   * One character cell and one text line of the diagram's font, in px: the host's layout is in those
   * units, so boxes fit their text without the host knowing the font.
   * @param {HTMLElement} host an attached element
   */
  function measureErdCell(host) {
    const probe = el('span', { class: 'erd-probe', 'aria-hidden': 'true' });
    probe.textContent = '0'.repeat(20);
    host.appendChild(probe);
    const rect = probe.getBoundingClientRect();
    probe.remove();
    if (rect.width > 0 && rect.height > 0) { return { w: rect.width / 20, h: Math.ceil(rect.height) }; }
    return ERD_FALLBACK_CELL;
  }

  /**
   * The area of the diagram: toolbar, notes, canvas and the relationship list. Built hidden unless
   * the diagram is open; drawn (from the data already received) only when it is.
   * @param {HTMLElement} app
   */
  function renderErdArea(app) {
    const area = el('div', { class: 'erd-area', id: 'erd-area' });
    area.hidden = !erd.open;
    app.appendChild(area);
    erd.area = area;
    erd.canvas = undefined;
    erd.svg = undefined;
    erd.viewport = undefined;
    erd.statusEl = undefined;
    if (erd.open) {
      if (erd.data) { drawErd(); } else { drawErdLoading(); }
    }
  }

  /** What the area says until the first answer comes. */
  function drawErdLoading() {
    const area = erd.area;
    if (!area) { return; }
    area.textContent = '';
    const message = el('p', { class: 'message', role: 'status' });
    message.textContent = 'Loading diagram…';
    area.appendChild(message);
  }

  /** Rebuilds the area's content from `erd.data`; the zoom and pan are kept unless the picture is new. */
  function drawErd() {
    const area = erd.area;
    const data = erd.data;
    if (!area || !data) { return; }
    const hadFocusIn = document.activeElement && area.contains(document.activeElement);
    area.textContent = '';
    erd.nodeEls = new Map();
    erd.edgeEls = [];
    area.appendChild(renderErdToolbar(data));

    if (data.error) {
      const message = el('p', { class: 'message error' });
      message.textContent = data.error;
      area.appendChild(message);
      erd.canvas = undefined;
      return;
    }
    for (const text of erdNotes(data)) {
      const note = el('p', { class: 'erd-note' });
      note.textContent = text;
      area.appendChild(note);
    }
    if (data.tooLarge) {
      const message = el('p', { class: 'message' });
      message.textContent = erd.focus === undefined
        ? 'This schema has ' + data.tooLarge.tables + ' tables, too many to draw at once (the limit is ' + data.tooLarge.max + '). Choose a table above to see it and the tables it is related to.'
        : 'That table is related, directly or not, to ' + data.tooLarge.tables + ' tables, too many to draw at once (the limit is ' + data.tooLarge.max + '). Show fewer neighbours.';
      area.appendChild(message);
      erd.canvas = undefined;
      return;
    }
    if (!data.layout) { return; }

    const canvas = el('div', { class: 'erd-canvas', tabindex: '0', role: 'application', 'aria-label': 'Entity relationship diagram. Arrow keys pan, plus and minus zoom, 0 fits it to the window.' });
    area.appendChild(canvas);
    erd.canvas = canvas;
    erd.cell = measureErdCell(area);
    drawErdSvg(canvas, data.layout);
    wireErdCanvas(canvas);
    if (data.relationships && data.relationships.length > 0) { area.appendChild(renderErdRelationships(data.relationships)); }
    if (erd.fit) {
      fitErd();
      erd.fit = false;
    } else {
      applyErdView();
    }
    paintErdStatus();
    if (hadFocusIn && !area.contains(document.activeElement)) { canvas.focus({ preventScroll: true }); }
  }

  /** Lines under the toolbar about what the picture leaves out or cannot show. @param {import('../../src/erdMessage').ErdPayload} data */
  function erdNotes(data) {
    const notes = [];
    if (data.undeclaredNote) {
      notes.push(data.undeclaredNote);
    } else if (data.noForeignKeys && !data.tooLarge) {
      notes.push('No foreign keys are declared in ' + (data.schemas.length > 1 ? 'this schema' : 'this file') + ', so the tables are drawn without relationships.');
    }
    if (data.outsideNote) {
      notes.push(data.outsideNote);
    }
    if (data.truncated) {
      notes.push('The file has more tables or columns than the diagram keeps; some are left out.');
    }
    return notes;
  }

  /** @param {import('../../src/erdMessage').ErdPayload} data */
  function renderErdToolbar(data) {
    const bar = el('div', { class: 'erd-toolbar' });

    if (data.schemas.length > 1) {
      const label = el('label', { class: 'erd-label' });
      label.appendChild(document.createTextNode('Schema '));
      const select = /** @type {HTMLSelectElement} */ (el('select', { class: 'erd-select', 'aria-label': 'Schema' }));
      for (const schema of data.schemas) {
        const option = /** @type {HTMLOptionElement} */ (el('option', { value: schema }));
        option.textContent = schema;
        option.selected = schema === data.schema;
        select.appendChild(option);
      }
      select.addEventListener('change', () => {
        erd.schema = select.value;
        erd.focus = undefined;
        erd.autoFocusTried = false;
        changeErdChoice();
      });
      label.appendChild(select);
      bar.appendChild(label);
    }

    if (data.tables.length > 0) {
      bar.appendChild(renderTableSelector(data.tables, data.focus, {
        placeholder: 'Focus on a table…',
        onPick: (name) => setErdFocus(name),
      }));
    }
    if (data.focus !== undefined) {
      const all = el('button', { type: 'button', class: 'toolbar-button erd-show-all', title: 'Draw every table of the schema again' });
      all.textContent = 'Show all';
      all.addEventListener('click', () => setErdFocus(undefined));
      bar.appendChild(all);

      const group = el('div', { class: 'erd-hops', role: 'group', 'aria-label': 'Relationships to follow from the focus table' });
      const caption = el('span', { class: 'erd-hops-caption' });
      caption.textContent = 'Follow';
      group.appendChild(caption);
      for (const option of ERD_HOPS) {
        const button = el('button', {
          type: 'button',
          class: 'toolbar-button erd-hop',
          'aria-pressed': String(data.hops === option.value),
          title: option.value === 'all' ? 'Every table connected to it' : option.label + (option.value === 1 ? ' step' : ' steps') + ' away',
        });
        button.textContent = option.label;
        button.addEventListener('click', () => {
          if (erd.hops === option.value) { return; }
          erd.hops = option.value;
          changeErdChoice();
        });
        group.appendChild(button);
      }
      bar.appendChild(group);
    }

    const spacer = el('span', { class: 'erd-spacer' });
    bar.appendChild(spacer);
    if (data.layout && !data.error) {
      const zoomOut = erdIconButton('−', 'Zoom out', () => zoomErd(1 / 1.25));
      const zoomIn = erdIconButton('+', 'Zoom in', () => zoomErd(1.25));
      const fit = erdIconButton('Fit', 'Fit the diagram to the window', () => fitErd());
      const copy = el('button', { type: 'button', class: 'toolbar-button erd-copy', title: 'Copy the diagram as Mermaid text (for a README or a pull request)' });
      copy.textContent = 'Copy as Mermaid';
      copy.addEventListener('click', copyErdMermaid);
      bar.append(zoomOut, zoomIn, fit, copy);
    }
    const status = el('span', { class: 'erd-status', role: 'status' });
    bar.appendChild(status);
    erd.statusEl = status;
    paintErdStatus();
    return bar;
  }

  /** @param {string} text @param {string} label @param {() => void} onClick */
  function erdIconButton(text, label, onClick) {
    const button = el('button', { type: 'button', class: 'toolbar-button erd-zoom', 'aria-label': label, title: label });
    button.textContent = text;
    button.addEventListener('click', onClick);
    return button;
  }

  /** @param {string | undefined} name a table, or undefined for the whole schema */
  function setErdFocus(name) {
    erd.focus = name;
    changeErdChoice();
  }

  /** @param {import('../../src/erdMessage').ErdRelationship[]} relationships */
  function renderErdRelationships(relationships) {
    const details = el('details', { class: 'erd-relations' });
    const summary = el('summary');
    summary.textContent = 'Relationships (' + relationships.length + ')';
    details.appendChild(summary);
    const list = el('ul', { class: 'erd-relation-list' });
    for (const relation of relationships) {
      const item = el('li');
      const button = el('button', { type: 'button', class: 'erd-relation', title: 'Show this table in the diagram' });
      button.textContent = relation.text;
      button.addEventListener('click', () => revealErdNode(relation.from));
      item.appendChild(button);
      list.appendChild(item);
    }
    details.appendChild(list);
    return details;
  }

  // ── Drawing ────────────────────────────────────────────────────────────

  /**
   * One edge from a child's key row to the parent's: where it leaves each box, as a curve, with a
   * crow's foot at the child ("zero or many") and bars at the parent ("exactly one", or "zero or one"
   * when the key may be NULL), the same cardinalities the Mermaid text says.
   * @param {import('../../src/erd').ErdLayoutEdge} edge
   * @param {import('../../src/erd').ErdLayoutNode} a the child
   * @param {import('../../src/erd').ErdLayoutNode} b the parent
   * @param {{ w: number, h: number }} cell
   * @param {number} headerLines
   */
  function erdEdgeShape(edge, a, b, cell, headerLines) {
    const ax = a.x * cell.w;
    const aw = a.w * cell.w;
    const bx = b.x * cell.w;
    const bw = b.w * cell.w;
    const y1 = (a.y + headerLines + edge.fromRow + 0.5) * cell.h;
    let y2 = (b.y + headerLines + edge.toRow + 0.5) * cell.h;
    let x1;
    let d1;
    let x2;
    let d2;
    if (edge.selfLoop) {
      x1 = ax + aw; d1 = 1; x2 = x1; d2 = 1;
      if (y2 === y1) { y2 = y1 + cell.h * 0.6; }
    } else if (bx + bw <= ax) {
      x1 = ax; d1 = -1; x2 = bx + bw; d2 = 1;
    } else if (ax + aw <= bx) {
      x1 = ax + aw; d1 = 1; x2 = bx; d2 = -1;
    } else {
      // The boxes overlap sideways: leave both on their right side and loop out around.
      x1 = ax + aw; d1 = 1; x2 = bx + bw; d2 = 1;
    }
    const reach = edge.selfLoop ? 36 : Math.max(36, Math.abs(x2 - x1) / 2);
    const line = 'M' + x1 + ' ' + y1 + 'C' + (x1 + d1 * reach) + ' ' + y1 + ',' + (x2 + d2 * reach) + ' ' + y2 + ',' + x2 + ' ' + y2;
    // The child's end: crow's foot, with the "or zero" circle beyond it.
    const tip = x1 + d1 * 10;
    const foot = 'M' + tip + ' ' + y1 + 'L' + x1 + ' ' + (y1 - 5) + 'M' + tip + ' ' + y1 + 'L' + x1 + ' ' + y1 + 'M' + tip + ' ' + y1 + 'L' + x1 + ' ' + (y1 + 5);
    // The parent's end: a bar, and a second bar (a key that must match) or a circle (it may be NULL).
    const bar = 'M' + (x2 + d2 * 6) + ' ' + (y2 - 4) + 'L' + (x2 + d2 * 6) + ' ' + (y2 + 4);
    const second = edge.required ? 'M' + (x2 + d2 * 10) + ' ' + (y2 - 4) + 'L' + (x2 + d2 * 10) + ' ' + (y2 + 4) : '';
    return {
      line,
      glyph: foot + bar + second,
      dots: [{ cx: x1 + d1 * 14, cy: y1 }].concat(edge.required ? [] : [{ cx: x2 + d2 * 12, cy: y2 }]),
    };
  }

  /** @param {HTMLElement} canvas @param {import('../../src/erd').ErdLayout} layout */
  function drawErdSvg(canvas, layout) {
    const cell = erd.cell;
    const svg = svgEl('svg', { class: 'erd-svg', width: '100%', height: '100%', role: 'group', 'aria-label': 'Tables and relationships' });
    const viewport = svgEl('g', { class: 'erd-viewport' });
    const edges = svgEl('g', { class: 'erd-edges', 'aria-hidden': 'true' });
    const nodes = svgEl('g', { class: 'erd-nodes' });
    viewport.append(edges, nodes);
    svg.appendChild(viewport);
    canvas.appendChild(svg);
    erd.svg = svg;
    erd.viewport = viewport;

    const byName = new Map(layout.nodes.map((node) => [node.name, node]));
    for (const edge of layout.edges) {
      const a = byName.get(edge.from);
      const b = byName.get(edge.to);
      if (!a || !b) { continue; }
      const shape = erdEdgeShape(edge, a, b, cell, layout.headerLines);
      const group = svgEl('g', { class: edge.undeclared ? 'erd-edge is-undeclared' : 'erd-edge' });
      const title = svgEl('title');
      title.textContent = edge.label;
      group.appendChild(title);
      group.appendChild(svgEl('path', { class: 'erd-line', d: shape.line }));
      group.appendChild(svgEl('path', { class: 'erd-glyph', d: shape.glyph }));
      for (const dot of shape.dots) {
        group.appendChild(svgEl('circle', { class: 'erd-dot', cx: String(dot.cx), cy: String(dot.cy), r: '3' }));
      }
      edges.appendChild(group);
      erd.edgeEls.push({ el: group, from: edge.from, to: edge.to });
    }
    for (const node of layout.nodes) {
      const group = drawErdNode(node, cell, layout.headerLines);
      nodes.appendChild(group);
      erd.nodeEls.set(node.name, group);
    }
  }

  /**
   * One table's box: a header with its name, one row per column (key mark, name, type).
   * @param {import('../../src/erd').ErdLayoutNode} node @param {{ w: number, h: number }} cell @param {number} headerLines
   */
  function drawErdNode(node, cell, headerLines) {
    const x = node.x * cell.w;
    const y = node.y * cell.h;
    const w = node.w * cell.w;
    const h = node.h * cell.h;
    const headH = headerLines * cell.h;
    const kind = node.type === 'view' ? ' is-view' : node.type === 'missing' ? ' is-missing' : '';
    const columns = node.rows.filter((row) => !row.more).length;
    const description = node.title + (node.type === 'view' ? ' (view)' : '') +
      (node.type === 'missing' ? ', not in this file but named by a foreign key' : ', ' + columns + (columns === 1 ? ' column' : ' columns'));
    const group = svgEl('g', {
      class: 'erd-node' + kind,
      tabindex: '0',
      role: 'button',
      'aria-label': description + (node.type === 'missing' ? '' : '. Enter opens it, F shows only it and its neighbours.'),
      'data-name': node.name,
    });
    const tooltip = svgEl('title');
    tooltip.textContent = description;
    group.appendChild(tooltip);
    group.appendChild(svgEl('rect', { class: 'erd-box', x: String(x), y: String(y), width: String(w), height: String(h), rx: '4' }));
    group.appendChild(svgEl('rect', { class: 'erd-head', x: String(x), y: String(y), width: String(w), height: String(headH), rx: '4' }));
    group.appendChild(svgEl('path', { class: 'erd-rule', d: 'M' + x + ' ' + (y + headH) + 'H' + (x + w) }));
    const title = svgEl('text', { class: 'erd-title', x: String(x + cell.w), y: String(y + headH / 2), 'dominant-baseline': 'central' });
    title.textContent = node.label;
    group.appendChild(title);

    node.rows.forEach((row, index) => {
      const cy = y + headH + (index + 0.5) * cell.h;
      if (row.more) {
        const more = svgEl('text', { class: 'erd-more', x: String(x + node.markWidth * cell.w), y: String(cy), 'dominant-baseline': 'central' });
        more.textContent = row.label;
        group.appendChild(more);
        return;
      }
      const rowGroup = svgEl('g', { class: 'erd-row' + (row.pk ? ' is-pk' : '') + (row.fk ? ' is-fk' : '') });
      if (row.title) {
        const full = svgEl('title');
        full.textContent = row.title;
        rowGroup.appendChild(full);
      }
      const mark = row.pk ? 'PK' : row.fk ? 'FK' : '';
      if (mark) {
        const text = svgEl('text', { class: 'erd-mark', x: String(x + cell.w * 0.6), y: String(cy), 'dominant-baseline': 'central' });
        text.textContent = mark;
        rowGroup.appendChild(text);
      }
      const name = svgEl('text', { class: 'erd-col', x: String(x + node.markWidth * cell.w), y: String(cy), 'dominant-baseline': 'central' });
      name.textContent = row.label;
      rowGroup.appendChild(name);
      if (row.typeLabel) {
        const type = svgEl('text', { class: 'erd-type', x: String(x + w - cell.w), y: String(cy), 'text-anchor': 'end', 'dominant-baseline': 'central' });
        type.textContent = row.typeLabel;
        rowGroup.appendChild(type);
      }
      group.appendChild(rowGroup);
    });

    // "Show only this table and what it is related to", at the right end of the header.
    const focusButton = svgEl('g', { class: 'erd-focus-button', role: 'button', 'aria-label': 'Focus on ' + node.title });
    const focusTitle = svgEl('title');
    focusTitle.textContent = 'Show only this table and the tables it is related to';
    focusButton.appendChild(focusTitle);
    const fx = x + w - cell.w * 1.5;
    const fy = y + headH / 2;
    focusButton.appendChild(svgEl('circle', { class: 'erd-focus-hit', cx: String(fx), cy: String(fy), r: '8' }));
    focusButton.appendChild(svgEl('circle', { class: 'erd-focus-ring', cx: String(fx), cy: String(fy), r: '4.5' }));
    focusButton.appendChild(svgEl('circle', { class: 'erd-focus-dot', cx: String(fx), cy: String(fy), r: '1.5' }));
    focusButton.addEventListener('click', (event) => {
      event.stopPropagation();
      setErdFocus(node.name);
    });
    // The second click of a double-click on the target must not also open the table.
    focusButton.addEventListener('dblclick', (event) => event.stopPropagation());
    group.appendChild(focusButton);

    group.addEventListener('mouseenter', () => highlightErdNode(node.name));
    group.addEventListener('mouseleave', () => {
      const active = document.activeElement;
      highlightErdNode(active && active.classList && active.classList.contains('erd-node') ? active.getAttribute('data-name') || undefined : undefined);
    });
    group.addEventListener('focus', () => highlightErdNode(node.name));
    group.addEventListener('blur', () => highlightErdNode(undefined));
    group.addEventListener('dblclick', () => openErdTable(node));
    group.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) { return; }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        openErdTable(node);
      } else if (event.key === 'f' || event.key === 'F') {
        event.preventDefault();
        event.stopPropagation();
        setErdFocus(node.name);
      }
    });
    return group;
  }

  /**
   * Dims everything but a table and what it is directly related to.
   * @param {string | undefined} name
   */
  function highlightErdNode(name) {
    if (!erd.svg) { return; }
    /** @type {Set<string>} */
    const related = new Set();
    if (name !== undefined) {
      related.add(name);
      for (const edge of erd.edgeEls) {
        if (edge.from === name || edge.to === name) {
          related.add(edge.from);
          related.add(edge.to);
        }
      }
    }
    erd.svg.classList.toggle('has-highlight', name !== undefined);
    for (const [tableName, group] of erd.nodeEls) {
      group.classList.toggle('is-related', related.has(tableName));
      group.classList.toggle('is-active', tableName === name);
    }
    for (const edge of erd.edgeEls) {
      edge.el.classList.toggle('is-related', name !== undefined && (edge.from === name || edge.to === name));
    }
  }

  /**
   * Goes to the table in the grid (a table the file does not have cannot be opened).
   * @param {import('../../src/erd').ErdLayoutNode} node
   */
  function openErdTable(node) {
    if (node.type === 'missing') { return; }
    if (node.name !== erd.shownTable) {
      requestedTable = node.name;
      vscode.postMessage({ type: 'select-table', table: node.name });
    }
    setErdOpen(false);
  }

  // ── Pan and zoom ───────────────────────────────────────────────────────

  function applyErdView() {
    if (erd.viewport) {
      erd.viewport.setAttribute('transform', 'translate(' + erd.view.x + ' ' + erd.view.y + ') scale(' + erd.view.k + ')');
    }
  }

  /** @param {number} value */
  function clampErdZoom(value) {
    return Math.min(ERD_MAX_ZOOM, Math.max(ERD_MIN_ZOOM, value));
  }

  /** Shows the whole diagram, as large as the window allows (never larger than 100%), centred. */
  function fitErd() {
    const canvas = erd.canvas;
    const layout = erd.data && erd.data.layout;
    if (!canvas || !layout) { return; }
    const width = layout.width * erd.cell.w;
    const height = layout.height * erd.cell.h;
    const available = { w: canvas.clientWidth, h: canvas.clientHeight };
    if (available.w <= 0 || available.h <= 0 || width <= 0 || height <= 0) {
      erd.view = { x: 16, y: 16, k: 1 };
    } else {
      const k = clampErdZoom(Math.min((available.w - 32) / width, (available.h - 32) / height, 1));
      erd.view = { x: (available.w - width * k) / 2, y: (available.h - height * k) / 2, k };
    }
    applyErdView();
  }

  /**
   * Zooms by `factor` keeping the point (px, py) of the canvas where it is; no point = the centre.
   * @param {number} factor @param {number=} px @param {number=} py
   */
  function zoomErd(factor, px, py) {
    const canvas = erd.canvas;
    if (!canvas) { return; }
    const cx = px !== undefined ? px : canvas.clientWidth / 2;
    const cy = py !== undefined ? py : canvas.clientHeight / 2;
    const view = erd.view;
    const k = clampErdZoom(view.k * factor);
    const ratio = k / view.k;
    erd.view = { x: cx - (cx - view.x) * ratio, y: cy - (cy - view.y) * ratio, k };
    applyErdView();
  }

  /** @param {number} dx @param {number} dy */
  function panErd(dx, dy) {
    erd.view = { x: erd.view.x + dx, y: erd.view.y + dy, k: erd.view.k };
    applyErdView();
  }

  /** Centres a table in the window and gives it the keyboard focus. @param {string} name */
  function revealErdNode(name) {
    const canvas = erd.canvas;
    const layout = erd.data && erd.data.layout;
    const group = erd.nodeEls.get(name);
    const node = layout && layout.nodes.find((n) => n.name === name);
    if (!canvas || !node || !group) { return; }
    const k = erd.view.k;
    erd.view = {
      x: canvas.clientWidth / 2 - (node.x + node.w / 2) * erd.cell.w * k,
      y: canvas.clientHeight / 2 - (node.y + node.h / 2) * erd.cell.h * k,
      k,
    };
    applyErdView();
    /** @type {SVGElement & { focus?: (options?: { preventScroll: boolean }) => void }} */ (group).focus?.({ preventScroll: true });
  }

  /** @param {HTMLElement} canvas */
  function wireErdCanvas(canvas) {
    /** @type {{ id: number, x: number, y: number, moved: boolean } | undefined} */
    let drag;
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) { return; }
      const target = /** @type {Element} */ (event.target);
      if (target.closest && target.closest('.erd-focus-button')) { return; }
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!drag || drag.id !== event.pointerId) { return; }
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) { return; }
      if (!drag.moved) {
        drag.moved = true;
        canvas.classList.add('is-panning');
        if (canvas.setPointerCapture) { try { canvas.setPointerCapture(event.pointerId); } catch { /* the pointer is already gone */ } }
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      panErd(dx, dy);
    });
    const end = (/** @type {PointerEvent} */ event) => {
      if (!drag || drag.id !== event.pointerId) { return; }
      drag = undefined;
      canvas.classList.remove('is-panning');
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        // A trackpad pinch arrives as ctrl+wheel; so does a mouse wheel with the key held.
        const rect = canvas.getBoundingClientRect();
        zoomErd(Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top);
      } else {
        panErd(-event.deltaX, -event.deltaY);
      }
    }, { passive: false });
    canvas.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) { return; }
      const onCanvas = event.target === canvas;
      let handled = true;
      switch (event.key) {
        case '+': case '=': zoomErd(1.25); break;
        case '-': case '_': zoomErd(1 / 1.25); break;
        case '0': fitErd(); break;
        case 'ArrowLeft': if (onCanvas) { panErd(ERD_PAN_STEP, 0); } else { handled = false; } break;
        case 'ArrowRight': if (onCanvas) { panErd(-ERD_PAN_STEP, 0); } else { handled = false; } break;
        case 'ArrowUp': if (onCanvas) { panErd(0, ERD_PAN_STEP); } else { handled = false; } break;
        case 'ArrowDown': if (onCanvas) { panErd(0, -ERD_PAN_STEP); } else { handled = false; } break;
        default: handled = false;
      }
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
  }

  // ── Copy as Mermaid ────────────────────────────────────────────────────

  /**
   * Puts the diagram's Mermaid text on the clipboard through the page's `copy` event, like the grid's
   * copy: the same path works whether or not the webview may use the async clipboard API.
   */
  function copyErdMermaid() {
    const text = erd.data && erd.data.mermaid;
    if (!text) { return; }
    erd.pendingCopy = text;
    try {
      if (typeof document.execCommand === 'function') { document.execCommand('copy'); }
    } catch {
      // Falls through to the clipboard API below.
    }
    // The copy event takes the text (and clears it); still there = nothing handled the event.
    if (erd.pendingCopy === undefined) {
      setErdNote('Copied as Mermaid');
      return;
    }
    erd.pendingCopy = undefined;
    const clipboard = window.navigator.clipboard;
    if (clipboard && clipboard.writeText) {
      clipboard.writeText(text).then(() => setErdNote('Copied as Mermaid'), () => setErdNote('Could not copy'));
    } else {
      setErdNote('Could not copy');
    }
  }

  // ── SQL highlighting ──────────────────────────────────────────────────
  //
  // The query box is a <textarea> (so selection, undo, IME and accessibility are the browser's)
  // with its text made transparent and a <pre> underneath that draws the same text coloured.
  // The colours come from CSS variables the host fills from the active theme (`sql-theme`
  // message), with a default palette per theme brightness in styles.css. Spans are built with
  // textContent only: the text is whatever the user typed or pasted.

  const SQL_KEYWORDS = new Set((
    'select from where group by order having limit offset fetch union intersect except all distinct as on join inner ' +
    'left right full outer cross natural using with recursive insert into values update set delete create table view ' +
    'drop alter add column index schema sequence temp temporary replace if exists not and or in is like ilike similar ' +
    'glob between escape asc desc nulls first last case when then else end cast try_cast any some lateral unnest ' +
    'window over partition rows range groups unbounded preceding following current row filter within qualify pivot ' +
    'unpivot describe show summarize explain analyze copy attach detach install load pragma call returning primary ' +
    'key foreign references unique check default constraint collate sample tablesample using ordinality ignore respect ' +
    'grouping sets cube rollup array struct map extract interval at time zone positional asof anti semi macro function ' +
    'begin commit rollback transaction use database export import vacuum checkpoint force summarize to from'
  ).split(' '));
  const SQL_CONSTANTS = new Set(['null', 'true', 'false']);
  const SQL_TYPES = new Set((
    'integer int bigint smallint tinyint hugeint ubigint uinteger usmallint utinyint uhugeint float double real decimal ' +
    'numeric boolean bool varchar text char string blob bytea date time timestamp timestamptz datetime interval uuid ' +
    'json bit bitstring list union enum varint'
  ).split(' '));
  const SQL_IDENTIFIER = /[\p{L}_][\p{L}\p{N}_$]*/uy;
  const SQL_NUMBER = /(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
  const SQL_OPERATOR = /[+\-*/%<>=!|&^~:@#?]+/y;
  /** The kinds of coloured token, which are also the names of the `sql-theme` colours. */
  const SQL_COLOR_CLASSES = ['keyword', 'function', 'string', 'number', 'comment', 'type', 'operator', 'identifier', 'constant'];
  const SQL_HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  /** Longer than this is highlighted a frame later instead of on every keystroke. */
  const SQL_SYNC_HIGHLIGHT_LIMIT = 20000;

  /**
   * Splits SQL text into positioned tokens that together cover exactly the text: `comment`, `string`
   * (also `$$ $$`), `quoted` (a double-quoted name), `number`, `word` (a bare name or keyword),
   * `operator`, `space` (a run of whitespace) and `punct` (any other single character, such as
   * `( ) , . ;`). It never throws, and an unterminated string, name or comment runs to the end, as
   * an editor draws it while you type (`open` says so). The highlighter and the completion both
   * read the text through this one scan, so they cannot disagree about where a string ends.
   * @param {string} text
   * @returns {Array<{ kind: string, start: number, end: number, open?: boolean }>}
   */
  function lexSql(text) {
    /** @type {Array<{ kind: string, start: number, end: number, open?: boolean }>} */
    const tokens = [];
    const n = text.length;
    let i = 0;
    /** @param {string} kind @param {number} end @param {boolean=} open */
    const take = (kind, end, open) => {
      const token = open ? { kind, start: i, end, open: true } : { kind, start: i, end };
      tokens.push(token);
      i = end;
    };
    while (i < n) {
      const ch = text[i];
      const next = text[i + 1];
      if (ch === '-' && next === '-') {
        const eol = text.indexOf('\n', i);
        take('comment', eol === -1 ? n : eol, eol === -1);
      } else if (ch === '/' && next === '*') {
        const close = text.indexOf('*/', i + 2);
        take('comment', close === -1 ? n : close + 2, close === -1);
      } else if (ch === "'" || ch === '"') {
        let j = i + 1;
        let closed = false;
        while (j < n) {
          if (text[j] === ch) {
            if (text[j + 1] === ch) { j += 2; continue; } // a doubled quote is an escaped one
            j++;
            closed = true;
            break;
          }
          j++;
        }
        take(ch === "'" ? 'string' : 'quoted', j, !closed);
      } else if (ch === '$' && next === '$') {
        const close = text.indexOf('$$', i + 2);
        take('string', close === -1 ? n : close + 2, close === -1);
      } else if ((ch >= '0' && ch <= '9') || (ch === '.' && next !== undefined && next >= '0' && next <= '9')) {
        SQL_NUMBER.lastIndex = i;
        const match = SQL_NUMBER.exec(text);
        take('number', match ? i + match[0].length : i + 1);
      } else if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        let j = i + 1;
        while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r')) { j++; }
        take('space', j);
      } else {
        SQL_IDENTIFIER.lastIndex = i;
        const word = SQL_IDENTIFIER.exec(text);
        if (word) {
          take('word', i + word[0].length);
        } else {
          SQL_OPERATOR.lastIndex = i;
          const op = SQL_OPERATOR.exec(text);
          if (op) { take('operator', i + op[0].length); } else { take('punct', i + 1); }
        }
      }
    }
    return tokens;
  }

  /**
   * Splits SQL text into `[class, text]` pieces that together are exactly the text. `plain` is
   * everything that is not coloured (names, punctuation, whitespace).
   * @param {string} text
   * @returns {Array<[string, string]>}
   */
  function tokenizeSql(text) {
    /** @type {Array<[string, string]>} */
    const out = [];
    let plain = '';
    for (const token of lexSql(text)) {
      const piece = text.slice(token.start, token.end);
      let kind = 'plain';
      if (token.kind === 'word') {
        const lower = piece.toLowerCase();
        if (SQL_CONSTANTS.has(lower)) { kind = 'constant'; }
        else if (SQL_TYPES.has(lower)) { kind = 'type'; }
        else if (SQL_KEYWORDS.has(lower)) { kind = 'keyword'; }
        else {
          // A name straight before "(" is a call.
          let k = token.end;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t')) { k++; }
          if (text[k] === '(') { kind = 'function'; }
        }
      } else if (token.kind === 'quoted') {
        kind = 'identifier';
      } else if (token.kind !== 'space' && token.kind !== 'punct') {
        kind = token.kind; // comment, string, number, operator
      }
      if (kind === 'plain') {
        plain += piece;
      } else {
        if (plain !== '') { out.push(['plain', plain]); plain = ''; }
        out.push([kind, piece]);
      }
    }
    if (plain !== '') { out.push(['plain', plain]); }
    return out;
  }

  /**
   * Draws `text` coloured into the overlay. A text that ends in a line break gets one more
   * character, or the overlay would be a line shorter than the box and drift out of step.
   * @param {HTMLElement} layer
   * @param {string} text
   */
  function paintSqlHighlight(layer, text) {
    const fragment = document.createDocumentFragment();
    for (const [kind, piece] of tokenizeSql(text)) {
      if (kind === 'plain') {
        fragment.appendChild(document.createTextNode(piece));
      } else {
        const span = el('span', { class: `sql-${kind}` });
        span.textContent = piece;
        fragment.appendChild(span);
      }
    }
    if (text.endsWith('\n')) { fragment.appendChild(document.createTextNode(' ')); }
    layer.textContent = '';
    layer.appendChild(fragment);
  }

  /**
   * Applies the host's `sql-theme` colours: each valid one becomes a CSS variable on the root
   * (CSSOM, allowed by the CSP); a kind the theme does not colour, or an invalid value, goes back
   * to the stylesheet's default for the theme's brightness.
   * @param {Record<string, unknown> | undefined} colors
   */
  function applySqlTheme(colors) {
    const root = document.documentElement;
    for (const kind of SQL_COLOR_CLASSES) {
      const value = colors && colors[kind];
      if (typeof value === 'string' && SQL_HEX_COLOR.test(value)) {
        root.style.setProperty(`--sql-${kind}`, value);
      } else {
        root.style.removeProperty(`--sql-${kind}`);
      }
    }
  }

  // ── SQL completion ────────────────────────────────────────────────────
  // A popup of names at the caret of the SQL box: tables and schemas, columns, functions and keywords.
  // What the database holds comes from the host (`get-catalog`, asked once, when the popup first wants
  // it, and again after a reload swaps the database). What the query defines for itself (CTEs, subqueries
  // and their columns, aliases) is read from the query text here, by `analyzeSqlCompletion`: it reads
  // tokens (`lexSql`) and never runs anything, so a half-typed query is fine. It reads the forms whose
  // columns are in the text (see BACKLOG Q-20 for what would need DuckDB to bind a fragment).

  const MAX_SUGGESTIONS = 50;
  /** How many queries deep a column is followed (a chain of CTEs that each select * from the one before). */
  const MAX_COLUMN_DEPTH = 100;
  const SUGGEST_LIST_ID = 'query-suggest-list';
  /** Words that open a query inside brackets. */
  const SUBQUERY_STARTERS = new Set(['select', 'with', 'from', 'values', 'table']);
  const SET_OPERATORS = new Set(['union', 'intersect', 'except']);
  /** Where a select list stops (after the first of these at the statement's own bracket level). */
  const SELECT_LIST_END = new Set(['from', 'where', 'group', 'having', 'qualify', 'window', 'order', 'limit', 'offset', 'fetch', 'sample']);
  const FROM_CLAUSE_END = new Set(['where', 'group', 'having', 'qualify', 'window', 'order', 'limit', 'offset', 'fetch']);
  /** Words that are never an alias or a bare column name. */
  const NOT_A_NAME = new Set((
    'select from where group by order having limit offset fetch union intersect except all distinct as on join inner left ' +
    'right full outer cross natural using with recursive window qualify sample tablesample lateral asof positional anti ' +
    'semi and or not in is like ilike similar glob between case when then else end exists null true false pivot unpivot ' +
    'returning over filter within asc desc nulls collate escape current_date current_time current_timestamp'
  ).split(' '));
  /** `interval '1' day`: the unit is part of the expression, not an alias. */
  const INTERVAL_UNITS = new Set(
    'year years month months day days hour hours minute minutes second seconds week weeks quarter decade century millennium millisecond microsecond'.split(' ')
  );
  const OPENERS = { '(': ')', '[': ']', '{': '}' };
  const SUGGEST_KIND_LABELS = {
    column: 'col', table: 'table', view: 'view', schema: 'schema', cte: 'cte', function: 'fn', keyword: 'kw',
  };

  /**
   * @typedef {{ kind: string, start: number, end: number, open?: boolean, text: string, kw: string, key: string, name: string }} SqlSigToken
   *   `kw`: the lower-cased text of a bare word (a quoted name never acts as a keyword); `key`/`name`: a name's
   *   lower-cased and unquoted text.
   * @typedef {{ name: string, sql: string, type?: string }} SqlColumn
   * @typedef {{ label: string, insert: string, kind: string, detail: string }} SqlSuggestion
   * @typedef {{ tables: any[], functions: string[], tableFunctions: string[], keywords: string[], truncated: boolean, index: { bySchema: Map<string, { name: string, sql: string, tables: Map<string, any> }>, byName: Map<string, any[]> } }} SqlCatalogView
   */

  /** The catalog with lookups by schema and table name (lower-cased), `main` first as the host lists it. @param {any} catalog */
  function viewOfCatalog(catalog) {
    const bySchema = new Map();
    const byName = new Map();
    const tables = Array.isArray(catalog.tables) ? catalog.tables : [];
    const list = (/** @type {unknown} */ v) => (Array.isArray(v) ? v : []);
    for (const table of tables) {
      const schemaKey = table.schema.toLowerCase();
      if (!bySchema.has(schemaKey)) { bySchema.set(schemaKey, { name: table.schema, sql: table.schemaSql, tables: new Map() }); }
      bySchema.get(schemaKey).tables.set(table.name.toLowerCase(), table);
      const nameKey = table.name.toLowerCase();
      if (!byName.has(nameKey)) { byName.set(nameKey, []); }
      byName.get(nameKey).push(table);
    }
    return { tables, functions: list(catalog.functions), tableFunctions: list(catalog.tableFunctions), keywords: list(catalog.keywords), truncated: !!catalog.truncated, index: { bySchema, byName } };
  }

  /** What is offered when the host has not (or cannot) tell the names: the static keyword list. */
  const FALLBACK_CATALOG = viewOfCatalog({ tables: [], functions: [], tableFunctions: [], keywords: Array.from(SQL_KEYWORDS) });
  /** After the host failed to give the catalog, how long before the popup asks again (not once per keystroke). */
  const CATALOG_RETRY_MS = 5000;

  /**
   * How well `label` matches the typed text `p` (lower-cased): 0 starts with it, 1 has it at the start of
   * a word inside (`orders` in `main_staging.orders`), 2 contains it, 3 has its letters in order (3+ typed
   * only), -1 no match. Nothing typed matches everything alike.
   * @param {string} label @param {string} p
   */
  function suggestMatchGroup(label, p) {
    if (p === '') { return 0; }
    const lower = label.toLowerCase();
    if (lower.startsWith(p)) { return 0; }
    let at = lower.indexOf(p);
    if (at > 0) {
      let group = 2;
      while (at > 0) {
        if (!/[\p{L}\p{N}]/u.test(lower[at - 1])) { group = 1; break; }
        at = lower.indexOf(p, at + 1);
      }
      return group;
    }
    if (p.length >= 3) {
      let from = 0;
      for (const ch of p) {
        from = lower.indexOf(ch, from);
        if (from < 0) { return -1; }
        from++;
      }
      return 3;
    }
    return -1;
  }

  /**
   * What the popup offers at the caret of `text`, or null when nothing should be (inside a string, a comment
   * or a number, after `AS`, after a closing quote, or a qualifier that names nothing known).
   * `start`/`end` is the range an accepted suggestion replaces: the word under the caret (all of it).
   * @param {string} text
   * @param {number} pos the caret
   * @param {SqlCatalogView} catalog
   * @returns {{ start: number, end: number, prefix: string, items: SqlSuggestion[] } | null}
   */
  function analyzeSqlCompletion(text, pos, catalog) {
    let all = lexSql(text);

    // The word under the caret, if any; nothing is offered inside a string, a comment or a number.
    /** @type {typeof all[number] | undefined} */
    let word;
    /** @param {typeof all} tokens @returns {boolean} false when the caret is where nothing is offered */
    const findCaretWord = (tokens) => {
      word = undefined;
      for (const t of tokens) {
        if (t.start >= pos) { break; }
        if (t.end < pos) { continue; }
        if (t.kind === 'comment') {
          if (text[t.start] === '-' || pos < t.end || t.open) { return false; }
        } else if (t.kind === 'string') {
          if (pos < t.end || t.open) { return false; }
        } else if (t.kind === 'number') {
          return false;
        } else if (t.kind === 'quoted') {
          if (!t.open && pos === t.end) { return false; }
          word = t;
        } else if (t.kind === 'word') {
          word = t;
        }
      }
      return true;
    };
    if (!findCaretWord(all)) { return null; }
    // A quote opened and never closed swallows the rest of the text. Close it at the caret for reading
    // the query, so the tables after it still count; what an accepted suggestion replaces is unchanged.
    let closedHere = false;
    if (word && word.kind === 'quoted' && word.open && word.end > pos) {
      text = `${text.slice(0, pos)}"${text.slice(pos)}`;
      all = lexSql(text);
      closedHere = true;
      if (!findCaretWord(all)) { return null; }
    }
    let start = pos;
    let end = pos;
    let prefix = '';
    if (word && word.kind === 'word') {
      start = word.start; end = word.end; prefix = text.slice(word.start, pos);
    } else if (word) {
      // Only a quote right after the caret is part of what is replaced: past that the text up to the
      // next quote may be anything (another name's quote that this one paired with).
      start = word.start; end = !closedHere && !word.open && pos === word.end - 1 ? word.end : pos;
      prefix = text.slice(word.start + 1, pos).replace(/""/g, '"');
    }

    // The statement the caret is in (split at `;`), without the word being completed.
    let from = 0;
    let to = all.length;
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      if (t.kind === 'punct' && text[t.start] === ';') {
        if (t.end <= pos) { from = i + 1; } else { to = i; break; }
      }
    }
    /** @type {SqlSigToken[]} */
    const S = [];
    for (let i = from; i < to; i++) {
      const t = all[i];
      if (t.kind === 'space' || t.kind === 'comment' || t === word) { continue; }
      const piece = text.slice(t.start, t.end);
      const isName = t.kind === 'word' || t.kind === 'quoted';
      const name = t.kind === 'quoted' ? piece.slice(1, t.open ? piece.length : -1).replace(/""/g, '"') : piece;
      S.push({ ...t, text: piece, kw: t.kind === 'word' ? piece.toLowerCase() : '', key: isName ? name.toLowerCase() : '', name: isName ? name : '' });
    }
    const n = S.length;
    let ci = 0; // the tokens before the caret
    while (ci < n && S[ci].end <= pos) { ci++; }

    // Matching brackets: an opener's closer and a closer's opener; an opener never closed reaches `n`.
    /** @type {number[]} */
    const match = new Array(n);
    {
      /** @type {number[]} */
      const stack = [];
      for (let i = 0; i < n; i++) {
        const t = S[i];
        if (t.kind !== 'punct') { continue; }
        if (OPENERS[t.text]) {
          stack.push(i);
        } else if (t.text === ')' || t.text === ']' || t.text === '}') {
          const top = stack.length > 0 ? stack[stack.length - 1] : -1;
          if (top >= 0 && OPENERS[S[top].text] === t.text) { stack.pop(); match[top] = i; match[i] = top; }
        }
      }
      for (const i of stack) { match[i] = n; }
    }
    // Jump tables, so that a run of thousands of `(` is walked once, not once per bracket:
    // `pastParens[i]` is the first token at or after i that is not `(`; `pastUnclosed[i]` the first that
    // is not a `(` that is never closed.
    /** @type {number[]} */
    const pastParens = new Array(n + 1);
    /** @type {number[]} */
    const pastUnclosed = new Array(n + 1);
    pastParens[n] = n;
    pastUnclosed[n] = n;
    for (let i = n - 1; i >= 0; i--) {
      const paren = S[i].kind === 'punct' && S[i].text === '(';
      pastParens[i] = paren ? pastParens[i + 1] : i;
      pastUnclosed[i] = paren && match[i] >= n ? pastUnclosed[i + 1] : i;
    }
    const isOpener = (/** @type {number} */ i) => S[i].kind === 'punct' && OPENERS[S[i].text] !== undefined;
    /** The token after `i`, stepping over a whole bracketed group. */
    const next = (/** @type {number} */ i, /** @type {number} */ b) => (isOpener(i) ? Math.min(match[i] + 1, b) : i + 1);
    const findWord = (/** @type {number} */ a, /** @type {number} */ b, /** @type {(w: string) => boolean} */ pred) => {
      for (let i = a; i < b; i = next(i, b)) { if (S[i].kw !== '' && pred(S[i].kw)) { return i; } }
      return -1;
    };
    const isNameToken = (/** @type {SqlSigToken | undefined} */ t) => !!t && (t.kind === 'word' || t.kind === 'quoted');
    /** Splits [a, b) at the commas of its own bracket level. */
    const splitCommas = (/** @type {number} */ a, /** @type {number} */ b) => {
      /** @type {Array<[number, number]>} */
      const parts = [];
      let from2 = a;
      for (let i = a; i < b; i = next(i, b)) { if (S[i].text === ',') { parts.push([from2, i]); from2 = i + 1; } }
      parts.push([from2, b]);
      return parts;
    };
    /** The names listed in [a, b): `a, "b c", d`. */
    const listNames = (/** @type {number} */ a, /** @type {number} */ b) => {
      /** @type {SqlColumn[]} */
      const names = [];
      for (const [pa, pb] of splitCommas(a, b)) {
        if (pb - pa === 1 && isNameToken(S[pa])) { names.push({ name: S[pa].name, sql: S[pa].text }); }
      }
      return names;
    };
    /** Does the query starting at `i` begin with SELECT/WITH/FROM/VALUES/TABLE, past any opening brackets? */
    const startsQuery = (/** @type {number} */ i) => {
      const j = pastParens[i];
      return j < n && SUBQUERY_STARTERS.has(S[j].kw);
    };
    /** Drops brackets that wrap the whole of [a, b). */
    const unwrap = (/** @type {number} */ a, /** @type {number} */ b) => {
      while (a < b && S[a].text === '(') {
        const m = match[a];
        if (m === b - 1) { a++; b--; } else if (m >= n && b === n) { a = Math.min(pastUnclosed[a], b); } else { break; }
      }
      return /** @type {[number, number]} */ ([a, b]);
    };

    // ── The query's own names ──
    /** @typedef {{ key: string, name: string, sql: string, open: number, a: number, b: number, cols: SqlColumn[] | undefined, env: any[], resolved: SqlColumn[] | undefined }} SqlCte */
    const isCteHead = (/** @type {number} */ i, /** @type {number} */ b) => {
      if (i < b && S[i].kw === 'recursive') { i++; }
      if (!(i < b && isNameToken(S[i]))) { return false; }
      i++;
      if (i < b && S[i].text === '(') { i = Math.min(match[i] + 1, b); }
      return i < b && S[i].kw === 'as';
    };
    /** The WITH that starts the body's CTE list, before its first SELECT/FROM at the body's own level, or -1. */
    const findCteStart = (/** @type {number} */ a, /** @type {number} */ b) => {
      for (let i = a; i < b; i = next(i, b)) {
        const kw = S[i].kw;
        if (kw === 'select' || kw === 'from') { return -1; }
        if (kw === 'with' && isCteHead(i + 1, b)) { return i; }
      }
      return -1;
    };
    /** `WITH [RECURSIVE] x [(a, b)] AS [NOT] [MATERIALIZED] ( body ), y AS (...)`, from the WITH at `w`. */
    const parseCtes = (/** @type {number} */ w, /** @type {number} */ b, /** @type {SqlCte[]} */ outer) => {
      /** @type {SqlCte[]} */
      const ctes = [];
      let i = w + 1;
      let recursive = false;
      if (i < b && S[i].kw === 'recursive') { recursive = true; i++; }
      while (i < b && isNameToken(S[i])) {
        const nameTok = S[i];
        i++;
        /** @type {SqlColumn[] | undefined} */
        let cols;
        if (i < b && S[i].text === '(') { cols = listNames(i + 1, Math.min(match[i], b)); i = Math.min(match[i] + 1, b); }
        if (!(i < b && S[i].kw === 'as')) { break; }
        i++;
        while (i < b && (S[i].kw === 'not' || S[i].kw === 'materialized')) { i++; }
        if (!(i < b && S[i].text === '(')) { break; }
        const close = Math.min(match[i], b);
        // A CTE sees the ones before it (and itself, if RECURSIVE).
        const cte = { key: nameTok.key, name: nameTok.name, sql: nameTok.text, open: i, a: i + 1, b: close, cols, env: outer.concat(ctes), resolved: undefined };
        if (recursive) { cte.env = cte.env.concat([cte]); }
        ctes.push(cte);
        i = Math.min(close + 1, b);
        if (i < b && S[i].text === ',') { i++; } else { break; }
      }
      return { ctes, main: i };
    };
    /** A body's CTEs, what it can see (`envAll`) and its branches (split at UNION/INTERSECT/EXCEPT). @param {number} a0 @param {number} b0 @param {SqlCte[]} env */
    const analyzeBody = (a0, b0, env) => {
      const [a, b] = unwrap(a0, b0);
      /** @type {SqlCte[]} */
      let ctes = [];
      let main = a;
      const w = findCteStart(a, b);
      if (w >= 0) { const parsed = parseCtes(w, b, env); ctes = parsed.ctes; main = parsed.main; }
      /** @type {Array<[number, number]>} */
      const branches = [];
      let from2 = main;
      for (let i = main; i < b; i = next(i, b)) { if (SET_OPERATORS.has(S[i].kw)) { branches.push([from2, i]); from2 = i + 1; } }
      branches.push([from2, b]);
      return { a, b, ctes, envAll: env.concat(ctes), branches };
    };
    /** The select list and FROM clause of one branch. @param {number} a0 @param {number} b0 */
    const parseBranch = (a0, b0) => {
      const [a, b] = unwrap(a0, b0);
      const sel = findWord(a, b, (w) => w === 'select');
      let selA = -1;
      let selB = -1;
      let fromIdx = findWord(a, sel >= 0 ? sel : b, (w) => w === 'from'); // `FROM t SELECT a`, and FROM-first
      if (sel >= 0) {
        selA = sel + 1;
        if (selA < b && S[selA].kw === 'distinct') {
          selA++;
          if (selA < b && S[selA].kw === 'on') { selA++; if (selA < b && S[selA].text === '(') { selA = Math.min(match[selA] + 1, b); } }
        } else if (selA < b && S[selA].kw === 'all') {
          selA++;
        }
        const stop = findWord(sel + 1, b, (w) => SELECT_LIST_END.has(w));
        selB = stop >= 0 ? stop : b;
        if (fromIdx < 0 && stop >= 0 && S[stop].kw === 'from') { fromIdx = stop; }
      }
      let fromA = -1;
      let fromB = -1;
      if (fromIdx >= 0) {
        fromA = fromIdx + 1;
        const stop = findWord(fromA, b, (w) => FROM_CLAUSE_END.has(w) || w === 'select');
        fromB = stop >= 0 ? stop : b;
      }
      return { a, b, hasSelect: sel >= 0, selA, selB, fromIdx, fromA, fromB };
    };

    /**
     * A name a query can read from. `cols` is worked out on first use.
     * @typedef {{ key: string, label: string, kind: string, table?: any, cte?: SqlCte, range?: [number, number], env: SqlCte[], explicit?: SqlColumn[], cols?: SqlColumn[] }} SqlSource
     */
    const lookupTable = (/** @type {SqlSigToken[]} */ parts) => {
      const last = parts[parts.length - 1].key;
      if (parts.length === 1) { const found = catalog.index.byName.get(last); return found ? found[0] : undefined; }
      const schema = catalog.index.bySchema.get(parts[parts.length - 2].key);
      return schema ? schema.tables.get(last) : undefined;
    };
    /** [alias] [(column names)] at `j`: `{ alias, explicit, next }`. */
    const readAlias = (/** @type {number} */ j, /** @type {number} */ b) => {
      let k = j;
      /** @type {SqlSigToken | undefined} */
      let alias;
      if (k < b && S[k].kw === 'as') {
        k++;
        if (k < b && isNameToken(S[k])) { alias = S[k]; k++; }
      } else if (k < b && isNameToken(S[k]) && !NOT_A_NAME.has(S[k].kw)) {
        alias = S[k]; k++;
      }
      /** @type {SqlColumn[] | undefined} */
      let explicit;
      if (alias && k < b && S[k].text === '(') { explicit = listNames(k + 1, Math.min(match[k], b)); k = Math.min(match[k] + 1, b); }
      return { alias, explicit, next: k };
    };
    /** The tables, CTEs, subqueries and functions of a branch's FROM clause, in order. */
    const parseSources = (/** @type {ReturnType<typeof parseBranch>} */ branch, /** @type {SqlCte[]} */ env) => {
      /** @type {SqlSource[]} */
      const sources = [];
      if (branch.fromIdx < 0) { return sources; }
      const b = branch.fromB;
      let i = branch.fromA;
      while (i < b) {
        const t = S[i];
        if (t.kw === 'lateral') { i++; continue; }
        if (t.text === '(') {
          const close = Math.min(match[i], b);
          const after = readAlias(Math.min(close + 1, b), b);
          if (startsQuery(i + 1)) {
            const label = after.alias ? after.alias.text : '';
            sources.push({ key: after.alias ? after.alias.key : '', label, kind: 'subquery', range: [i + 1, close], env, explicit: after.explicit });
          }
          i = after.next;
        } else if (isNameToken(t)) {
          /** @type {SqlSigToken[]} */
          const parts = [t];
          let j = i + 1;
          while (j + 1 < b && S[j].text === '.' && isNameToken(S[j + 1])) { parts.push(S[j + 1]); j += 2; }
          const last = parts[parts.length - 1];
          if (j < b && S[j].text === '.') {
            // `schema.` with the table still to come: not a source (the dot is what is being completed).
            i = j + 1;
            continue;
          }
          let isFunction = false;
          if (j < b && S[j].text === '(') { isFunction = true; j = Math.min(match[j] + 1, b); }
          const after = readAlias(j, b);
          const label = after.alias ? after.alias.text : last.text;
          const key = after.alias ? after.alias.key : last.key;
          if (isFunction) {
            sources.push({ key, label, kind: 'function', env, explicit: after.explicit });
          } else {
            const cte = parts.length === 1 ? [...env].reverse().find((c) => c.key === last.key) : undefined;
            const table = cte ? undefined : lookupTable(parts);
            sources.push({ key, label, kind: cte ? 'cte' : table ? table.type : 'unknown', table, cte, env, explicit: after.explicit });
          }
          i = after.next;
        } else {
          i++;
          continue;
        }
        // Up to the next item: past ON/USING conditions, to a comma or a JOIN.
        while (i < b && S[i].text !== ',' && S[i].kw !== 'join') { i = next(i, b); }
        if (i < b) { i++; }
      }
      return sources;
    };

    /** The columns a source offers; a self-reference ends at once with none. @param {SqlSource} source @param {number} depth @returns {SqlColumn[]} */
    const sourceColumns = (source, depth) => {
      if (source.cols) { return source.cols; }
      source.cols = [];
      /** @type {SqlColumn[]} */
      let base = [];
      if (source.table) {
        base = source.table.columns.map((/** @type {any} */ c) => ({ name: c.name, sql: c.sql, type: c.type }));
      } else if (source.cte) {
        base = cteColumns(source.cte, depth);
      } else if (source.range) {
        base = outputColumns(source.range[0], source.range[1], source.env, depth + 1);
      }
      source.cols = source.explicit ? source.explicit.concat(base.slice(source.explicit.length)) : base;
      return source.cols;
    };
    /** @param {SqlCte} cte @param {number} depth @returns {SqlColumn[]} */
    const cteColumns = (cte, depth) => {
      if (cte.resolved) { return cte.resolved; }
      cte.resolved = [];
      const body = cte.cols || outputColumns(cte.a, cte.b, cte.env, depth + 1);
      cte.resolved = body;
      return body;
    };
    /** The name a select item gives its column, or undefined when only DuckDB could say. @param {number} ia @param {number} ib */
    const selectItemColumn = (ia, ib) => {
      const len = ib - ia;
      const last = S[ib - 1];
      const prev = len >= 2 ? S[ib - 2] : undefined;
      if (len >= 3 && prev && prev.kw === 'as') {
        if (isNameToken(last)) { return { name: last.name, sql: last.text }; }
        if (last.kind === 'string' && !last.open) {
          const name = last.text.slice(1, -1).replace(/''/g, "'");
          return { name, sql: `"${name.replace(/"/g, '""')}"` };
        }
        return undefined;
      }
      if (isNameToken(last) && !NOT_A_NAME.has(last.kw)) {
        if (len === 1) { return { name: last.name, sql: last.text }; }
        // A dotted chain `t.col` / `s.t.col`: the column is the last part.
        let chain = len % 2 === 1;
        for (let i = ia; chain && i < ib; i++) { chain = (i - ia) % 2 === 0 ? isNameToken(S[i]) : S[i].text === '.'; }
        if (chain) { return { name: last.name, sql: last.text }; }
        // `expr alias`: the token before ends a value.
        if (prev && !(INTERVAL_UNITS.has(last.kw) && (prev.kind === 'string' || prev.kind === 'number'))) {
          const endsValue = prev.kind === 'number' || prev.kind === 'string' || prev.kind === 'quoted' || prev.text === ')' || prev.text === ']' ||
            (prev.kind === 'word' && !SQL_KEYWORDS.has(prev.kw));
          if (endsValue) { return { name: last.name, sql: last.text }; }
        }
      }
      return undefined;
    };
    /** `*` or `t.*` (with EXCLUDE/REPLACE) as the columns it stands for; undefined when the item is not a star. @param {number} ia @param {number} ib @param {SqlSource[]} sources @param {number} depth */
    const starColumns = (ia, ib, sources, depth) => {
      let star = -1;
      for (let i = ia; i < ib; i++) {
        const t = S[i];
        if (t.kind === 'operator' && t.text === '*' && (i === ia || S[i - 1].text === '.')) { star = i; break; }
        // Before the star only a dotted name may stand: `t.*`, not `a * b`.
        if ((i - ia) % 2 === 0 ? !isNameToken(t) : t.text !== '.') { return undefined; }
      }
      if (star < 0) { return undefined; }
      const qualifier = star - 2 >= ia && S[star - 1].text === '.' ? S[star - 2].key : undefined;
      const excluded = new Set();
      let renamed = false;
      for (let j = star + 1; j < ib; ) {
        const kw = S[j].kw;
        if (kw === 'exclude') {
          j++;
          if (j < ib && S[j].text === '(') {
            for (const c of listNames(j + 1, Math.min(match[j], ib))) { excluded.add(c.name.toLowerCase()); }
            j = Math.min(match[j] + 1, ib);
          } else if (j < ib && isNameToken(S[j])) {
            excluded.add(S[j].key); j++;
          }
        } else if (kw === 'replace') {
          // The replaced columns keep their names.
          j++;
          if (j < ib && S[j].text === '(') { j = Math.min(match[j] + 1, ib); }
        } else {
          if (kw === 'rename') { renamed = true; }
          break;
        }
      }
      if (renamed) { return []; }
      /** @type {SqlColumn[]} */
      const cols = [];
      for (const source of sources) {
        if (qualifier !== undefined && source.key !== qualifier) { continue; }
        for (const c of sourceColumns(source, depth)) { if (!excluded.has(c.name.toLowerCase())) { cols.push(c); } }
      }
      return cols;
    };
    /** The columns a query body produces: the first branch's select list. @param {number} a @param {number} b @param {SqlCte[]} env @param {number} depth @returns {SqlColumn[]} */
    const outputColumns = (a, b, env, depth) => {
      if (depth > MAX_COLUMN_DEPTH) { return []; }
      const body = analyzeBody(a, b, env);
      const range = body.branches[0];
      const branch = parseBranch(range[0], range[1]);
      const sources = parseSources(branch, body.envAll);
      if (!branch.hasSelect) {
        // FROM-first: every column of what it reads.
        /** @type {SqlColumn[]} */
        const cols = [];
        for (const source of sources) { cols.push(...sourceColumns(source, depth)); }
        return cols;
      }
      /** @type {SqlColumn[]} */
      const cols = [];
      for (const [ia, ib] of splitCommas(branch.selA, branch.selB)) {
        if (ib <= ia) { continue; }
        const star = starColumns(ia, ib, sources, depth);
        if (star) { cols.push(...star); continue; }
        const column = selectItemColumn(ia, ib);
        if (column) { cols.push(column); }
      }
      return cols;
    };

    // ── Where the caret is: the queries around it, innermost last ──
    /** @type {number[]} */
    const open = [];
    for (let i = 0; i < ci; i++) {
      if (isOpener(i)) {
        open.push(i);
      } else if (match[i] !== undefined && match[i] < i) {
        while (open.length > 0 && open[open.length - 1] >= match[i]) { open.pop(); }
      }
    }
    const chain = open.filter((i) => S[i].text === '(' && startsQuery(i + 1));
    const pickBranch = (/** @type {ReturnType<typeof analyzeBody>} */ body, /** @type {number} */ idx) =>
      body.branches.find(([a, b]) => idx >= a && idx <= b) || body.branches[body.branches.length - 1];
    /** @param {ReturnType<typeof analyzeBody>} body @param {[number, number]} range */
    const makeLevel = (body, range) => {
      const branch = parseBranch(range[0], range[1]);
      return { body, branch, sources: parseSources(branch, body.envAll) };
    };
    /** @type {Array<ReturnType<typeof makeLevel>>} */
    const levels = [];
    {
      let a = 0;
      let b = n;
      /** @type {SqlCte[]} */
      let env = [];
      for (const g of chain) {
        const body = analyzeBody(a, b, env);
        levels.push(makeLevel(body, pickBranch(body, g)));
        const cte = body.ctes.find((c) => c.open === g);
        env = cte ? cte.env : body.envAll;
        a = g + 1;
        b = Math.min(match[g], n);
      }
      const body = analyzeBody(a, b, env);
      levels.push(makeLevel(body, pickBranch(body, ci)));
    }
    const inner = levels[levels.length - 1];
    const sourcesInScope = levels.slice().reverse().flatMap((level) => level.sources);

    // ── What kind of name is wanted ──
    const k = ci - 1;
    const prev = k >= 0 ? S[k] : undefined;
    const atBranchLevel = open.length === 0 || open[open.length - 1] < inner.branch.a;
    const inFromList = (/** @type {number} */ i) =>
      atBranchLevel && inner.branch.fromIdx >= 0 && i >= inner.branch.fromA && i < inner.branch.fromB;
    let context;
    if (!prev) {
      context = 'keyword';
    } else if (prev.text === '.' && prev.kind === 'punct') {
      context = 'qualified';
    } else if (prev.kw === 'as') {
      return null;
    } else if (prev.kw === 'join' || prev.kw === 'into' || prev.kw === 'describe' || prev.kw === 'summarize' || prev.kw === 'update') {
      context = 'table';
    } else if (prev.kw === 'from' && k === inner.branch.fromIdx) {
      context = 'table';
    } else if (prev.text === ',' && inFromList(k)) {
      context = 'table';
    } else if (
      prev.kind === 'number' || prev.kind === 'string' || prev.kind === 'quoted' || prev.text === ')' || prev.text === ']' ||
      (prev.kind === 'word' && !SQL_KEYWORDS.has(prev.kw))
    ) {
      context = 'keyword'; // a value ended here: an alias, or the next clause
    } else {
      context = 'expression';
    }

    // ── Candidates ──
    /** @type {SqlSuggestion[]} */
    const items = [];
    const quotedWord = !!word && word.kind === 'quoted';
    const upperCase = (() => {
      if (prefix !== '') { return prefix === prefix.toUpperCase() && prefix !== prefix.toLowerCase(); }
      for (let i = k; i >= 0; i--) { if (S[i].kw !== '' && SQL_KEYWORDS.has(S[i].kw)) { return S[i].text !== S[i].kw; } }
      return true;
    })();
    const addKeywords = () => {
      for (const keyword of catalog.keywords) {
        const spelled = upperCase ? keyword.toUpperCase() : keyword.toLowerCase();
        items.push({ label: spelled, insert: spelled, kind: 'keyword', detail: '' });
      }
    };
    const addColumns = (/** @type {SqlSource[]} */ sources, /** @type {boolean} */ withSource) => {
      for (const source of sources) {
        const extra = source.kind === 'cte' ? 'cte' : source.kind === 'subquery' ? 'subquery' : '';
        for (const c of sourceColumns(source, 0)) {
          const parts = withSource ? [source.label, c.type || extra].filter((x) => x) : [c.type || ''].filter((x) => x);
          items.push({ label: c.name, insert: c.sql, kind: 'column', detail: parts.join(' · ') });
        }
      }
    };
    const addTables = (/** @type {boolean} */ qualify) => {
      const seen = new Set();
      for (const cte of [...inner.body.envAll].reverse()) {
        if (seen.has(cte.key)) { continue; }
        seen.add(cte.key);
        items.push({ label: cte.name, insert: cte.sql, kind: 'cte', detail: '' });
      }
      for (const t of catalog.tables) {
        const main = t.schema === 'main';
        items.push({
          label: main || !qualify ? t.name : `${t.schema}.${t.name}`,
          insert: main || !qualify ? t.sql : `${t.schemaSql}.${t.sql}`,
          kind: t.type,
          detail: '',
        });
      }
      for (const schema of catalog.index.bySchema.values()) {
        items.push({ label: schema.name, insert: `${schema.sql}.`, kind: 'schema', detail: '' });
      }
      for (const name of catalog.tableFunctions) { items.push({ label: name, insert: name, kind: 'function', detail: '' }); }
    };
    let rank;
    if (context === 'keyword') {
      rank = { keyword: 0 };
      addKeywords();
    } else if (context === 'table') {
      rank = { cte: 0, table: 1, view: 1, schema: 2, function: 3 };
      addTables(true);
    } else if (context === 'qualified') {
      rank = { column: 0, table: 0, view: 0 };
      /** @type {SqlSigToken[]} */
      const parts = [];
      for (let j = k; j >= 1 && S[j].text === '.' && isNameToken(S[j - 1]); j -= 2) { parts.unshift(S[j - 1]); }
      if (parts.length === 0) { return null; }
      const last = parts[parts.length - 1];
      const source = parts.length === 1 ? sourcesInScope.find((s) => s.key === last.key) : undefined;
      const schema = parts.length === 1 ? catalog.index.bySchema.get(last.key) : undefined;
      const table = source || schema ? undefined : lookupTable(parts);
      if (source) {
        addColumns([source], false);
      } else if (schema) {
        for (const t of schema.tables.values()) { items.push({ label: t.name, insert: t.sql, kind: t.type, detail: '' }); }
      } else if (table) {
        for (const c of table.columns) { items.push({ label: c.name, insert: c.sql, kind: 'column', detail: c.type }); }
      }
    } else {
      rank = { column: 0, function: 1, keyword: 2 };
      addColumns(sourcesInScope, true);
      for (const name of catalog.functions) { items.push({ label: name, insert: name, kind: 'function', detail: '' }); }
      addKeywords();
    }

    // ── Filter and order ──
    const p = prefix.toLowerCase();
    /** @type {Array<{ group: number, rank: number, index: number, item: SqlSuggestion }>} */
    const scored = [];
    const seen = new Set();
    for (const item of items) {
      if (quotedWord && (item.kind === 'keyword' || item.kind === 'function')) { continue; }
      const group = suggestMatchGroup(item.label, p);
      if (group < 0) { continue; }
      const id = `${item.kind}\u0000${item.label}\u0000${item.detail}`;
      if (seen.has(id)) { continue; }
      seen.add(id);
      scored.push({ group, rank: rank[item.kind] === undefined ? 9 : rank[item.kind], index: scored.length, item });
    }
    scored.sort((x, y) =>
      x.group - y.group || x.rank - y.rank ||
      (p === '' ? x.index - y.index : x.item.label.length - y.item.label.length || (x.item.label < y.item.label ? -1 : x.item.label > y.item.label ? 1 : 0))
    );
    return { start, end, prefix, items: scored.slice(0, MAX_SUGGESTIONS).map((s) => s.item) };
  }

  // ── The popup ──

  const completion = {
    /** The host's catalog, once it has answered. @type {SqlCatalogView | undefined} */
    catalog: undefined,
    /** The host could not give it (shown in the popup; asked again by the first popup after `retryAt`). @type {string | undefined} */
    catalogError: undefined,
    requested: false,
    /** Until when (a `Date.now()`) a failed request is not repeated. */
    retryAt: 0,
    seqCounter: 0,
    /** The `get-catalog` seq in flight; a reply with another number is not applied. @type {number | undefined} */
    pendingSeq: undefined,
    open: false,
    /** @type {SqlSuggestion[]} */ items: [],
    active: -1,
    /** What an accepted suggestion replaces. */
    start: 0,
    end: 0,
    /** An accepted suggestion is being typed into the box: its input event is not the user's typing. */
    accepting: false,
    /** @type {HTMLElement | undefined} */ popup: undefined,
    /** @type {HTMLElement | undefined} */ list: undefined,
    /** @type {HTMLElement | undefined} */ mirror: undefined,
  };

  /** Forgets the host's catalog (the database was swapped by a reload): the next popup asks again. */
  function resetCompletionCatalog() {
    completion.catalog = undefined;
    completion.catalogError = undefined;
    completion.requested = false;
    completion.retryAt = 0;
    completion.pendingSeq = undefined;
  }

  function ensureCatalog() {
    if (completion.catalog || completion.requested) { return; }
    // A host that just failed (a file DuckDB cannot read) is not asked again for every keystroke.
    if (completion.catalogError !== undefined && Date.now() < completion.retryAt) { return; }
    completion.requested = true;
    completion.catalogError = undefined;
    completion.pendingSeq = ++completion.seqCounter;
    vscode.postMessage({ type: 'get-catalog', seq: completion.pendingSeq });
  }

  /** @param {{ seq: number, catalog?: any, error?: string }} payload */
  function handleCatalogData(payload) {
    if (!payload || payload.seq !== completion.pendingSeq) { return; }
    completion.pendingSeq = undefined;
    if (payload.catalog) {
      completion.catalog = viewOfCatalog(payload.catalog);
      completion.catalogError = undefined;
    } else {
      completion.requested = false;
      completion.retryAt = Date.now() + CATALOG_RETRY_MS;
      completion.catalogError = typeof payload.error === 'string' && payload.error !== '' ? payload.error : 'unavailable';
    }
    if (completion.open) { refreshCompletion(false); }
  }

  function closeSuggest() {
    const input = query.input;
    completion.open = false;
    completion.items = [];
    completion.active = -1;
    if (completion.popup) { completion.popup.hidden = true; }
    if (completion.list) { completion.list.textContent = ''; }
    if (input) {
      input.removeAttribute('aria-controls');
      input.removeAttribute('aria-activedescendant');
    }
  }

  /** Builds the popup and its measuring copy of the box inside `editor`. @param {HTMLElement} editor */
  function buildSuggestPopup(editor) {
    const popup = el('div', { class: 'query-suggest' });
    popup.hidden = true;
    const list = el('ul', { class: 'query-suggest-list', role: 'listbox', id: SUGGEST_LIST_ID, 'aria-label': 'Suggestions' });
    popup.appendChild(list);
    // Keep the box focused while the mouse picks.
    popup.addEventListener('mousedown', (event) => event.preventDefault());
    // Lays the text before the word out exactly as the box does (it shares its CSS rule), so the
    // position of the marker at the end is where the caret is.
    const mirror = el('pre', { class: 'query-mirror', 'aria-hidden': 'true' });
    editor.appendChild(mirror);
    editor.appendChild(popup);
    completion.popup = popup;
    completion.list = list;
    completion.mirror = mirror;
    completion.open = false;
    completion.items = [];
    completion.active = -1;
  }

  /** @param {number} index @param {boolean} scroll */
  function setSuggestActive(index, scroll) {
    const list = completion.list;
    const input = query.input;
    if (!list || completion.items.length === 0) { return; }
    const options = list.querySelectorAll('.query-suggest-option');
    const count = options.length;
    const next = ((index % count) + count) % count;
    if (completion.active >= 0 && options[completion.active]) { options[completion.active].classList.remove('active'); options[completion.active].setAttribute('aria-selected', 'false'); }
    completion.active = next;
    const option = /** @type {HTMLElement} */ (options[next]);
    option.classList.add('active');
    option.setAttribute('aria-selected', 'true');
    if (input) { input.setAttribute('aria-activedescendant', option.id); }
    if (scroll && typeof option.scrollIntoView === 'function') { option.scrollIntoView({ block: 'nearest' }); }
  }

  /** Puts the popup under the start of the word being completed (above the line near the window's bottom). */
  function positionSuggest() {
    const input = query.input;
    const popup = completion.popup;
    const mirror = completion.mirror;
    if (!input || !popup || !mirror || popup.hidden) { return; }
    mirror.textContent = input.value.slice(0, completion.start);
    const marker = el('span');
    marker.textContent = '\u200b';
    mirror.appendChild(marker);
    const lineHeight = parseFloat(window.getComputedStyle(input).lineHeight) || 20;
    let left = marker.offsetLeft - input.scrollLeft;
    let top = marker.offsetTop - input.scrollTop + lineHeight;
    const editor = /** @type {HTMLElement} */ (popup.parentElement);
    left = Math.max(0, Math.min(left, editor.clientWidth - popup.offsetWidth));
    const room = window.innerHeight - editor.getBoundingClientRect().top - top;
    if (popup.offsetHeight > room && top - lineHeight > popup.offsetHeight) { top -= lineHeight + popup.offsetHeight; }
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;
  }

  /** Draws the options (and the "loading" or "unavailable" line) and shows the popup. @param {boolean} loading */
  function paintSuggest(loading) {
    const list = completion.list;
    const popup = completion.popup;
    const input = query.input;
    if (!list || !popup || !input) { return; }
    list.textContent = '';
    const prefix = input.value.slice(completion.start, input.selectionStart === null ? completion.end : input.selectionStart).replace(/^"/, '').toLowerCase();
    completion.items.forEach((item, i) => {
      const option = el('li', { class: 'query-suggest-option', role: 'option', id: `${SUGGEST_LIST_ID}-${i}`, 'aria-selected': 'false' });
      const kind = el('span', { class: `suggest-kind suggest-kind-${item.kind}` });
      kind.textContent = SUGGEST_KIND_LABELS[/** @type {keyof typeof SUGGEST_KIND_LABELS} */ (item.kind)] || item.kind;
      const name = el('span', { class: 'suggest-name' });
      appendHighlighted(name, item.label, prefix);
      option.appendChild(kind);
      option.appendChild(name);
      if (item.detail !== '') {
        const detail = el('span', { class: 'suggest-detail' });
        detail.textContent = item.detail;
        option.appendChild(detail);
      }
      option.addEventListener('mousemove', () => { if (completion.active !== i) { setSuggestActive(i, false); } });
      option.addEventListener('click', () => acceptSuggestion(i));
      list.appendChild(option);
    });
    const truncated = !!completion.catalog && completion.catalog.truncated;
    const note = loading
      ? 'Loading names…'
      : completion.catalogError ? 'Table and column names are not available' : truncated ? 'Some columns are not listed (too many)' : '';
    if (note !== '') {
      const status = el('li', { class: 'query-suggest-status', role: 'presentation' });
      status.textContent = note;
      if (!loading && completion.catalogError) { status.title = completion.catalogError; }
      list.appendChild(status);
    }
    completion.active = -1;
    popup.hidden = false;
    input.setAttribute('aria-controls', SUGGEST_LIST_ID);
    input.removeAttribute('aria-activedescendant');
    if (completion.items.length > 0) { setSuggestActive(0, true); }
    positionSuggest();
  }

  /**
   * Works out what to offer at the caret and shows, updates or closes the popup. The first time it would
   * show, it asks the host for the catalog and shows what the text itself gives (and the keywords) meanwhile.
   * @param {boolean} explicit Ctrl+Space: also opens it for a long text (typing does not)
   */
  function refreshCompletion(explicit) {
    const input = query.input;
    if (!input || !completion.popup) { return; }
    const text = input.value;
    if (input.selectionStart !== input.selectionEnd || (!explicit && text.length > SQL_SYNC_HIGHLIGHT_LIMIT)) {
      closeSuggest();
      return;
    }
    const found = analyzeSqlCompletion(text, input.selectionStart === null ? text.length : input.selectionStart, completion.catalog || FALLBACK_CATALOG);
    if (!found) {
      closeSuggest();
      return;
    }
    if (!completion.open) { ensureCatalog(); }
    const loading = !completion.catalog && !completion.catalogError;
    const best = found.items[0];
    // Typed out in full already: nothing left to complete, and Enter stays a newline.
    const typedOut = !!best && found.prefix !== '' && best.label.toLowerCase() === found.prefix.toLowerCase();
    if (typedOut || (found.items.length === 0 && !loading)) {
      closeSuggest();
      return;
    }
    if (openPicker) { openPicker.close(false); }
    closeCard(false);
    completion.start = found.start;
    completion.end = found.end;
    completion.items = found.items;
    completion.open = true;
    paintSuggest(loading);
  }

  /** @param {number} index */
  function acceptSuggestion(index) {
    const input = query.input;
    const item = completion.items[index];
    if (!input || !item) { return; }
    const { start, end } = completion;
    let text = item.insert;
    if (item.kind === 'function' && input.value[end] !== '(') { text += '('; }
    closeSuggest();
    replaceInBox(input, start, end, text);
    // A schema's dot goes straight on to its tables.
    if (item.kind === 'schema') { refreshCompletion(true); }
  }

  /**
   * Types `text` over [start, end) of the box the way the user would, so the browser's own undo keeps
   * working (execCommand); a host without it sets the text directly.
   * @param {HTMLTextAreaElement} input @param {number} start @param {number} end @param {string} text
   */
  function replaceInBox(input, start, end, text) {
    completion.accepting = true;
    try {
      input.focus();
      input.setSelectionRange(start, end);
      const before = input.value;
      let done = false;
      if (typeof document.execCommand === 'function') {
        try { done = document.execCommand('insertText', false, text) && input.value !== before; } catch { done = false; }
      }
      if (!done) {
        input.setRangeText(text, start, end, 'end');
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      }
    } finally {
      completion.accepting = false;
    }
  }

  /**
   * The keys of the popup. Returns true when the key was taken. A taken key also stops here
   * (`stopPropagation`): the webview page forwards unhandled keys to VS Code.
   * @param {KeyboardEvent} event
   */
  function handleSuggestKey(event) {
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key === ' ' || event.code === 'Space')) {
      event.preventDefault();
      event.stopPropagation();
      refreshCompletion(true);
      return true;
    }
    if (!completion.open) { return false; }
    const taken = () => { event.preventDefault(); event.stopPropagation(); return true; };
    const hasItems = completion.items.length > 0;
    switch (event.key) {
      case 'ArrowDown': if (plain && hasItems) { setSuggestActive(completion.active + 1, true); return taken(); } break;
      case 'ArrowUp': if (plain && hasItems) { setSuggestActive(completion.active - 1, true); return taken(); } break;
      case 'PageDown': if (plain && hasItems) { setSuggestActive(Math.min(completion.active + 8, completion.items.length - 1), true); return taken(); } break;
      case 'PageUp': if (plain && hasItems) { setSuggestActive(Math.max(completion.active - 8, 0), true); return taken(); } break;
      case 'Enter':
      case 'Tab':
        if (plain && !event.shiftKey && hasItems && completion.active >= 0) { acceptSuggestion(completion.active); return taken(); }
        closeSuggest();
        break;
      case 'Escape': closeSuggest(); return taken();
      case 'ArrowLeft': case 'ArrowRight': case 'Home': case 'End': closeSuggest(); break;
      default: break;
    }
    return false;
  }

  /** The box's `input` event: typing an identifier character or a dot opens or updates the popup. @param {InputEvent} event */
  function onQueryInput(event) {
    if (completion.accepting) { return; }
    const data = event.data;
    if (event.isComposing) {
      closeSuggest();
    } else if (event.inputType === 'insertText' && typeof data === 'string' && data.length === 1 && /[\p{L}\p{N}_$.]/u.test(data)) {
      refreshCompletion(false);
    } else if (completion.open && (event.inputType === 'deleteContentBackward' || event.inputType === 'deleteContentForward')) {
      refreshCompletion(false);
    } else {
      closeSuggest();
    }
  }

  // ── SQL box ───────────────────────────────────────────────────────────

  /** The toolbar button that opens and closes the query panel. */
  function renderSqlToggle() {
    const button = el('button', {
      type: 'button',
      class: 'toolbar-button sql-toggle',
      'aria-expanded': String(query.panelOpen),
      'aria-controls': 'query-panel',
      title: 'Run a read-only SQL query',
    });
    button.textContent = 'SQL';
    button.addEventListener('click', () => setPanelOpen(!query.panelOpen));
    query.toggleButton = button;
    return button;
  }

  /**
   * Opens or closes the panel without rebuilding the page (the table's filters and scroll are
   * untouched). Opening puts the cursor in the box; closing hands focus back to the button.
   * @param {boolean} open
   */
  function setPanelOpen(open) {
    // The diagram and the SQL box take the grid's place by turns.
    if (open && erd.open) { setErdOpen(false); }
    query.panelOpen = open;
    if (query.toggleButton) { query.toggleButton.setAttribute('aria-expanded', String(open)); }
    if (query.panel) { query.panel.hidden = !open; }
    // (The untouched box already holds the shown table's suggestion: every payload refreshes it.)
    const input = query.input;
    if (open && input) {
      input.focus();
    } else if (!open && query.toggleButton && document.activeElement && query.panel && query.panel.contains(document.activeElement)) {
      query.toggleButton.focus();
    }
  }

  /**
   * Nothing of the last query is relevant any more (the table changed under it, or the host
   * can no longer query): no result, nothing to re-run, nothing in flight. A run still going is
   * cancelled, so it stops holding the connection that the next table, statistics and filters use.
   */
  function forgetQueryResult() {
    if (query.running) {
      if (query.runSeq !== undefined) { vscode.postMessage({ type: 'cancel-query', seq: query.runSeq }); }
      query.seqCounter++; // the answer of the run in flight is no longer wanted
    }
    query.result = undefined;
    query.runSql = undefined;
    query.pendingSql = undefined;
    query.runSeq = undefined;
    query.running = false;
    clearStallTimer();
    query.message = undefined;
    query.rerun = false;
    query.refreshRun = false;
    query.savedTableState = undefined;
  }

  /**
   * What an auto-refresh must not take from someone typing a query: the box's focus, caret and scroll.
   */
  function captureQueryUiState() {
    const input = query.input;
    if (!input || !input.isConnected) { return undefined; }
    return {
      focused: document.activeElement === input,
      start: input.selectionStart,
      end: input.selectionEnd,
      inputTop: input.scrollTop,
    };
  }

  /** @param {NonNullable<ReturnType<typeof captureQueryUiState>>} state */
  function restoreQueryUiState(state) {
    const input = query.input;
    if (!input) { return; }
    input.scrollTop = state.inputTop;
    if (state.focused) {
      input.focus();
      if (state.start !== null && state.end !== null) { input.setSelectionRange(state.start, state.end); }
    }
  }

  /** The query panel: the box with its highlight layer, the Run button and the status/message lines. */
  function renderQueryPanel() {
    const panel = el('div', { class: 'query-panel', id: 'query-panel' });
    panel.hidden = !query.panelOpen;
    const input = /** @type {HTMLTextAreaElement} */ (el('textarea', {
      class: 'query-input',
      'aria-label': 'SQL query',
      rows: '6',
      // No soft wrapping: a wrapped line breaks where the box's width says, and the coloured
      // layer underneath has none of the box's scrollbars, so the two would break differently.
      wrap: 'off',
      maxlength: String(MAX_QUERY_LENGTH),
      spellcheck: 'false',
      autocomplete: 'off',
      // The suggestion popup (`completion`): a list of options, one of them active while it is open.
      'aria-autocomplete': 'list',
      'aria-haspopup': 'listbox',
      placeholder: 'SELECT … (read-only: SELECT, WITH, FROM, SHOW, DESCRIBE, SUMMARIZE, PIVOT, EXPLAIN)',
    }));
    input.value = query.text;
    query.input = input;
    // The coloured copy of the text, drawn under the (transparent-text) box. It is not for
    // assistive technology or the mouse: the textarea is the real control.
    const layer = el('pre', { class: 'query-highlight', 'aria-hidden': 'true' });
    paintSqlHighlight(layer, input.value);
    let highlightFrame = 0;
    const highlight = () => {
      if (input.value.length <= SQL_SYNC_HIGHLIGHT_LIMIT) {
        paintSqlHighlight(layer, input.value);
      } else if (!highlightFrame) {
        highlightFrame = window.requestAnimationFrame
          ? window.requestAnimationFrame(() => { highlightFrame = 0; paintSqlHighlight(layer, input.value); })
          : window.setTimeout(() => { highlightFrame = 0; paintSqlHighlight(layer, input.value); }, 0);
      }
      layer.scrollTop = input.scrollTop;
      layer.scrollLeft = input.scrollLeft;
    };
    const bar = el('div', { class: 'query-bar' });
    const run = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'query-run' }));
    run.textContent = 'Run';
    const modifier = /mac/i.test(window.navigator.platform || '') ? '⌘' : 'Ctrl';
    run.title = `Run the query (${modifier}+Enter)`;
    const hint = el('span', { class: 'query-hint' });
    hint.textContent = `${modifier}+Enter to run · read-only`;
    const status = el('span', { class: 'query-status', role: 'status' });
    const sync = () => { run.disabled = input.value.trim() === ''; };
    sync();
    input.addEventListener('input', (event) => {
      query.text = input.value; query.textEdited = true; sync(); highlight();
      onQueryInput(/** @type {InputEvent} */ (event));
    });
    input.addEventListener('scroll', () => {
      layer.scrollTop = input.scrollTop;
      layer.scrollLeft = input.scrollLeft;
      positionSuggest();
    });
    input.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        closeSuggest();
        event.preventDefault();
        runQuery(input.value);
        return;
      }
      // The other keys, while an IME composition is open, belong to the IME.
      if (event.isComposing) { return; }
      handleSuggestKey(event);
    });
    // The caret moved by mouse, or focus left: what was offered is about somewhere else.
    input.addEventListener('mousedown', closeSuggest);
    input.addEventListener('blur', closeSuggest);
    run.addEventListener('click', () => runQuery(input.value));
    // Only while a run is in flight: stops it (the host interrupts DuckDB) and stops waiting for it.
    const cancel = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'query-cancel' }));
    cancel.textContent = 'Cancel';
    cancel.title = 'Stop the running query';
    cancel.hidden = !query.running;
    cancel.addEventListener('click', cancelRun);
    bar.appendChild(run);
    bar.appendChild(cancel);
    bar.appendChild(hint);
    bar.appendChild(status);
    const editor = el('div', { class: 'query-editor' });
    editor.appendChild(layer);
    editor.appendChild(input);
    buildSuggestPopup(editor);
    panel.appendChild(editor);
    panel.appendChild(bar);
    if (query.note) {
      const note = el('p', { class: 'query-note' });
      note.textContent = query.note;
      panel.appendChild(note);
    }
    // An error or a note about the last run, under the box. Never replaces the grid.
    const message = el('p', { class: 'query-message', role: 'status' });
    message.hidden = true;
    panel.appendChild(message);
    layer.scrollTop = input.scrollTop;
    layer.scrollLeft = input.scrollLeft;
    query.panel = panel;
    query.statusEl = status;
    query.messageEl = message;
    query.cancelButton = cancel;
    paintQueryMessage();
    return panel;
  }

  /** @param {string} text @param {boolean} isError */
  function setQueryStatus(text, isError) {
    if (!query.statusEl) { return; }
    query.statusEl.textContent = text;
    query.statusEl.classList.toggle('error', isError);
  }

  /** Draws `query.message` (the last run's error or note) under the box. */
  function paintQueryMessage() {
    const node = query.messageEl;
    if (!node) { return; }
    const message = query.message;
    node.hidden = message === undefined;
    node.textContent = message ? message.text : '';
    node.classList.toggle('error', !!message && message.isError);
    node.setAttribute('role', message && message.isError ? 'alert' : 'status');
  }

  /**
   * Sends `sql` to the host. The previous result (or the table) stays on screen until the answer replaces it.
   * @param {string} sql
   * @param {{ refresh?: boolean }=} options `refresh`: a refresh's re-run, whose answer keeps the result's filters and scroll
   */
  function runQuery(sql, options) {
    if (sql.trim() === '') { return; }
    query.pendingSql = sql;
    query.running = true;
    query.rerun = false;
    query.refreshRun = !!(options && options.refresh);
    query.runSeq = ++query.seqCounter;
    armStallTimer();
    paintRunState();
    vscode.postMessage({ type: 'run-query', seq: query.runSeq, sql });
  }

  /**
   * Shows whether a run is in flight: the Cancel button, and "Running…" (or, after a long wait,
   * that no answer came yet). The status once a run ends is set by whoever ended it. If Cancel
   * had focus when the run ended, focus goes back to the box rather than being lost with it.
   */
  function paintRunState() {
    const cancel = query.cancelButton;
    if (cancel) {
      const hadFocus = document.activeElement === cancel;
      cancel.hidden = !query.running;
      if (hadFocus && !query.running && query.input) { query.input.focus(); }
    }
    if (query.running) {
      setQueryStatus(
        query.stalled ? `Still running — no answer after ${QUERY_STALL_NOTICE_MS / 1000} s` : 'Running…',
        false
      );
    }
  }

  function armStallTimer() {
    clearStallTimer();
    const seq = query.runSeq;
    query.stallTimer = window.setTimeout(() => {
      query.stallTimer = undefined;
      if (query.running && query.runSeq === seq) {
        query.stalled = true;
        paintRunState();
      }
    }, QUERY_STALL_NOTICE_MS);
  }

  function clearStallTimer() {
    if (query.stallTimer !== undefined) {
      window.clearTimeout(query.stallTimer);
      query.stallTimer = undefined;
    }
    query.stalled = false;
  }

  /**
   * The Cancel button: tells the host to stop the run and stops waiting for it right away (a host
   * that never answers cannot keep the box busy). What is on screen, the table or the previous
   * result, stays as it is. The run's own result table is closed too: a run whose rows were already
   * read when the cancel arrived still finishes on the host, and its table would otherwise stay.
   */
  function cancelRun() {
    if (!query.running) { return; }
    if (query.runSeq !== undefined) {
      vscode.postMessage({ type: 'cancel-query', seq: query.runSeq });
      vscode.postMessage({ type: 'close-result', seq: query.runSeq });
    }
    query.seqCounter++; // its answer, if one still comes, is not applied
    query.running = false;
    query.runSeq = undefined;
    query.pendingSql = undefined;
    query.rerun = false;
    query.refreshRun = false;
    clearStallTimer();
    setQueryStatus('Cancelled', false);
    paintRunState();
  }

  /** The `Result of query ✕` strip above a result: ✕ goes back to the table. */
  function renderResultChip() {
    const chip = el('div', { class: 'result-chip' });
    const label = el('span', { class: 'result-chip-label' });
    label.textContent = 'Result of query';
    const close = el('button', {
      type: 'button',
      class: 'toolbar-button result-chip-close',
      'aria-label': 'Close the result and go back to the table',
      title: 'Close the result and go back to the table',
    });
    close.textContent = '✕';
    close.addEventListener('click', closeResult);
    chip.appendChild(label);
    chip.appendChild(close);
    return chip;
  }

  /**
   * Draws the result (chip + the usual table view) into the grid area, in place of the table.
   * @param {ReturnType<typeof captureReloadState>=} restoring filters and scroll to put back (a refresh's re-run)
   */
  function drawResult(restoring) {
    const area = query.area;
    const result = query.result;
    if (!area || !area.isConnected || !result) { return; }
    area.textContent = '';
    area.appendChild(renderResultChip());
    renderTable(result.data, undefined, undefined, {
      host: area,
      result: { truncated: result.truncated, seq: result.seq, capped: result.capped },
      deferStats: !!restoring,
    });
    if (restoring) {
      restoreReloadState(restoring);
      requestStats();
    }
  }

  /**
   * Back to the table: drops the result (and tells the host, which drops the table it kept for it,
   * and the one a run still in flight will make) and redraws the table with the filters and scroll
   * it had. A run still in flight is cancelled and forgotten, so its answer cannot bring the result back.
   */
  function closeResult() {
    const shown = query.result;
    const inFlight = query.running ? query.runSeq : undefined;
    const saved = query.savedTableState;
    if (shown && shown.seq !== undefined) { vscode.postMessage({ type: 'close-result', seq: shown.seq }); }
    if (inFlight !== undefined) { vscode.postMessage({ type: 'close-result', seq: inFlight }); }
    forgetQueryResult();
    query.seqCounter++;
    setQueryStatus('', false);
    paintRunState();
    paintQueryMessage();
    // With only a run in flight the table is still on screen: nothing to redraw (it would reset its filters).
    const area = query.area;
    if (shown && area && area.isConnected && query.drawTable) {
      area.textContent = '';
      query.drawTable(saved);
      if (currentView) { currentView.wrapper.focus(); }
    }
  }

  /** `query-data` from the host; a reply that a newer run overtook is dropped. @param {import('../../src/queryMessage').QueryPayload | undefined} payload */
  function handleQueryData(payload) {
    if (!payload || payload.seq !== query.seqCounter || !query.running) { return; }
    query.running = false;
    query.runSeq = undefined;
    clearStallTimer();
    // A refresh's re-run puts back what the user had done to the result (read now, from the live view).
    const restore = query.refreshRun && query.result && currentView && currentView.isResult ? captureReloadState() : undefined;
    query.refreshRun = false;
    if (payload.cancelled === true) {
      // The host stopped it (e.g. the tab is closing): not a failure, and nothing to re-run.
      query.rerun = false;
      setQueryStatus('Cancelled', false);
      paintRunState();
      return;
    }
    if (typeof payload.error === 'string') {
      query.message = { text: payload.error, isError: true };
      setQueryStatus('Failed', true);
    } else if (payload.data && Array.isArray(payload.data.headers) && Array.isArray(payload.data.rows)) {
      const elapsedMs = typeof payload.elapsedMs === 'number' ? payload.elapsedMs : 0;
      if (payload.data.columnCount === 0) {
        query.message = { text: 'The statement ran and returned no columns.', isError: false };
        setQueryStatus(`Done · ${elapsedMs.toLocaleString()} ms`, false);
      } else {
        const { data } = payload;
        // The first result takes the table's place: keep the table's filters and scroll for ✕.
        if (!query.result && currentView && currentView.resultSeq === undefined) {
          query.savedTableState = captureReloadState();
        }
        query.result = {
          data,
          truncated: payload.truncated === true,
          elapsedMs,
          seq: Number.isSafeInteger(payload.result) ? payload.result : undefined,
          capped: payload.capped === true,
        };
        query.runSql = query.pendingSql;
        query.message = undefined;
        drawResult(restore);
        const truncated = payload.truncated === true;
        setQueryStatus(
          `${data.rowCount.toLocaleString()}${truncated ? '+' : ''} row${data.rowCount !== 1 ? 's' : ''} · ${elapsedMs.toLocaleString()} ms`,
          false
        );
      }
    } else {
      query.message = { text: 'The host sent an unexpected reply.', isError: true };
      setQueryStatus('Failed', true);
    }
    paintQueryMessage();
    // A refresh landed while this ran: the data changed under it, so run it again.
    const again = query.rerun;
    query.rerun = false;
    if (again && query.runSql !== undefined) { runQuery(query.runSql, { refresh: true }); } else { paintRunState(); }
  }

  /** @param {string} text @param {boolean} isError @param {string=} title */
  function setReloadStatus(text, isError, title) {
    if (!reloadStatusEl) { return; }
    // Identical text is not rewritten: the element is a live region, and a
    // rewrite makes screen readers announce it again (the host repeats
    // "Build in progress" on every poll while it waits).
    if (reloadStatusEl.textContent === text && reloadStatusEl.classList.contains('error') === isError) { return; }
    reloadStatusEl.textContent = text;
    reloadStatusEl.classList.toggle('error', isError);
    reloadStatusEl.title = title !== undefined ? title : '';
  }

  /**
   * "Updated 14:32:05 · rows 1,204 → 1,310 (+106)". Only the row count is
   * compared: it says the table moved, not that unchanged-count data is the same.
   * @param {import('../../src/tableData').MultiTableData} data
   */
  function reloadSummary(data) {
    const reload = /** @type {import('../../src/tableData').ReloadInfo} */ (data.reload);
    let text = 'Updated ' + new Date(reload.at).toLocaleTimeString();
    if (reload.previousRowCount !== undefined && data.tableError === undefined) {
      const now = data.data.totalRowCount != null ? data.data.totalRowCount : data.data.rowCount;
      const delta = now - reload.previousRowCount;
      text += delta === 0
        ? ` · ${now.toLocaleString()} rows, count unchanged`
        : ` · rows ${reload.previousRowCount.toLocaleString()} → ${now.toLocaleString()} (${delta > 0 ? '+' : '−'}${Math.abs(delta).toLocaleString()})`;
    }
    return text;
  }

  /** `reload-status` from the host: a refresh started, is waiting for a writer, found nothing new, or failed. */
  function handleReloadStatus(message) {
    if (message.state === 'refreshing') {
      if (reloadStatusEl && reloadStatusEl.textContent !== 'Refreshing…') {
        statusBeforeRefresh = {
          text: reloadStatusEl.textContent || '',
          isError: reloadStatusEl.classList.contains('error'),
          title: reloadStatusEl.title,
        };
      }
      setReloadStatus('Refreshing…', false);
    } else if (message.state === 'idle') {
      // An automatic refresh found nothing new: the line goes back to what it said.
      setReloadStatus(statusBeforeRefresh.text, statusBeforeRefresh.isError, statusBeforeRefresh.title);
    } else if (message.state === 'building') {
      setReloadStatus('Build in progress — refreshing when it finishes…', false);
    } else if (message.state === 'writing') {
      setReloadStatus('The file is being written — refreshing when it finishes…', false);
    } else if (message.state === 'unchanged') {
      setReloadStatus('No changes · checked ' + new Date().toLocaleTimeString(), false);
    } else if (message.state === 'stale') {
      setReloadStatus('The file changed — press ↻ to refresh (too large to refresh automatically)', false);
    } else if (message.state === 'failed') {
      const reason = typeof message.message === 'string' ? message.message : 'unknown error';
      setReloadStatus('Refresh failed: ' + reason.split('\n')[0], true, reason);
    }
  }

  /**
   * What a reload must not lose: filter text, the sort, scroll position, and the focused
   * filter box (an auto-refresh can land while the user is typing).
   */
  function captureReloadState() {
    const view = currentView;
    if (!view) { return undefined; }
    const active = document.activeElement;
    const focused = view.filterInputs.findIndex((input) => input === active);
    const focusedInput = focused >= 0 ? view.filterInputs[focused] : undefined;
    return {
      tableName: view.tableName,
      isResult: !!view.isResult,
      headers: view.headers,
      filters: view.filterInputs.map((input) => input.value),
      sort: view.sort,
      numEligible: view.numEligible,
      numChosen: view.numChosen,
      numDecimals: view.numDecimals,
      top: view.wrapper.scrollTop,
      left: view.wrapper.scrollLeft,
      cellSelection: view.sel,
      focused,
      selection: focusedInput ? [focusedInput.selectionStart, focusedInput.selectionEnd] : undefined,
    };
  }

  /**
   * Puts that state back onto the freshly rendered view -- only if it is the
   * same table with the same columns; otherwise the old boxes would mean
   * something else (or nothing) and are dropped.
   * @param {NonNullable<ReturnType<typeof captureReloadState>>} state
   */
  function restoreReloadState(state) {
    const view = currentView;
    if (
      !view || view.tableName !== state.tableName || !!view.isResult !== state.isResult ||
      view.headers.length !== state.headers.length ||
      view.headers.some((header, i) => header !== state.headers[i])
    ) { return; }
    const hasFilter = state.filters.some((text) => text.trim() !== '');
    const sort = state.sort && state.sort.column < view.sortButtons.length ? state.sort : undefined;
    // Same columns: keep the ticked Accounting format until the new statistics arrive (they say
    // otherwise), so a refresh does not flip the numbers to the left and back. The scroll goes
    // first so a redraw of a long table is the one for the final position; a pending filter reply
    // draws the rows itself.
    const filtering = hasFilter || !!sort;
    if (!filtering) {
      view.wrapper.scrollTop = state.top;
      view.wrapper.scrollLeft = state.left;
    }
    view.numChosen = state.numChosen;
    view.numDecimals = state.numDecimals;
    view.numEligible = state.numEligible;
    applyNumericFormat(view, !filtering);
    if (hasFilter || sort) {
      state.filters.forEach((text, i) => { if (view.filterInputs[i]) { view.filterInputs[i].value = text; } });
      setSort(view, sort);
      // Not the whole unfiltered table for a moment: it is not what the user was looking at, and
      // drawing it is the costly part. The filtered (or sorted) rows replace this empty body when they arrive.
      view.win = undefined;
      view.tbody.textContent = '';
      view.rowsHidden = true;
      view.pendingScroll = { top: state.top, left: state.left };
      sendFilter(view, true);
    } else {
      syncWindow(view);
      restoreSelection(view, state.cellSelection);
    }
    const input = state.focused >= 0 ? view.filterInputs[state.focused] : undefined;
    if (input) {
      input.focus();
      if (state.selection && state.selection[0] !== null && state.selection[1] !== null) {
        input.setSelectionRange(state.selection[0], state.selection[1]);
      }
    }
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message) { return; }
    if (message.type === 'csv-data' || message.type === 'parquet-data') {
      renderOutcome(message.payload);
    } else if (
      message.type === 'sqlite-data' ||
      message.type === 'xlsx-data' ||
      message.type === 'duckdb-data'
    ) {
      renderMultiTableOutcome(message.payload);
    } else if (message.type === 'stats-data') {
      handleStatsData(message.payload);
    } else if (message.type === 'filter-data') {
      handleFilterData(message.payload);
    } else if (message.type === 'reload-status') {
      handleReloadStatus(message);
    } else if (message.type === 'query-data') {
      handleQueryData(message.payload);
    } else if (message.type === 'catalog-data') {
      handleCatalogData(message.payload);
    } else if (message.type === 'erd-data') {
      handleErdData(message.payload);
    } else if (message.type === 'sql-theme') {
      applySqlTheme(message.colors);
    } else if (message.type === 'show-table') {
      // The host (dbt "Preview Model") asked for the table that is already the selected one:
      // nothing to re-read, but a query result has to give way to it.
      // (A first run still in flight has no result yet, but its answer must not cover the table either.)
      if (query.result || query.running) { closeResult(); }
      if (erd.open) { setErdOpen(false); }
    }
  });

  // Signal to extension host that the webview is ready
  vscode.postMessage({ type: 'ready' });
})();
