import { reportStatsFailure } from './columnStats';
import {
  duckdbDropResult,
  duckdbResultFilter,
  duckdbResultStats,
  duckdbRunQuery,
  duckdbTableFilter,
  duckdbTableStats,
  readDuckdbTable,
  runExclusive,
  type DuckdbHandle,
} from './duckdbParser';
import type { FileSqlError } from './fileSqlEngine';
import { filterPayload, planFilter, reportFilterFailure, FILTER_FAILED_REASON } from './filter';
import type { FilterMessage, FilterPayload } from './filterMessage';
import {
  queryPayload,
  QUERY_CANCELLED_MESSAGE,
  QUERY_UNAVAILABLE_MESSAGE,
  RESULT_GONE_REASON,
  type CatalogPayload,
  type GetCatalogMessage,
  type QueryPayload,
  type RunQueryMessage,
} from './queryMessage';
import { catalogPayload } from './sqlCatalog';
import type { StatsPayload } from './statsMessage';
import { errorMessage, type ParsedTable } from './tableData';

/**
 * The DuckDB engine of a document that has no database of its own (a Parquet or CSV file): the
 * engine is opened *lazily*, on first use, and every request is answered from it with the same
 * functions a DuckDB file's provider uses. For a CSV that first use is the first query (PapaParse
 * draws the table); for a Parquet file it is the table itself (`readTable`, `tableStats`,
 * `tableFilter`), so the grid, its statistics and filters and the SQL box all read the file
 * through one engine. One body for both formats' providers. Kept free of any `vscode` import so
 * it can be unit-tested from `test/unit/`.
 */
export class QuerySession {
  private engine: Promise<DuckdbHandle | FileSqlError> | undefined;
  /** `seq` of the newest `run-query` / `filter`; an older one still queued behind it never runs. */
  private querySeq = 0;
  private filterSeq = 0;
  /** The run in flight (or waiting for the engine or its turn) and how to stop it. */
  private run: { seq: number; controller: AbortController } | undefined;
  private disposed = false;

  /** `open` creates the engine (see `openFileSqlEngine`); it is called at most once per success. */
  constructor(private readonly open: () => Promise<DuckdbHandle | FileSqlError>) {}

  private opened(): Promise<DuckdbHandle | FileSqlError> {
    if (this.disposed) {
      // Never open an engine nobody will close.
      return Promise.resolve({ error: 'The editor was closed.' });
    }
    if (!this.engine) {
      const attempt = this.open().then(
        (opened) => {
          if ('error' in opened) {
            // Not kept: the next run tries again (the file may have been fixed or replaced).
            this.engine = undefined;
          }
          return opened;
        },
        (err): FileSqlError => {
          this.engine = undefined;
          return { error: errorMessage(err) };
        }
      );
      this.engine = attempt;
    }
    return this.engine;
  }

  /** The engine if it is already open (a request about a result implies one was). */
  private async ready(): Promise<DuckdbHandle | undefined> {
    const opened = this.engine && !this.disposed ? await this.engine : undefined;
    return opened && !('error' in opened) ? opened : undefined;
  }

  /**
   * Runs the query text (reads only; see `duckdbRunQuery`), opening the engine first if this is the
   * first one. A newer run cancels this one if it is still going (its answer would be dropped).
   * `undefined` = nothing to post (a newer request overtook this one, or the session was disposed);
   * anything else that goes wrong is answered as an error, so the box never waits forever.
   */
  public async runQuery(message: RunQueryMessage, maxRows: number): Promise<QueryPayload | undefined> {
    this.querySeq = message.seq;
    this.run?.controller.abort();
    const run = { seq: message.seq, controller: new AbortController() };
    this.run = run;
    try {
      const opened = await this.opened();
      if (this.disposed || this.querySeq !== message.seq) {
        return undefined;
      }
      if (run.controller.signal.aborted) {
        // Cancelled while the engine was opening (a non-local file is copied first).
        return queryPayload(message, { error: QUERY_CANCELLED_MESSAGE, cancelled: true });
      }
      if ('error' in opened) {
        return queryPayload(message, { error: opened.error });
      }
      const outcome = await duckdbRunQuery(opened, message.sql, maxRows, {
        shouldRun: () => !this.disposed && this.querySeq === message.seq,
        resultSeq: message.seq,
        signal: run.controller.signal,
      });
      return outcome === undefined ? undefined : queryPayload(message, outcome);
    } catch (err) {
      return queryPayload(message, { error: errorMessage(err) });
    } finally {
      if (this.run === run) {
        this.run = undefined;
      }
    }
  }

  /**
   * The first `maxRows` rows of the engine's view `table` (the file itself), as DuckDB's own
   * text; `{error}` if the engine cannot open the file. Throws only on a failure past the open.
   */
  public async readTable(table: string, maxRows: number): Promise<ParsedTable | FileSqlError> {
    const opened = await this.opened();
    return 'error' in opened ? opened : readDuckdbTable(opened, table, maxRows);
  }

  /** Whole-table statistics of the engine's view `table`; `stats` undefined if they failed. */
  public async tableStats(table: string): Promise<StatsPayload> {
    try {
      const opened = await this.opened();
      return { stats: 'error' in opened ? undefined : await duckdbTableStats(opened, table) };
    } catch (err) {
      reportStatsFailure(err);
      return { stats: undefined };
    }
  }

  /** Filters (and sorts) the engine's view `table` (the file itself, not a result). */
  public async tableFilter(message: FilterMessage, table: string, maxRows: number): Promise<FilterPayload | undefined> {
    this.filterSeq = message.seq;
    const plan = planFilter(message);
    if (plan.kind === 'cleared') {
      return undefined;
    }
    if (plan.kind === 'invalid') {
      return plan.payload;
    }
    try {
      const opened = await this.opened();
      if ('error' in opened) {
        return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
      }
      // Wait in the connection's queue first: that is where a stale request is overtaken.
      await runExclusive(opened, async () => undefined);
      if (this.disposed || this.filterSeq !== message.seq) {
        return undefined;
      }
      return filterPayload(message, await duckdbTableFilter(opened, table, plan.specs, maxRows, plan.sort));
    } catch (err) {
      reportFilterFailure(err);
      return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
    }
  }

  /**
   * The completion catalog (see `duckdbCatalog`), opening the engine first if this is the first
   * use: for a CSV that means DuckDB sniffs the file before the first query. An engine that cannot
   * open is the error text, so the popup can say so; it is retried on the next request.
   */
  public async catalog(message: GetCatalogMessage): Promise<CatalogPayload> {
    try {
      const opened = await this.opened();
      if ('error' in opened) {
        return { seq: message.seq, error: opened.error };
      }
      return await catalogPayload(message, opened, QUERY_UNAVAILABLE_MESSAGE);
    } catch (err) {
      return { seq: message.seq, error: errorMessage(err) };
    }
  }

  /** Stops the run `seq` if it is the one in flight (or still waiting); anything else is left alone. */
  public cancelQuery(seq: number): void {
    if (this.run?.seq === seq) {
      this.run.controller.abort();
    }
  }

  /** Statistics of a result kept as a table; `stats` undefined if it is gone or failed. */
  public async resultStats(result: number): Promise<StatsPayload> {
    try {
      const handle = await this.ready();
      return { result, stats: handle ? await duckdbResultStats(handle, result) : undefined };
    } catch (err) {
      reportStatsFailure(err);
      return { result, stats: undefined };
    }
  }

  /** Filters a result kept as a table (`message.result`); see `FilterMessage`. */
  public async resultFilter(message: FilterMessage, maxRows: number): Promise<FilterPayload | undefined> {
    this.filterSeq = message.seq;
    const plan = planFilter(message);
    if (plan.kind === 'cleared') {
      return undefined;
    }
    if (plan.kind === 'invalid') {
      return plan.payload;
    }
    try {
      const handle = await this.ready();
      if (!handle || message.result === undefined) {
        return filterPayload(message, { failedReason: RESULT_GONE_REASON });
      }
      // Wait in the connection's queue first: that is where a stale request is overtaken.
      await runExclusive(handle, async () => undefined);
      if (this.disposed || this.filterSeq !== message.seq) {
        return undefined;
      }
      return filterPayload(message, await duckdbResultFilter(handle, message.result, plan.specs, maxRows, plan.sort));
    } catch (err) {
      reportFilterFailure(err);
      return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
    }
  }

  /** The webview stopped showing the result made by run `seq`. */
  public async closeResult(seq: number): Promise<void> {
    const handle = await this.ready();
    if (handle) {
      await duckdbDropResult(handle, seq);
    }
  }

  /** Closes the engine (after what is queued on it finished) and deletes its temp folder. */
  public dispose(): void {
    this.disposed = true;
    // A running query is stopped rather than waited for until its time limit.
    this.run?.controller.abort();
    const engine = this.engine;
    this.engine = undefined;
    void engine?.then((opened) => {
      if (!('error' in opened)) {
        void runExclusive(opened, async () => undefined).then(() => opened.close());
      }
    });
  }
}
