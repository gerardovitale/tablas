import * as assert from 'assert';
import { ReloadRunner, ReloadScheduler, reloadRetry, retryReload } from '../../src/reloadScheduler';

/** A manual clock: timers fire only when the test advances time. */
function makeHarness(options: { busy?: () => boolean; maxWaitMs?: number; minIntervalMs?: number } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const log: string[] = [];
  const scheduler = new ReloadScheduler({
    debounceMs: 750,
    maxWaitMs: options.maxWaitMs ?? 30_000,
    minIntervalMs: options.minIntervalMs,
    isWriteInProgress: async () => options.busy?.() ?? false,
    reload: async () => {
      log.push('reload');
    },
    onWaiting: () => {
      log.push('waiting');
    },
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    now: () => now,
  });
  /** Moves the clock forward, firing due timers (and letting their async work settle). */
  async function advance(ms: number): Promise<void> {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) {
        break;
      }
      now = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    now = target;
  }
  return { scheduler, log, advance, pending: () => timers.size };
}

describe('ReloadScheduler', () => {
  it('reloads once after the quiet period', async () => {
    const { scheduler, log, advance } = makeHarness();
    scheduler.notify();
    await advance(749);
    assert.deepStrictEqual(log, []);
    await advance(1);
    assert.deepStrictEqual(log, ['reload']);
  });

  it('collapses a burst of events into one reload', async () => {
    const { scheduler, log, advance } = makeHarness();
    scheduler.notify();
    await advance(500);
    scheduler.notify();
    await advance(500);
    scheduler.notify();
    await advance(749);
    assert.deepStrictEqual(log, []);
    await advance(1);
    assert.deepStrictEqual(log, ['reload']);
    await advance(10_000);
    assert.deepStrictEqual(log, ['reload']);
  });

  it('waits while a write is in progress, then reloads once it is done', async () => {
    let busy = true;
    const { scheduler, log, advance } = makeHarness({ busy: () => busy });
    scheduler.notify();
    await advance(750);
    await advance(750);
    assert.deepStrictEqual(log, ['waiting', 'waiting']);
    busy = false;
    await advance(750);
    assert.deepStrictEqual(log, ['waiting', 'waiting', 'reload']);
  });

  it('gives up waiting after maxWaitMs so a crashed writer cannot keep the view stale', async () => {
    const { scheduler, log, advance } = makeHarness({ busy: () => true });
    scheduler.notify();
    await advance(29_000);
    assert.ok(!log.includes('reload'));
    await advance(2_000);
    assert.strictEqual(log.filter((entry) => entry === 'reload').length, 1);
  });

  it('starts a fresh wait budget for the next burst', async () => {
    let busy = false;
    const { scheduler, log, advance } = makeHarness({ busy: () => busy });
    scheduler.notify();
    await advance(750);
    assert.deepStrictEqual(log, ['reload']);
    busy = true;
    scheduler.notify();
    await advance(750);
    assert.deepStrictEqual(log, ['reload', 'waiting']);
  });

  it('reloads by maxWaitMs under a writer that never pauses', async () => {
    const { scheduler, log, advance } = makeHarness({ maxWaitMs: 5_000 });
    for (let elapsed = 0; elapsed < 5_000; elapsed += 500) {
      scheduler.notify();
      await advance(500);
    }
    assert.deepStrictEqual(log, ['reload']);
  });

  it('still reloads when events go on past the deadline inside the minimum interval', async () => {
    const { scheduler, log, advance } = makeHarness({ maxWaitMs: 2_000, minIntervalMs: 5_000 });
    scheduler.notify();
    await advance(750);
    for (let elapsed = 0; elapsed < 10_000; elapsed += 500) {
      scheduler.notify();
      await advance(500);
    }
    assert.ok(log.length >= 2, String(log));
  });

  it('keeps reloads minIntervalMs apart', async () => {
    const { scheduler, log, advance } = makeHarness({ minIntervalMs: 5_000 });
    scheduler.notify();
    await advance(750);
    scheduler.notify();
    await advance(4_999);
    assert.deepStrictEqual(log, ['reload']);
    await advance(1);
    assert.deepStrictEqual(log, ['reload', 'reload']);
  });

  it('does nothing after dispose', async () => {
    const { scheduler, log, advance, pending } = makeHarness();
    scheduler.notify();
    scheduler.dispose();
    assert.strictEqual(pending(), 0);
    scheduler.notify();
    await advance(5_000);
    assert.deepStrictEqual(log, []);
  });

  it('treats a failing write check as "not busy"', async () => {
    const log: string[] = [];
    let fire: (() => void) | undefined;
    const scheduler = new ReloadScheduler({
      debounceMs: 1,
      maxWaitMs: 10,
      isWriteInProgress: () => Promise.reject(new Error('stat failed')),
      reload: async () => {
        log.push('reload');
      },
      onWaiting: () => undefined,
      setTimer: (fn) => {
        fire = fn;
        return 1;
      },
      clearTimer: () => undefined,
    });
    scheduler.notify();
    fire?.();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(log, ['reload']);
  });
});

describe('retryReload', () => {
  type Outcome = { ok: boolean; retryable?: boolean; n: number };

  /** An attempt that answers with `results` in turn, and a sleep that only records the wait. */
  function harness(results: Array<Outcome | undefined>, signal?: AbortSignal) {
    const slept: number[] = [];
    let attempts = 0;
    const run = () =>
      retryReload<Outcome>(async () => results[attempts++], {
        failed: (o) => !o.ok,
        retryable: (o) => o.retryable !== false,
        signal,
        delaysMs: [1000, 3000],
        sleep: async (ms) => {
          slept.push(ms);
        },
      });
    return { run, slept, attempts: () => attempts };
  }

  it('does not wait when the first attempt works', async () => {
    const h = harness([{ ok: true, n: 1 }]);
    assert.deepStrictEqual(await h.run(), { ok: true, n: 1 });
    assert.deepStrictEqual(h.slept, []);
  });

  it('tries again after a failure and returns the success, so no failure is shown', async () => {
    const h = harness([{ ok: false, n: 1 }, { ok: true, n: 2 }]);
    assert.deepStrictEqual(await h.run(), { ok: true, n: 2 });
    assert.deepStrictEqual(h.slept, [1000]);
  });

  it('gives up after the last delay with the last failure', async () => {
    const h = harness([{ ok: false, n: 1 }, { ok: false, n: 2 }, { ok: false, n: 3 }, { ok: true, n: 4 }]);
    assert.deepStrictEqual(await h.run(), { ok: false, n: 3 });
    assert.deepStrictEqual(h.slept, [1000, 3000]);
    assert.strictEqual(h.attempts(), 3);
  });

  it('does not retry a failure that cannot pass', async () => {
    const h = harness([{ ok: false, retryable: false, n: 1 }, { ok: true, n: 2 }]);
    assert.deepStrictEqual(await h.run(), { ok: false, retryable: false, n: 1 });
    assert.strictEqual(h.attempts(), 1);
  });

  it('waits for an asynchronous verdict (the provider looks at the file again)', async () => {
    let attempts = 0;
    const outcome = await retryReload<Outcome>(async () => ({ ok: ++attempts > 1, n: attempts }), {
      failed: (o) => !o.ok,
      retryable: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return true;
      },
      delaysMs: [0],
      sleep: async () => undefined,
    });
    assert.deepStrictEqual(outcome, { ok: true, n: 2 });
  });

  it('gives up quietly once the signal is aborted, before or after a wait', async () => {
    const controller = new AbortController();
    controller.abort();
    const before = harness([{ ok: false, n: 1 }, { ok: true, n: 2 }], controller.signal);
    assert.strictEqual(await before.run(), undefined);
    assert.deepStrictEqual(before.slept, []);

    const during = new AbortController();
    let attempts = 0;
    const outcome = await retryReload<Outcome>(async () => ({ ok: ++attempts > 1, n: attempts }), {
      failed: (o) => !o.ok,
      retryable: () => true,
      signal: during.signal,
      delaysMs: [1000],
      sleep: async () => {
        during.abort(); // e.g. a newer refresh arrived during the wait
      },
    });
    assert.strictEqual(outcome, undefined);
    assert.strictEqual(attempts, 1);
  });

  it('passes on an attempt that had nothing to do', async () => {
    const h = harness([undefined, { ok: true, n: 2 }]);
    assert.strictEqual(await h.run(), undefined);
    assert.strictEqual(h.attempts(), 1);
  });

  it('waits on real timers by default', async () => {
    const original = reloadRetry.delaysMs;
    reloadRetry.delaysMs = [1];
    try {
      let attempts = 0;
      const outcome = await retryReload(async () => ({ ok: ++attempts > 1 }), {
        failed: (o) => !o.ok,
        retryable: () => true,
      });
      assert.deepStrictEqual(outcome, { ok: true });
      assert.strictEqual(attempts, 2);
    } finally {
      reloadRetry.delaysMs = original;
    }
  });

  it('ends a real wait at once when the signal is aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const running = retryReload(async () => ({ ok: false }), {
      failed: (o) => !o.ok,
      retryable: () => true,
      signal: controller.signal,
      delaysMs: [60_000],
    });
    setTimeout(() => controller.abort(), 10);
    assert.strictEqual(await running, undefined);
    assert.ok(Date.now() - started < 1000, 'not the full minute');
  });
});

describe('ReloadRunner', () => {
  /** A runner whose re-reads wait until the test releases them, recording what happens. */
  function harness(options: { ready?: () => boolean } = {}) {
    const log: string[] = [];
    const signals: AbortSignal[] = [];
    const releases: Array<(outcome: string | undefined) => void> = [];
    const runner = new ReloadRunner<string>({
      ready: async () => options.ready?.() ?? true,
      reload: (signal) => {
        signals.push(signal);
        log.push('reload');
        return new Promise((resolve) => releases.push(resolve));
      },
      onStart: () => log.push('start'),
      publish: (outcome) => log.push(`publish ${outcome}`),
    });
    /** Lets the oldest waiting re-read finish with `outcome`, then lets the runner move on. */
    async function release(outcome: string | undefined): Promise<void> {
      await settle();
      releases.shift()?.(outcome);
      await settle();
    }
    return { runner, log, signals, release };
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('runs a re-read and publishes what it produced', async () => {
    const { runner, log, release } = harness();
    const done = runner.run();
    await release('a');
    await done;
    assert.deepStrictEqual(log, ['start', 'reload', 'publish a']);
  });

  it('collapses requests that arrive during a re-read into one more, and aborts the running one', async () => {
    const { runner, log, signals, release } = harness();
    const first = runner.run();
    await settle();
    await Promise.all([runner.run(), runner.run(), runner.run()]);
    assert.strictEqual(signals[0].aborted, true, 'its retry waits end at once');
    await release('old');
    await release('new');
    await first;
    assert.deepStrictEqual(log, ['start', 'reload', 'publish old', 'start', 'reload', 'publish new']);
    assert.strictEqual(signals[1].aborted, false);
  });

  it('publishes nothing for a re-read that had nothing to show, and still runs the waiting one', async () => {
    const { runner, log, release } = harness();
    const first = runner.run();
    await settle();
    await runner.run();
    await release(undefined);
    await release('b');
    await first;
    assert.deepStrictEqual(log, ['start', 'reload', 'start', 'reload', 'publish b']);
  });

  it('does nothing until there is something to re-read', async () => {
    let ready = false;
    const { runner, log, release } = harness({ ready: () => ready });
    await runner.run();
    assert.deepStrictEqual(log, []);
    ready = true;
    const done = runner.run();
    await release('c');
    await done;
    assert.deepStrictEqual(log, ['start', 'reload', 'publish c']);
  });

  it('stops on dispose: the running re-read is aborted, nothing is published, nothing more runs', async () => {
    const { runner, log, signals, release } = harness();
    const first = runner.run();
    await settle();
    await runner.run(); // queued
    runner.dispose();
    assert.strictEqual(signals[0].aborted, true);
    await release('late');
    await first;
    await runner.run();
    assert.deepStrictEqual(log, ['start', 'reload']);
  });
});

describe('ReloadRunner manual requests', () => {
  it('keeps the manual flag when an automatic request aborts or joins it', async () => {
    const seen: boolean[] = [];
    const finish: Array<(value: string | undefined) => void> = [];
    const runner = new ReloadRunner<string>({
      ready: async () => true,
      reload: (_signal, manual) => {
        seen.push(manual);
        return new Promise((resolve) => finish.push(resolve));
      },
      onStart: () => undefined,
      publish: () => undefined,
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const first = runner.run({ manual: true });
    await settle();
    await runner.run(); // arrives while it runs
    finish[0](undefined); // aborted: nothing published
    await settle();
    finish[1]('new');
    await first;
    const next = runner.run();
    await settle();
    finish[2]('newer');
    await next;
    assert.deepStrictEqual(seen, [true, true, false]);
  });
});
