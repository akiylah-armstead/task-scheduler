/**
 * Retry backoff computation.
 *
 * Pure functions that translate a {@link RetryPolicy} plus an attempt number
 * into a concrete delay. Jitter is applied via an injected {@link Rng} so that
 * the delays are deterministic in tests.
 */

import type { RetryPolicy, Rng } from './types.js';

/** Normalized retry policy with all defaults resolved. */
export interface ResolvedRetryPolicy {
  readonly maxAttempts: number;
  readonly backoff: 'fixed' | 'exponential';
  readonly baseDelayMs: number;
  readonly factor: number;
  readonly maxDelayMs: number;
  readonly jitter: number;
  readonly isRetryable: (error: unknown, attempt: number) => boolean;
}

const NO_RETRY: ResolvedRetryPolicy = {
  maxAttempts: 1,
  backoff: 'fixed',
  baseDelayMs: 0,
  factor: 2,
  maxDelayMs: Number.POSITIVE_INFINITY,
  jitter: 0,
  isRetryable: () => true,
};

/** Resolve an optional {@link RetryPolicy} into a fully specified one. */
export function resolveRetryPolicy(policy?: RetryPolicy): ResolvedRetryPolicy {
  if (!policy) return NO_RETRY;

  if (policy.maxAttempts < 1 || !Number.isInteger(policy.maxAttempts)) {
    throw new RangeError(
      `retry.maxAttempts must be an integer >= 1, received ${policy.maxAttempts}`,
    );
  }
  if (policy.baseDelayMs < 0) {
    throw new RangeError(
      `retry.baseDelayMs must be >= 0, received ${policy.baseDelayMs}`,
    );
  }
  const jitter = policy.jitter ?? 0;
  if (jitter < 0 || jitter > 1) {
    throw new RangeError(`retry.jitter must be in [0, 1], received ${jitter}`);
  }
  const factor = policy.factor ?? 2;
  if (factor <= 0) {
    throw new RangeError(`retry.factor must be > 0, received ${factor}`);
  }

  return {
    maxAttempts: policy.maxAttempts,
    backoff: policy.backoff,
    baseDelayMs: policy.baseDelayMs,
    factor,
    maxDelayMs: policy.maxDelayMs ?? Number.POSITIVE_INFINITY,
    jitter,
    isRetryable: policy.isRetryable ?? (() => true),
  };
}

/**
 * Compute the base (pre-jitter) delay for a retry that will produce `attempt`
 * (the upcoming attempt number, 1-indexed). The delay before attempt N is the
 * delay associated with having just finished attempt N-1.
 *
 * For exponential backoff the delay before attempt `n` (n >= 2) is
 * `baseDelayMs * factor^(n-2)`, capped at `maxDelayMs`.
 */
export function baseDelayFor(
  policy: ResolvedRetryPolicy,
  upcomingAttempt: number,
): number {
  if (upcomingAttempt <= 1) return 0;
  const exponent = upcomingAttempt - 2;
  const raw =
    policy.backoff === 'exponential'
      ? policy.baseDelayMs * policy.factor ** exponent
      : policy.baseDelayMs;
  return Math.min(raw, policy.maxDelayMs);
}

/**
 * Apply jitter to a base delay using the injected RNG. The result lies within
 * `[base * (1 - jitter), base]`, mirroring the common "full jitter towards the
 * floor" approach. With `jitter === 0` the base delay is returned unchanged.
 */
export function applyJitter(
  base: number,
  jitter: number,
  rng: Rng,
): number {
  if (jitter <= 0 || base <= 0) return base;
  const r = rng.next(); // [0, 1)
  const min = base * (1 - jitter);
  return min + (base - min) * r;
}

/**
 * Convenience: compute the concrete (jittered) delay before `upcomingAttempt`.
 */
export function delayBeforeAttempt(
  policy: ResolvedRetryPolicy,
  upcomingAttempt: number,
  rng: Rng,
): number {
  const base = baseDelayFor(policy, upcomingAttempt);
  return applyJitter(base, policy.jitter, rng);
}

/** Whether another attempt is permitted after `completedAttempt`. */
export function canRetry(
  policy: ResolvedRetryPolicy,
  completedAttempt: number,
  error: unknown,
): boolean {
  if (completedAttempt >= policy.maxAttempts) return false;
  return policy.isRetryable(error, completedAttempt);
}
