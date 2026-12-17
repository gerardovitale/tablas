import type { ColumnFilterSpec } from './filter';
import type { SortRequest } from './filterMessage';

/**
 * The messages between `SqliteQueryEngine` (the extension host) and `sqliteQueryWorker` (the
 * thread that owns the SQL box's copy of the database). Types only, so both sides can import it.
 * Every request carries an `id` the answer echoes; the worker answers them one at a time, in order.
 */
export type SqliteWorkerRequest =
  | { id: number; op: 'init'; bytes: Uint8Array }
  | { id: number; op: 'run'; sql: string; maxRows: number; resultSeq: number }
  | { id: number; op: 'stats'; result: number }
  | { id: number; op: 'filter'; result: number; specs: ColumnFilterSpec[]; maxRows: number; sort?: SortRequest }
  | { id: number; op: 'drop'; seq?: number }
  | { id: number; op: 'catalog' };

export type SqliteWorkerResponse = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

/** A request before the engine numbers it (`Omit` does not distribute over a union, this does). */
export type SqliteWorkerCall = SqliteWorkerRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;
