import { Worker } from 'worker_threads';
import { FILTER_TIMED_OUT_REASON, type ColumnFilterSpec, type FilterOutcome } from './filter';
import type { SortRequest } from './filterMessage';
import { QUERY_CANCELLED_MESSAGE, RESULT_GONE_REASON, type QueryOutcome, type SqlCatalog } from './queryMessage';
import { sqliteQueryLimits } from './sqliteQuery';
import type { SqliteWorkerCall, SqliteWorkerRequest, SqliteWorkerResponse } from './sqliteQueryProtocol';
import { errorMessage, type TableStats } from './tableData';

/**
 * The SQL box's engine for a SQLite file: a worker thread that holds its own copy of the database
 * (see `sqliteQueryWorker`) and this client, which talks to it. sql.js is synchronous and cannot be
 * interrupted, so a query that never ends would freeze the extension host; here it only keeps the
 * worker busy, and **ending the worker** is how a run is cancelled or timed out
 * (`sqliteQueryLimits.timeoutMs`). The next request starts a fresh worker from the same bytes, so
 * the result tables it held are gone: a request about one answers "no longer available".
 *
 * Requests run one at a time, in order (`enqueue`), like `runExclusive` for DuckDB. The worker and
 * the bytes are created on first use, so a file nobody queries costs nothing. Kept free of any
 * `vscode` import so it can be unit-tested from `test/unit/`.
 */

export interface SqliteQueryEngineOptions {
  /** The bundled worker script (`dist/sqliteQueryWorker.js`). */
  workerPath: string;
  /** The database file's bytes (with its `-wal` applied), read once when the first request needs them. */
  loadBytes: () => Promise<Uint8Array>;
}

/** Why the worker was ended while a request was waiting on it. */
type StopReason = 'cancelled' | 'timeout' | 'crashed';

class EngineStopped extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

const CANCELLED: QueryOutcome = { error: QUERY_CANCELLED_MESSAGE, cancelled: true };

export class SqliteQueryEngine {
  private worker?: Worker;
  /** Settles when the live worker has opened its copy of the database. */
  private ready?: Promise<void>;
  private bytes?: Uint8Array;
  private nextId = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private disposed = false;
  /** The requests the live worker has not answered yet, by id (rejected when it is ended). */
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  constructor(private readonly options: SqliteQueryEngineOptions) {}

  /**
   * Runs `sql` (see `sqliteRunQuery`) and answers with the rows or the error text. `undefined`
   * means `shouldRun` said a newer request overtook this one while it waited; nothing ran.
   * `signal` cancels it: before its turn it never starts, once running the worker is ended.
   */
  public run(
    sql: string,
    maxRows: number,
    resultSeq: number,
    options: { shouldRun?: () => boolean; signal?: AbortSignal } = {}
  ): Promise<QueryOutcome | undefined> {
    return this.enqueue(async () => {
      if (options.shouldRun && !options.shouldRun()) {
        return undefined;
      }
      if (options.signal?.aborted) {
        return CANCELLED;
      }
      try {
        return (await this.call({ op: 'run', sql, maxRows, resultSeq }, options.signal)) as QueryOutcome;
      } catch (err) {
        return outcomeFor(err);
      }
    });
  }

  /** Statistics of the result kept under `seq`; `undefined` when it is gone or they could not be computed. */
  public resultStats(seq: number): Promise<TableStats | undefined> {
    return this.enqueue(async () => {
      // No worker, no result: do not start one (and read the file) to say so.
      if (!this.worker) {
        return undefined;
      }
      try {
        return (await this.call({ op: 'stats', result: seq })) as TableStats | undefined;
      } catch (err) {
        if (err instanceof EngineStopped) {
          return undefined;
        }
        throw err;
      }
    });
  }

  /** The filter (and sort) over the result kept under `seq`; a result that is gone yields a `failedReason`. */
  public resultFilter(
    seq: number,
    specs: readonly ColumnFilterSpec[],
    maxRows: number,
    sort?: SortRequest
  ): Promise<FilterOutcome> {
    return this.enqueue(async () => {
      if (!this.worker) {
        return { failedReason: RESULT_GONE_REASON };
      }
      try {
        return (await this.call({ op: 'filter', result: seq, specs: [...specs], maxRows, sort })) as FilterOutcome;
      } catch (err) {
        if (err instanceof EngineStopped) {
          return { failedReason: err.reason === 'timeout' ? FILTER_TIMED_OUT_REASON : RESULT_GONE_REASON };
        }
        throw err;
      }
    });
  }

  /** Drops the result kept under `seq` (any one when omitted). Nothing to drop, or no worker, is not an error. */
  public dropResult(seq?: number): Promise<void> {
    return this.enqueue(async () => {
      // A worker that was never started, or was ended, holds no result: nothing to do.
      if (!this.worker) {
        return;
      }
      try {
        await this.call({ op: 'drop', seq });
      } catch (err) {
        if (!(err instanceof EngineStopped)) {
          throw err;
        }
      }
    });
  }

  /** The completion catalog of the file (tables with columns, functions, keywords). */
  public catalog(): Promise<SqlCatalog> {
    return this.enqueue(async () => {
      try {
        return (await this.call({ op: 'catalog' })) as SqlCatalog;
      } catch (err) {
        throw err instanceof EngineStopped ? new Error(stoppedMessage(err.reason)) : err;
      }
    });
  }

  /** Resolves once every request queued so far has been answered (where a stale request is overtaken). */
  public settled(): Promise<void> {
    return this.enqueue(async () => undefined);
  }

  /**
   * The file changed: once what is queued has been answered, ends the worker and forgets the bytes,
   * so the next request reads them again. Results go with the worker.
   */
  public invalidate(): Promise<void> {
    return this.enqueue(async () => {
      this.endWorker(new EngineStopped('cancelled'));
      this.bytes = undefined;
    });
  }

  /** Ends the worker; later requests fail (or answer "gone"). */
  public dispose(): void {
    this.disposed = true;
    this.endWorker(new EngineStopped('cancelled'));
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job, job);
    this.tail = result.catch(() => undefined);
    return result;
  }

  /** Sends one request to the live worker (starting it first) and waits for its answer. */
  private async call(request: SqliteWorkerCall, signal?: AbortSignal): Promise<unknown> {
    await this.ensureReady();
    const worker = this.worker;
    if (!worker) {
      throw new EngineStopped(this.disposed ? 'cancelled' : 'crashed');
    }
    return this.send(worker, request, signal);
  }

  /** One request to `worker`, answered, or rejected when the worker is ended, cancelled or out of time. */
  private send(worker: Worker, request: SqliteWorkerCall, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new EngineStopped('cancelled'));
    }
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.nextId;
      const onAbort = (): void => this.endWorker(new EngineStopped('cancelled'));
      const timer = setTimeout(() => this.endWorker(new EngineStopped('timeout')), sqliteQueryLimits.timeoutMs);
      const settle = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      this.pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (err) => {
          settle();
          reject(err);
        },
      });
      signal?.addEventListener('abort', onAbort);
      worker.postMessage({ ...request, id } as SqliteWorkerRequest);
    });
  }

  /** Starts the worker and opens its copy of the database, once per worker. */
  private ensureReady(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new EngineStopped('cancelled'));
    }
    if (!this.ready) {
      this.ready = this.start();
      // A failed start is not kept: the next request tries again.
      this.ready.catch(() => {
        this.ready = undefined;
      });
    }
    return this.ready;
  }

  private async start(): Promise<void> {
    this.bytes ??= await this.options.loadBytes();
    // Closed while the file was being read: no worker may start for it.
    if (this.disposed) {
      throw new EngineStopped('cancelled');
    }
    const worker = new Worker(this.options.workerPath);
    worker.unref();
    this.worker = worker;
    worker.on('message', (response: SqliteWorkerResponse) => {
      if (this.worker !== worker) {
        return;
      }
      const waiting = this.pending.get(response.id);
      if (waiting) {
        this.pending.delete(response.id);
        if (response.ok) {
          waiting.resolve(response.value);
        } else {
          waiting.reject(new Error(response.error));
        }
      }
    });
    // An error thrown inside the worker, or its end (out of memory, say), loses its database.
    worker.on('error', () => this.endWorker(new EngineStopped('crashed'), worker));
    worker.on('exit', () => this.endWorker(new EngineStopped('crashed'), worker));
    try {
      await this.send(worker, { op: 'init', bytes: this.bytes });
    } catch (err) {
      // A worker that could not open the file is not kept (a retry starts one), and a file the
      // engine could not open is read again then.
      this.endWorker(err instanceof EngineStopped ? err : new EngineStopped('crashed'), worker);
      if (!(err instanceof EngineStopped)) {
        this.bytes = undefined;
      }
      throw err;
    }
  }

  /** Ends the live worker (or `only`, if that is still the live one) and fails what waited on it. */
  private endWorker(reason: EngineStopped, only?: Worker): void {
    const worker = this.worker;
    if (!worker || (only && worker !== only)) {
      return;
    }
    this.worker = undefined;
    this.ready = undefined;
    void worker.terminate();
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const request of waiting) {
      request.reject(reason);
    }
  }
}

function stoppedMessage(reason: StopReason): string {
  switch (reason) {
    case 'timeout':
      return `The query was stopped after ${sqliteQueryLimits.timeoutMs / 1000} s (the limit for queries run from Tablas).`;
    case 'cancelled':
      return QUERY_CANCELLED_MESSAGE;
    case 'crashed':
      return 'The query engine stopped unexpectedly (out of memory?). Run the query again.';
  }
}

/** The answer to a `run` that did not finish normally. */
function outcomeFor(err: unknown): QueryOutcome {
  if (err instanceof EngineStopped) {
    return err.reason === 'cancelled' ? CANCELLED : { error: stoppedMessage(err.reason) };
  }
  return { error: errorMessage(err) };
}
