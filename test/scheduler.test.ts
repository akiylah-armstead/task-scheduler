import { describe, it, expect } from 'vitest';
import { Scheduler } from '../src/scheduler.js';
import { FakeClock, SeededRng } from '../src/clock.js';
import { TimeoutError, DependencyFailedError } from '../src/errors.js';
import type {
  TaskContext,
  TaskDefinition,
  SchedulerOptions,
  Rng,
} from '../src/types.js';

const zeroRng: Rng = { next: () => 0 };

/**
 * Drive a fake clock forward until the run promise resolves. Microtasks are
 * drained between ticks so that timers registered by a resolved sleep become
 * visible before the next advance.
 */
async function pump<T>(runPromise: Promise<T>, clock: FakeClock): Promise<T> {
  let done = false;
  void runPromise.then(() => {
    done = true;
  });
  for (let i = 0; i < 5000 && !done; i++) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
    if (clock.pending > 0) {
      // eslint-disable-next-line no-await-in-loop
      await clock.tickToNext();
    }
  }
  return runPromise;
}

/** Helper: run a scheduler under a fake clock, advancing time until it settles. */
async function runWithClock(
  defs: readonly TaskDefinition[],
  opts: Partial<SchedulerOptions> & { concurrency: number },
  clock: FakeClock,
) {
  const scheduler = Scheduler.fromDefinitions(defs);
  const runPromise = scheduler.run({
    rng: zeroRng,
    ...opts,
    clock,
  });
  return pump(runPromise, clock);
}

describe('topological execution', () => {
  it('runs tasks in dependency order and threads dep values', async () => {
    const clock = new FakeClock(0);
    const log: string[] = [];
    const defs: TaskDefinition[] = [
      { id: 'a', run: () => { log.push('a'); return 1; } },
      {
        id: 'b',
        deps: ['a'],
        run: (ctx: TaskContext) => {
          log.push('b');
          return (ctx.deps.get('a') as number) + 1;
        },
      },
      {
        id: 'c',
        deps: ['b'],
        run: (ctx: TaskContext) => {
          log.push('c');
          return (ctx.deps.get('b') as number) + 1;
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 4 }, clock);
    expect(report.ok).toBe(true);
    expect(log).toEqual(['a', 'b', 'c']);
    expect(report.results.get('c')!.value).toBe(3);
  });

  it('produces a report in topological order', async () => {
    const clock = new FakeClock(0);
    const defs: TaskDefinition[] = [
      { id: 'a', run: () => 0 },
      { id: 'b', deps: ['a'], run: () => 0 },
      { id: 'c', deps: ['a'], run: () => 0 },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    expect([...report.results.keys()]).toEqual(['a', 'b', 'c']);
    expect(report.succeeded).toEqual(['a', 'b', 'c']);
  });
});

describe('concurrency limits', () => {
  it('never exceeds the configured max in flight', async () => {
    const clock = new FakeClock(0);
    let inFlight = 0;
    let peak = 0;

    const make = (id: string): TaskDefinition => ({
      id,
      run: async (ctx: TaskContext) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await ctx.clock.sleep(100, ctx.signal);
        inFlight--;
        return id;
      },
    });

    // 10 independent tasks, concurrency 3.
    const defs = ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'].map(
      make,
    );
    const report = await runWithClock(defs, { concurrency: 3 }, clock);
    expect(report.ok).toBe(true);
    expect(peak).toBe(3);
  });

  it('runs everything serially at concurrency 1', async () => {
    const clock = new FakeClock(0);
    let inFlight = 0;
    let peak = 0;
    const make = (id: string): TaskDefinition => ({
      id,
      run: async (ctx: TaskContext) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await ctx.clock.sleep(10, ctx.signal);
        inFlight--;
      },
    });
    const defs = ['a', 'b', 'c', 'd'].map(make);
    await runWithClock(defs, { concurrency: 1 }, clock);
    expect(peak).toBe(1);
  });
});

describe('priority ordering among ready tasks', () => {
  it('dispatches higher-priority ready tasks first', async () => {
    const clock = new FakeClock(0);
    const startOrder: string[] = [];
    const make = (id: string, priority: number): TaskDefinition => ({
      id,
      priority,
      run: async (ctx: TaskContext) => {
        startOrder.push(id);
        await ctx.clock.sleep(10, ctx.signal);
      },
    });
    // All independent and ready at t0; concurrency 1 forces a strict order.
    const defs = [
      make('low', 1),
      make('high', 100),
      make('mid', 50),
    ];
    await runWithClock(defs, { concurrency: 1 }, clock);
    expect(startOrder).toEqual(['high', 'mid', 'low']);
  });
});

describe('retry and backoff', () => {
  it('retries on failure with exponential backoff timing', async () => {
    const clock = new FakeClock(0);
    const attemptTimes: number[] = [];
    let attempts = 0;
    const defs: TaskDefinition[] = [
      {
        id: 'flaky',
        retry: {
          maxAttempts: 3,
          backoff: 'exponential',
          baseDelayMs: 100,
          factor: 2,
        },
        run: (ctx: TaskContext) => {
          attempts++;
          attemptTimes.push(ctx.clock.now());
          if (attempts < 3) throw new Error('boom');
          return 'ok';
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    expect(report.ok).toBe(true);
    expect(attempts).toBe(3);
    // attempt 1 @ t0, attempt 2 after 100ms, attempt 3 after +200ms = 300.
    expect(attemptTimes).toEqual([0, 100, 300]);
    const result = report.results.get('flaky')!;
    expect(result.attempts).toHaveLength(3);
    expect(result.attempts[0]!.outcome).toBe('error');
    expect(result.attempts[2]!.outcome).toBe('success');
  });

  it('gives up after maxAttempts and marks the task failed', async () => {
    const clock = new FakeClock(0);
    let attempts = 0;
    const defs: TaskDefinition[] = [
      {
        id: 'always',
        retry: { maxAttempts: 2, backoff: 'fixed', baseDelayMs: 50 },
        run: () => {
          attempts++;
          throw new Error('nope');
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    expect(attempts).toBe(2);
    expect(report.ok).toBe(false);
    expect(report.failed).toEqual(['always']);
  });

  it('respects a non-retryable error predicate', async () => {
    const clock = new FakeClock(0);
    let attempts = 0;
    const defs: TaskDefinition[] = [
      {
        id: 'fatal',
        retry: {
          maxAttempts: 5,
          backoff: 'fixed',
          baseDelayMs: 10,
          isRetryable: (err) => (err as Error).message !== 'fatal',
        },
        run: () => {
          attempts++;
          throw new Error('fatal');
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    expect(attempts).toBe(1);
    expect(report.failed).toEqual(['fatal']);
  });

  it('applies jitter deterministically with a seeded RNG', async () => {
    const clock = new FakeClock(0);
    const rng = new SeededRng(42);
    const attemptTimes: number[] = [];
    let attempts = 0;
    const scheduler = Scheduler.fromDefinitions([
      {
        id: 'j',
        retry: {
          maxAttempts: 3,
          backoff: 'fixed',
          baseDelayMs: 1000,
          jitter: 0.5,
        },
        run: (ctx: TaskContext) => {
          attempts++;
          attemptTimes.push(ctx.clock.now());
          if (attempts < 3) throw new Error('x');
          return 'done';
        },
      },
    ]);
    const p = scheduler.run({ concurrency: 1, clock, rng });
    const report = await pump(p, clock);
    expect(report.ok).toBe(true);
    // Delays are within [500, 1000]; assert the spacing falls in range.
    const d1 = attemptTimes[1]! - attemptTimes[0]!;
    const d2 = attemptTimes[2]! - attemptTimes[1]!;
    expect(d1).toBeGreaterThanOrEqual(500);
    expect(d1).toBeLessThanOrEqual(1000);
    expect(d2).toBeGreaterThanOrEqual(500);
    expect(d2).toBeLessThanOrEqual(1000);
  });
});

describe('timeouts', () => {
  it('fails a task that exceeds its timeout', async () => {
    const clock = new FakeClock(0);
    const defs: TaskDefinition[] = [
      {
        id: 'slow',
        timeoutMs: 100,
        run: async (ctx: TaskContext) => {
          await ctx.clock.sleep(1000, ctx.signal);
          return 'never';
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    expect(report.failed).toEqual(['slow']);
    const result = report.results.get('slow')!;
    expect(result.error).toBeInstanceOf(TimeoutError);
    expect(result.attempts[0]!.outcome).toBe('timeout');
  });

  it('retries after a timeout when a policy allows it', async () => {
    const clock = new FakeClock(0);
    let attempts = 0;
    const defs: TaskDefinition[] = [
      {
        id: 'recover',
        timeoutMs: 100,
        retry: { maxAttempts: 2, backoff: 'fixed', baseDelayMs: 0 },
        run: async (ctx: TaskContext) => {
          attempts++;
          if (attempts === 1) {
            await ctx.clock.sleep(1000, ctx.signal); // times out
          }
          return 'ok';
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    expect(attempts).toBe(2);
    expect(report.ok).toBe(true);
    expect(report.results.get('recover')!.attempts[0]!.outcome).toBe('timeout');
  });

  it('does not time out a fast task', async () => {
    const clock = new FakeClock(0);
    const defs: TaskDefinition[] = [
      {
        id: 'fast',
        timeoutMs: 1000,
        run: async (ctx: TaskContext) => {
          await ctx.clock.sleep(10, ctx.signal);
          return 'quick';
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    expect(report.ok).toBe(true);
    expect(report.results.get('fast')!.value).toBe('quick');
  });
});

describe('cancellation', () => {
  it('cancels not-yet-started tasks when the run signal aborts', async () => {
    const clock = new FakeClock(0);
    const controller = new AbortController();
    const started: string[] = [];
    const defs: TaskDefinition[] = [
      {
        id: 'a',
        run: async (ctx: TaskContext) => {
          started.push('a');
          await ctx.clock.sleep(100, ctx.signal);
        },
      },
      { id: 'b', deps: ['a'], run: () => { started.push('b'); } },
    ];

    const scheduler = Scheduler.fromDefinitions(defs);
    const p = scheduler.run({
      concurrency: 1,
      clock,
      rng: zeroRng,
      signal: controller.signal,
    });

    await Promise.resolve();
    await Promise.resolve();
    // Cancel while 'a' is sleeping; 'b' must never start.
    controller.abort();
    const report = await pump(p, clock);

    expect(started).toEqual(['a']);
    expect(report.ok).toBe(false);
    expect(report.results.get('a')!.status).toBe('cancelled');
    expect(report.results.get('b')!.status).toBe('cancelled');
  });

  it('cancels the entire run immediately if signal is pre-aborted', async () => {
    const clock = new FakeClock(0);
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    const defs: TaskDefinition[] = [
      { id: 'a', run: () => { ran = true; } },
      { id: 'b', deps: ['a'], run: () => undefined },
    ];
    const scheduler = Scheduler.fromDefinitions(defs);
    const report = await scheduler.run({
      concurrency: 2,
      clock,
      rng: zeroRng,
      signal: controller.signal,
    });
    expect(ran).toBe(false);
    expect(report.cancelled.sort()).toEqual(['a', 'b']);
  });
});

describe('failure propagation', () => {
  it('skips transitive dependents of a failed task', async () => {
    const clock = new FakeClock(0);
    const ran: string[] = [];
    const defs: TaskDefinition[] = [
      { id: 'a', run: () => { ran.push('a'); throw new Error('fail'); } },
      { id: 'b', deps: ['a'], run: () => { ran.push('b'); } },
      { id: 'c', deps: ['b'], run: () => { ran.push('c'); } },
    ];
    const report = await runWithClock(defs, { concurrency: 2 }, clock);
    expect(ran).toEqual(['a']);
    expect(report.failed).toEqual(['a']);
    expect(report.skipped.sort()).toEqual(['b', 'c']);
    expect(report.results.get('b')!.error).toBeInstanceOf(DependencyFailedError);
  });

  it('lets independent branches continue when one branch fails', async () => {
    const clock = new FakeClock(0);
    const ran: string[] = [];
    const defs: TaskDefinition[] = [
      { id: 'root', run: () => { ran.push('root'); } },
      {
        id: 'bad',
        deps: ['root'],
        run: () => { ran.push('bad'); throw new Error('x'); },
      },
      { id: 'badChild', deps: ['bad'], run: () => { ran.push('badChild'); } },
      { id: 'good', deps: ['root'], run: () => { ran.push('good'); } },
      { id: 'goodChild', deps: ['good'], run: () => { ran.push('goodChild'); } },
    ];
    const report = await runWithClock(defs, { concurrency: 4 }, clock);
    expect(report.succeeded.sort()).toEqual(['good', 'goodChild', 'root']);
    expect(report.failed).toEqual(['bad']);
    expect(report.skipped).toEqual(['badChild']);
    expect(ran).toContain('goodChild');
    expect(ran).not.toContain('badChild');
  });

  it('joins on multiple deps: skips when any dep fails', async () => {
    const clock = new FakeClock(0);
    const defs: TaskDefinition[] = [
      { id: 'a', run: () => 1 },
      { id: 'b', run: () => { throw new Error('b failed'); } },
      { id: 'join', deps: ['a', 'b'], run: () => 'joined' },
    ];
    const report = await runWithClock(defs, { concurrency: 3 }, clock);
    expect(report.succeeded).toEqual(['a']);
    expect(report.failed).toEqual(['b']);
    expect(report.skipped).toEqual(['join']);
  });
});

describe('hooks and report', () => {
  it('fires lifecycle hooks for the full retry cycle', async () => {
    const clock = new FakeClock(0);
    const events: string[] = [];
    let attempts = 0;
    const scheduler = Scheduler.fromDefinitions([
      {
        id: 't',
        retry: { maxAttempts: 2, backoff: 'fixed', baseDelayMs: 10 },
        run: () => {
          attempts++;
          if (attempts === 1) throw new Error('first');
          return 'ok';
        },
      },
    ]);
    const p = scheduler.run({
      concurrency: 1,
      clock,
      rng: zeroRng,
      hooks: {
        onStart: () => events.push('start'),
        onRetry: () => events.push('retry'),
        onSuccess: () => events.push('success'),
        onFailure: () => events.push('failure'),
        onSkip: () => events.push('skip'),
      },
    });
    await pump(p, clock);
    expect(events).toEqual(['start', 'retry', 'start', 'success']);
  });

  it('a throwing hook does not affect the run', async () => {
    const clock = new FakeClock(0);
    const scheduler = Scheduler.fromDefinitions([
      { id: 'a', run: () => 'value' },
    ]);
    const report = await (async () => {
      const p = scheduler.run({
        concurrency: 1,
        clock,
        rng: zeroRng,
        hooks: {
          onSuccess: () => {
            throw new Error('hook blew up');
          },
        },
      });
      return pump(p, clock);
    })();
    expect(report.ok).toBe(true);
    expect(report.results.get('a')!.value).toBe('value');
  });

  it('records attempt counts and durations', async () => {
    const clock = new FakeClock(0);
    const defs: TaskDefinition[] = [
      {
        id: 'work',
        run: async (ctx: TaskContext) => {
          await ctx.clock.sleep(250, ctx.signal);
          return 42;
        },
      },
    ];
    const report = await runWithClock(defs, { concurrency: 1 }, clock);
    const result = report.results.get('work')!;
    expect(result.attempts).toHaveLength(1);
    expect(result.durationMs).toBe(250);
    expect(report.durationMs).toBeGreaterThanOrEqual(250);
  });
});

describe('input validation', () => {
  it('rejects invalid concurrency', async () => {
    const scheduler = Scheduler.fromDefinitions([{ id: 'a', run: () => 0 }]);
    await expect(scheduler.run({ concurrency: 0 })).rejects.toThrow(RangeError);
  });

  it('handles an empty graph', async () => {
    const scheduler = Scheduler.fromDefinitions([]);
    const report = await scheduler.run({ concurrency: 1 });
    expect(report.ok).toBe(true);
    expect(report.results.size).toBe(0);
  });
});
