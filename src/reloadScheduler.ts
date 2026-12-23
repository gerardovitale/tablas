/**
 * Decides *when* to re-read a file that changed on disk. No `vscode` import, so
 * it can be unit tested with fake timers.
 *
 * A `dbt build` touches the DuckDB file many times over seconds or minutes, so a
 * file event only arms a debounce timer. While DuckDB still has a write-ahead
 * log next to the file (`foo.duckdb.wal`) the writer is still going: the reload
 * copies the log too (so it would show what is committed so far), but a build
 * mid-way shows some models rebuilt and others not, and every early reload is
 * another full read of the file. So the scheduler keeps waiting, up to
 * `maxWaitMs` after the first event of the burst (a writer that stays open, like
 * DuckDB's UI with `ui.db`, or one that crashed, leaves its log there, and the
 * view must not stay stale forever).
 */
export interface ReloadSchedulerOptions {
  /** Quiet period after the last event before the file is looked at. */
  debounceMs: number;
  /** Longest a burst may keep waiting for the write to finish (or for a quiet period). */
  maxWaitMs: number;
  /** Shortest gap between the end of one reload and the start of the next; 0 (none) by default. */
  minIntervalMs?: number;
  /** True while the writer has not finished (e.g. the `.wal` file exists). */
  isWriteInProgress: () => Promise<boolean>;
  /** Re-reads the file. Never called after `dispose()`. */
  reload: () => Promise<void>;
  /** Called each time the scheduler holds back because a write is in progress. */
  onWaiting: () => void;
  // Injectable for tests; default to the real ones.
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
}

export class ReloadScheduler {
  private timer: unknown;
  private firstEventAt: number | undefined;
  private disposed = false;
  private reloadedAt: number | undefined;
  private reloading = false;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;

  constructor(private readonly options: ReloadSchedulerOptions) {
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.now = options.now ?? (() => Date.now());
  }

  /** A change event arrived: (re)start the quiet period. */
  notify(): void {
    if (this.disposed) {
      return;
    }
    if (this.firstEventAt === undefined) {
      this.firstEventAt = this.now();
    }
    // While a reload runs, the burst is picked up when it ends (see `tick`).
    if (!this.reloading) {
      this.arm();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      this.clearTimer(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * The quiet period, cut short so that a writer that never pauses cannot postpone the reload past
   * `maxWaitMs`, and stretched so that reloads stay `minIntervalMs` apart.
   */
  private arm(): void {
    if (this.timer !== undefined) {
      this.clearTimer(this.timer);
    }
    const now = this.now();
    let delay = this.options.debounceMs;
    const left = (this.firstEventAt ?? now) + this.options.maxWaitMs - now;
    delay = Math.min(delay, Math.max(left, 0));
    if (this.reloadedAt !== undefined) {
      delay = Math.max(delay, this.reloadedAt + (this.options.minIntervalMs ?? 0) - now);
    }
    this.timer = this.setTimer(() => void this.tick(), delay);
  }

  private async tick(): Promise<void> {
    this.timer = undefined;
    if (this.disposed) {
      return;
    }
    const busy = await this.options.isWriteInProgress().catch(() => false);
    // Disposed, or a newer event re-armed the timer while we were checking: that
    // timer owns the next decision.
    if (this.disposed || this.timer !== undefined) {
      return;
    }
    const waited = this.now() - (this.firstEventAt ?? this.now());
    if (busy && waited < this.options.maxWaitMs) {
      this.options.onWaiting();
      this.arm();
      return;
    }
    this.firstEventAt = undefined;
    this.reloading = true;
    try {
      await this.options.reload();
    } finally {
      this.reloading = false;
      this.reloadedAt = this.now();
      // Events that arrived while it ran.
      if (this.firstEventAt !== undefined && !this.disposed) {
        this.arm();
      }
    }
  }
}

/**
 * How a failed refresh is retried (mutable so tests can shorten it). A refresh can read the
 * file while a writer is in the middle of it (a torn read); a moment later the same read
 * usually works. One retry per entry, after that many milliseconds.
 */
export const reloadRetry = {
  delaysMs: [1000, 3000] as readonly number[],
};

export interface RetryReloadOptions<T> {
  /** True when `outcome` is a failure. */
  failed: (outcome: T) => boolean;
  /** True when a failure may go away by itself; false gives up at once. */
  retryable: (outcome: T) => boolean | Promise<boolean>;
  /** Aborted = give up quietly (a newer refresh is waiting, or the panel closed); it also ends a wait at once. */
  signal?: AbortSignal;
  /** Defaults to `reloadRetry.delaysMs`. */
  delaysMs?: readonly number[];
  /** Injectable for tests; defaults to a timer that `signal` cuts short. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Resolves after `ms`, or as soon as `signal` is aborted. */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

/**
 * Runs `attempt`, and again after each delay while it keeps failing with a retryable failure.
 * Resolves with the first success, the last failure, or `undefined` when an attempt had nothing
 * to do (it resolved `undefined`) or `signal` was aborted: then nobody should be told about a
 * failure, since whoever aborted it will show something newer.
 */
export async function retryReload<T>(
  attempt: () => Promise<T | undefined>,
  options: RetryReloadOptions<T>
): Promise<T | undefined> {
  const { signal } = options;
  const delays = options.delaysMs ?? reloadRetry.delaysMs;
  const sleep = options.sleep ?? sleepUnlessAborted;
  let outcome = await attempt();
  for (const delay of delays) {
    if (outcome === undefined || !options.failed(outcome) || !(await options.retryable(outcome))) {
      return outcome;
    }
    if (signal?.aborted) {
      return undefined;
    }
    await sleep(delay, signal);
    if (signal?.aborted) {
      return undefined;
    }
    outcome = await attempt();
  }
  return outcome;
}

export interface RetryWhileChangingOptions<T> {
  failed: (outcome: T) => boolean;
  /** True for a failure that reading again cannot fix. */
  final: (outcome: T) => boolean;
  /** Changes when the file does; `undefined` = cannot tell. */
  stamp: () => Promise<string | undefined>;
  signal?: AbortSignal;
}

/**
 * `retryReload` for re-reading a file: a failure is tried again only if the file changed while it
 * was read (or that cannot be told: a retry then fails cheaply if it still is so).
 */
export function retryWhileChanging<T>(
  attempt: () => Promise<T | undefined>,
  { failed, final, stamp, signal }: RetryWhileChangingOptions<T>
): Promise<T | undefined> {
  let before: string | undefined;
  return retryReload(
    async () => {
      before = await stamp();
      return attempt();
    },
    {
      failed,
      retryable: async (outcome) => {
        if (final(outcome)) {
          return false;
        }
        const after = await stamp();
        return before === undefined || after === undefined || after !== before;
      },
      signal,
    }
  );
}

export interface ReloadRunnerOptions<T> {
  /** Awaited before a request is taken: false = there is nothing to re-read (yet). */
  ready: () => Promise<boolean>;
  /**
   * One re-read, retries included. `signal` is aborted when a newer request queues or the runner is
   * disposed. `manual`: the user asked for it (and has not been answered yet).
   */
  reload: (signal: AbortSignal, manual: boolean) => Promise<T | undefined>;
  /** A re-read starts (e.g. say "Refreshing…"). */
  onStart: () => void;
  /** Shows what a re-read produced; not called for `undefined` (nothing to show). */
  publish: (outcome: T, manual: boolean) => void;
}

/**
 * Runs re-reads one at a time. A request that arrives while one runs is remembered and runs once
 * more afterwards (any number of them collapse into one), and it aborts the running re-read's
 * `signal`, so a retry wait or a failure that the newer read will replace ends at once. No
 * `vscode` import, so it can be unit tested.
 */
export class ReloadRunner<T> {
  private running = false;
  private queued = false;
  private disposed = false;
  private current: AbortController | undefined;
  /** A user's request that nothing published has answered yet: an automatic one must not downgrade it. */
  private manual = false;

  constructor(private readonly options: ReloadRunnerOptions<T>) {}

  /** A re-read is wanted: runs it now, or once more after the one running. */
  async run(request: { manual?: boolean } = {}): Promise<void> {
    if (request.manual) {
      this.manual = true;
    }
    if (this.disposed || !(await this.options.ready()) || this.disposed) {
      return;
    }
    if (this.running) {
      this.queued = true;
      this.current?.abort();
      return;
    }
    this.running = true;
    try {
      do {
        this.queued = false;
        const controller = new AbortController();
        this.current = controller;
        this.options.onStart();
        const manual = this.manual;
        const outcome = await this.options.reload(controller.signal, manual);
        if (this.disposed) {
          break;
        }
        if (outcome !== undefined) {
          // A request that arrived meanwhile keeps its flag for the run it queued.
          if (manual && !this.queued) {
            this.manual = false;
          }
          this.options.publish(outcome, manual);
        }
      } while (this.queued && !this.disposed);
    } finally {
      this.running = false;
      this.current = undefined;
    }
  }

  /** Stops: the running re-read is aborted, and nothing more runs or is published. */
  dispose(): void {
    this.disposed = true;
    this.current?.abort();
  }
}
