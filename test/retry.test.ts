import { describe, it, expect } from 'vitest';
import {
  resolveRetryPolicy,
  baseDelayFor,
  applyJitter,
  delayBeforeAttempt,
  canRetry,
} from '../src/retry.js';
import { SeededRng } from '../src/clock.js';
import type { Rng } from '../src/types.js';

const constRng = (value: number): Rng => ({ next: () => value });

describe('resolveRetryPolicy', () => {
  it('defaults to a single attempt with no policy', () => {
    const p = resolveRetryPolicy(undefined);
    expect(p.maxAttempts).toBe(1);
    expect(p.baseDelayMs).toBe(0);
  });

  it('validates maxAttempts', () => {
    expect(() =>
      resolveRetryPolicy({ maxAttempts: 0, backoff: 'fixed', baseDelayMs: 0 }),
    ).toThrow(RangeError);
  });

  it('validates jitter range', () => {
    expect(() =>
      resolveRetryPolicy({
        maxAttempts: 2,
        backoff: 'fixed',
        baseDelayMs: 0,
        jitter: 2,
      }),
    ).toThrow(RangeError);
  });

  it('validates factor', () => {
    expect(() =>
      resolveRetryPolicy({
        maxAttempts: 2,
        backoff: 'exponential',
        baseDelayMs: 1,
        factor: 0,
      }),
    ).toThrow(RangeError);
  });
});

describe('baseDelayFor', () => {
  it('returns 0 before the first attempt', () => {
    const p = resolveRetryPolicy({
      maxAttempts: 3,
      backoff: 'fixed',
      baseDelayMs: 100,
    });
    expect(baseDelayFor(p, 1)).toBe(0);
  });

  it('uses a constant delay for fixed backoff', () => {
    const p = resolveRetryPolicy({
      maxAttempts: 5,
      backoff: 'fixed',
      baseDelayMs: 100,
    });
    expect(baseDelayFor(p, 2)).toBe(100);
    expect(baseDelayFor(p, 3)).toBe(100);
    expect(baseDelayFor(p, 4)).toBe(100);
  });

  it('grows geometrically for exponential backoff', () => {
    const p = resolveRetryPolicy({
      maxAttempts: 5,
      backoff: 'exponential',
      baseDelayMs: 100,
      factor: 2,
    });
    expect(baseDelayFor(p, 2)).toBe(100); // 100 * 2^0
    expect(baseDelayFor(p, 3)).toBe(200); // 100 * 2^1
    expect(baseDelayFor(p, 4)).toBe(400); // 100 * 2^2
    expect(baseDelayFor(p, 5)).toBe(800); // 100 * 2^3
  });

  it('caps at maxDelayMs', () => {
    const p = resolveRetryPolicy({
      maxAttempts: 10,
      backoff: 'exponential',
      baseDelayMs: 100,
      factor: 10,
      maxDelayMs: 500,
    });
    expect(baseDelayFor(p, 2)).toBe(100);
    expect(baseDelayFor(p, 3)).toBe(500); // 1000 capped
    expect(baseDelayFor(p, 4)).toBe(500);
  });
});

describe('applyJitter', () => {
  it('returns the base delay when jitter is 0', () => {
    expect(applyJitter(200, 0, constRng(0.5))).toBe(200);
  });

  it('stays within [base*(1-jitter), base]', () => {
    const rng = new SeededRng(99);
    for (let i = 0; i < 200; i++) {
      const out = applyJitter(1000, 0.5, rng);
      expect(out).toBeGreaterThanOrEqual(500);
      expect(out).toBeLessThanOrEqual(1000);
    }
  });

  it('is deterministic given a fixed RNG value', () => {
    // base=1000, jitter=0.5 -> min=500, range=500; r=0 -> 500, r=1 -> 1000.
    expect(applyJitter(1000, 0.5, constRng(0))).toBe(500);
    expect(applyJitter(1000, 0.5, constRng(0.25))).toBe(625);
  });
});

describe('delayBeforeAttempt', () => {
  it('combines backoff and jitter deterministically', () => {
    const p = resolveRetryPolicy({
      maxAttempts: 4,
      backoff: 'exponential',
      baseDelayMs: 100,
      factor: 2,
      jitter: 0.5,
    });
    // upcoming attempt 3 -> base 200, jitter 0.5, r=0 -> 100.
    expect(delayBeforeAttempt(p, 3, constRng(0))).toBe(100);
  });
});

describe('canRetry', () => {
  it('allows retries up to maxAttempts', () => {
    const p = resolveRetryPolicy({
      maxAttempts: 3,
      backoff: 'fixed',
      baseDelayMs: 0,
    });
    expect(canRetry(p, 1, new Error('x'))).toBe(true);
    expect(canRetry(p, 2, new Error('x'))).toBe(true);
    expect(canRetry(p, 3, new Error('x'))).toBe(false);
  });

  it('honors a custom isRetryable predicate', () => {
    const p = resolveRetryPolicy({
      maxAttempts: 5,
      backoff: 'fixed',
      baseDelayMs: 0,
      isRetryable: (err) => (err as Error).message !== 'fatal',
    });
    expect(canRetry(p, 1, new Error('transient'))).toBe(true);
    expect(canRetry(p, 1, new Error('fatal'))).toBe(false);
  });
});
