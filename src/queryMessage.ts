import type { ParsedTable } from './tableData';

/**
 * The ad-hoc SQL protocol between the DuckDB webview and its provider. The
 * webview sends the text exactly as typed; the host checks it only runs reads
 * (see `duckdbRunQuery`), runs it, and answers with at most `tablas.maxRows`
 * rows. `seq` is one counter per webview: a reply is only applied if it carries
 * the newest number, and a request that a newer one overtook while queued is
 * never run. `cancel-query` stops a run (see `CancelQueryMessage`). `get-catalog` asks for the names
 * the box completes from (see `SqlCatalog`).
 *
 * Kept free of any `vscode` import so it can be unit-tested from `test/unit/`.
 */

/** webview -> host. */
export interface RunQueryMessage {
  type: 'run-query';
  seq: number;
  sql: string;
}

/** Shown (as a stats/filter failure) when a result was dropped: a newer run, a reload or a close. */
export const RESULT_GONE_REASON = 'This result is no longer available; run the query again.';

/** The error text of a run that was cancelled (by the user, a newer run, a table pick or a closed tab). */
export const QUERY_CANCELLED_MESSAGE = 'The query was cancelled.';

/** The answer to a run when there is nothing to run it on (the database is not open). */
export const QUERY_UNAVAILABLE_MESSAGE = 'The file is not open, so the query cannot run. Refresh the file and run it again.';

/**
 * What running a query produced; `error` is text for the user, never a stack.
 *
 * A result that has columns is also kept by the host as a table (`result`, the
 * `run-query` seq that made it), so the table-keyed `get-stats`/`filter` requests
 * can address it. `materializedRows` is how many rows that table holds: all of
 * them, or the first `queryLimits.maxResultRows`+ when `capped` (the query had
 * more). `truncated` is the older, simpler fact: the query had more rows than
 * `data` carries. A result without `result` is rows only (no table could be made).
 * `cancelled` marks an error that is a cancellation, not a failure.
 */
export type QueryOutcome =
  | {
      data: ParsedTable;
      truncated: boolean;
      elapsedMs: number;
      result?: number;
      materializedRows?: number;
      capped?: boolean;
    }
  | { error: string; cancelled?: boolean };

/**
 * The answer, echoing `seq`. Exactly one of `data` (with `truncated`, true when
 * the query had more rows than `tablas.maxRows`, and `elapsedMs`) or `error`.
 */
export interface QueryPayload {
  seq: number;
  data?: ParsedTable;
  truncated?: boolean;
  elapsedMs?: number;
  /** The `seq` the host keeps this result's table under; absent = rows only, no stats/filters. */
  result?: number;
  /** Rows in that table (the whole result, or the first N when `capped`). */
  materializedRows?: number;
  /** The query had more rows than the table holds. */
  capped?: boolean;
  error?: string;
  /** With `error`: the run was cancelled (the webview says so instead of showing a failure). */
  cancelled?: boolean;
}

/** webview -> host: the result with this `seq` is no longer shown, so its table can go. */
export interface CloseResultMessage {
  type: 'close-result';
  seq: number;
}

/**
 * webview -> host: stop the run `seq` (Cancel, or ✕ while it runs). The webview has already
 * forgotten it, so nothing has to answer; a run that is not `seq` is left alone.
 */
export interface CancelQueryMessage {
  type: 'cancel-query';
  seq: number;
}

/** host -> webview. */
export interface QueryDataMessage {
  type: 'query-data';
  payload: QueryPayload;
}

/**
 * One column of a table in the completion catalog. `sql` is how the name is written in SQL
 * (bare, or double-quoted when it must be), worked out on the host with `quoteIdentifierIfNeeded`
 * so the webview carries no copy of the quoting rule or its keyword list.
 */
export interface CatalogColumn {
  name: string;
  type: string;
  sql: string;
}

/** A table or view of the database's own catalog (never a query result's temp table). */
export interface CatalogTable {
  /** `main` for a table without a schema of its own. */
  schema: string;
  name: string;
  type: 'table' | 'view';
  /** `schema` and `name` as they are written in SQL. */
  schemaSql: string;
  sql: string;
  columns: CatalogColumn[];
}

/**
 * What the SQL box completes from: the tables with their columns, the functions callable in an
 * expression (`functions`) or in `FROM` (`tableFunctions`), and the engine's keywords. The lists
 * are the engine's own, so an engine upgrade changes what is offered with no code change.
 */
export interface SqlCatalog {
  tables: CatalogTable[];
  functions: string[];
  tableFunctions: string[];
  keywords: string[];
  /** Columns past `catalogLimits.maxColumns` were left out. */
  truncated?: boolean;
}

/** webview -> host: ask for the completion catalog. */
export interface GetCatalogMessage {
  type: 'get-catalog';
  seq: number;
}

/** The answer, echoing `seq`: exactly one of `catalog` or `error`. */
export interface CatalogPayload {
  seq: number;
  catalog?: SqlCatalog;
  error?: string;
}

/** host -> webview. */
export interface CatalogDataMessage {
  type: 'catalog-data';
  payload: CatalogPayload;
}

/** True for a well-formed `get-catalog`: a non-negative integer `seq`. */
export function isGetCatalogMessage(message: unknown): message is GetCatalogMessage {
  return isSeqMessage(message, 'get-catalog');
}

export function catalogDataMessage(payload: CatalogPayload): CatalogDataMessage {
  return { type: 'catalog-data', payload };
}

/** True for a well-formed `run-query`: a non-negative integer `seq` and a string `sql`. */
export function isRunQueryMessage(message: unknown): message is RunQueryMessage {
  return isSeqMessage(message, 'run-query') && typeof (message as { sql?: unknown }).sql === 'string';
}

/** True for a well-formed `close-result`: a non-negative integer `seq`. */
export function isCloseResultMessage(message: unknown): message is CloseResultMessage {
  return isSeqMessage(message, 'close-result');
}

/** True for a well-formed `cancel-query`: a non-negative integer `seq`. */
export function isCancelQueryMessage(message: unknown): message is CancelQueryMessage {
  return isSeqMessage(message, 'cancel-query');
}

function isSeqMessage(message: unknown, type: string): boolean {
  if (typeof message !== 'object' || message === null) {
    return false;
  }
  const candidate = message as { type?: unknown; seq?: unknown };
  return (
    candidate.type === type &&
    typeof candidate.seq === 'number' &&
    Number.isSafeInteger(candidate.seq) &&
    candidate.seq >= 0
  );
}

export function queryPayload(message: RunQueryMessage, outcome: QueryOutcome): QueryPayload {
  if ('error' in outcome) {
    return { seq: message.seq, error: outcome.error, ...(outcome.cancelled && { cancelled: true }) };
  }
  return {
    seq: message.seq,
    data: outcome.data,
    truncated: outcome.truncated,
    elapsedMs: outcome.elapsedMs,
    ...(outcome.result !== undefined && { result: outcome.result }),
    ...(outcome.materializedRows !== undefined && { materializedRows: outcome.materializedRows }),
    ...(outcome.capped && { capped: true }),
  };
}

export function queryDataMessage(payload: QueryPayload): QueryDataMessage {
  return { type: 'query-data', payload };
}

/** What a panel does with the SQL box's messages (its provider's public `handle*` methods). */
export interface QueryHandlers {
  run(message: RunQueryMessage): Promise<QueryPayload | undefined>;
  cancel(seq: number): void;
  close(seq: number): Promise<void>;
  catalog(message: GetCatalogMessage): Promise<CatalogPayload>;
}

/**
 * Answers a `run-query` (posting its reply, if any), `get-catalog`, `cancel-query` or
 * `close-result` message through `handlers`; any other message is ignored.
 */
export async function routeQueryMessage(
  message: unknown,
  handlers: QueryHandlers,
  post: (reply: QueryDataMessage | CatalogDataMessage) => unknown
): Promise<void> {
  if (isRunQueryMessage(message)) {
    const payload = await handlers.run(message);
    if (payload) {
      await post(queryDataMessage(payload));
    }
  } else if (isGetCatalogMessage(message)) {
    await post(catalogDataMessage(await handlers.catalog(message)));
  } else if (isCancelQueryMessage(message)) {
    handlers.cancel(message.seq);
  } else if (isCloseResultMessage(message)) {
    await handlers.close(message.seq);
  }
}
