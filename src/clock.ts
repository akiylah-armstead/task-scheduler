/**
 * Clock and RNG implementations.
 *
 * The {@link SystemClock} and {@link DefaultRng} are the production defaults.
 * The {@link FakeClock} and {@link SeededRng} provide fully deterministic
 * substitutes that tests inject to drive time and randomness explicitly.
 */

import type { Clock, Rng } from './types.js';
import { AbortError, isAbortError } from './errors.js';

/** Real clock backed by `Date.now` and `setTimeout`. */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(toAbortError(signal.reason));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);

      const onAbort = (): void => {
        clearTimeout(timer);
        reject(toAbortError(signal?.reason));
      };

      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** Default RNG delegating to `Math.random`. Never used by core scheduling. */
export class DefaultRng implements Rng {
  next(): number {
    return Math.random();
  }
}

interface ScheduledTimer {
  readonly id: number;
  readonly fireAt: number;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  settled: boolean;
}

/**
 * A deterministic clock whose time only advances when the test explicitly calls
 * {@link FakeClock.advance} or {@link FakeClock.tickToNext}.
 *
 * `sleep` registers a pending timer that fires when virtual time reaches its
 * deadline. Because timers are settled via microtask-draining `advance`, tests
 * can assert exact ordering and timing of retries and timeouts.
 */
export class FakeClock implements Clock {
  private current: number;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];

  constructor(startAt = 0) {
    this.current = startAt;
  }

  now(): number {
    return this.current;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms < 0) {
      throw new RangeError(`sleep() requires ms >= 0, received ${ms}`);
    }
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(toAbortError(signal.reason));
        return;
      }

      const timer: ScheduledTimer = {
        id: this.nextId++,
        fireAt: this.current + ms,
        resolve,
        reject,
        ...(signal ? { signal } : {}),
        settled: false,
      };

      if (signal) {
        const onAbort = (): void => {
          if (timer.settled) return;
          timer.settled = true;
          this.timers = this.timers.filter((t) => t !== timer);
          reject(toAbortError(signal.reason));
        };
        (timer as { onAbort?: () => void }).onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.timers.push(timer);
    });
  }

  /** Number of timers currently waiting to fire. */
  get pending(): number {
    return this.timers.filter((t) => !t.settled).length;
  }

  /** Clock time of the earliest pending timer, or `undefined` if none. */
  nextDeadline(): number | undefined {
    let min: number | undefined;
    for (const t of this.timers) {
      if (t.settled) continue;
      if (min === undefined || t.fireAt < min) min = t.fireAt;
    }
    return min;
  }

  /**
   * Advance virtual time by `ms`, firing every timer whose deadline falls within
   * the new interval. Between each batch of fired timers the microtask queue is
   * drained so that chained `await`s (and any new timers they register) settle
   * before time advances further. Returns once virtual time has reached
   * `start + ms` and no more timers are due within that window.
   */
  async advance(ms: number): Promise<void> {
    if (ms < 0) {
      throw new RangeError(`advance() requires ms >= 0, received ${ms}`);
    }
    const target = this.current + ms;

    // Fire timers in deadline order, draining microtasks between batches so
    // that work scheduled by a resolved sleep can register follow-on timers.
    for (;;) {
      const due = this.timers
        .filter((t) => !t.settled && t.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);

      if (due.length === 0) break;

      const batchTime = due[0]!.fireAt;
      this.current = batchTime;

      for (const timer of due) {
        if (timer.settled || timer.fireAt > batchTime) continue;
        timer.settled = true;
        if (timer.signal && timer.onAbort) {
          timer.signal.removeEventListener('abort', timer.onAbort);
        }
        timer.resolve();
      }
      this.timers = this.timers.filter((t) => !t.settled);

      // Let resolved sleeps run their continuations before the next batch.
      await drainMicrotasks();
    }

    this.current = target;
    await drainMicrotasks();
  }

  /**
   * Advance directly to the next pending deadline (if any) and fire it. Returns
   * `true` if a timer was due and fired, `false` if there were no pending
   * timers. Useful for stepping through a retry schedule one delay at a time.
   */
  async tickToNext(): Promise<boolean> {
    const next = this.nextDeadline();
    if (next === undefined) return false;
    await this.advance(next - this.current);
    return true;
  }

  /**
   * Advance until there are no pending timers, in deadline order. Guards against
   * runaway loops with a configurable step budget.
   */
  async runAll(maxSteps = 100_000): Promise<void> {
    let steps = 0;
    while (this.pending > 0) {
      if (steps++ > maxSteps) {
        throw new Error(
          `FakeClock.runAll exceeded ${maxSteps} steps; possible infinite timer loop`,
        );
      }
      // eslint-disable-next-line no-await-in-loop
      await this.tickToNext();
    }
  }
}

/**
 * A small, fully deterministic RNG (Mulberry32). Given the same seed it always
 * produces the same sequence, which keeps jitter assertions stable in tests.
 */
export class SeededRng implements Rng {
  private state: number;

  constructor(seed = 0x9e3779b9) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

/** Resolve a microtask so awaited continuations can run. */
function drainMicrotasks(): Promise<void> {
  return Promise.resolve();
}

function toAbortError(reason: unknown): unknown {
  if (reason !== undefined && isAbortError(reason)) return reason;
  if (reason instanceof Error) return reason;
  return new AbortError();
}
