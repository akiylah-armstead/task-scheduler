/**
 * Core type definitions for the DAG task scheduler.
 *
 * The scheduler is built around a small set of explicit, side-effect-free
 * abstractions. All non-determinism (time, randomness) is injected so that the
 * scheduler can be driven deterministically in tests. See {@link Clock} and
 * {@link Rng}.
 */

/** Opaque identifier for a task within a single graph. */
export type TaskId = string;

/**
 * Backoff strategy used when scheduling a retry.
 *
 * - `fixed`: every retry waits the same `baseDelayMs`.
 * - `exponential`: the nth retry (1-indexed) waits
 *   `baseDelayMs * factor^(attempt-1)`, capped at `maxDelayMs`.
 */
export type BackoffKind = 'fixed' | 'exponential';

/**
 * Per-task retry configuration.
 *
 * `maxAttempts` counts the total number of attempts including the first one, so
 * `maxAttempts: 1` means "no retries" and `maxAttempts: 3` means "up to two
 * retries after the initial attempt".
 */
export interface RetryPolicy {
  /** Total attempts including the first. Must be >= 1. */
  readonly maxAttempts: number;
  /** Backoff strategy. Defaults to `fixed` when omitted at the task level. */
  readonly backoff: BackoffKind;
  /** Base delay in milliseconds. Must be >= 0. */
  readonly baseDelayMs: number;
  /** Growth factor for exponential backoff. Ignored for `fixed`. Default 2. */
  readonly factor?: number;
  /** Upper bound on a single delay in milliseconds. */
  readonly maxDelayMs?: number;
  /**
   * Jitter ratio in [0, 1]. The computed delay `d` is randomized within
   * `[d * (1 - jitter), d]` using the injected RNG. `0` disables jitter.
   */
  readonly jitter?: number;
  /**
   * Predicate deciding whether a given error is retryable. When it returns
   * `false`, the task fails immediately regardless of remaining attempts.
   * Defaults to "all errors are retryable".
   */
  readonly isRetryable?: (error: unknown, attempt: number) => boolean;
}

/**
 * Context handed to every task's work function.
 *
 * It exposes the results of the task's direct dependencies, the injected clock,
 * and a per-task {@link AbortSignal} that fires on cancellation or timeout.
 */
export interface TaskContext<R = unknown> {
  /** The id of the task being executed. */
  readonly taskId: TaskId;
  /** 1-indexed attempt number for the current execution. */
  readonly attempt: number;
  /**
   * Successful results of the task's direct dependencies, keyed by dependency
   * id. Only present when the dependency produced a value.
   */
  readonly deps: ReadonlyMap<TaskId, R>;
  /** Signal that aborts on cancellation or per-task timeout. */
  readonly signal: AbortSignal;
  /** Injected clock (use instead of `Date.now`/`setTimeout` in task code). */
  readonly clock: Clock;
}

/** The async unit of work associated with a task. */
export type TaskFn<R = unknown> = (ctx: TaskContext) => Promise<R> | R;

/** Definition of a single task before it is added to a graph. */
export interface TaskDefinition<R = unknown> {
  /** Unique id within the graph. */
  readonly id: TaskId;
  /** Ids of tasks that must succeed before this one runs. */
  readonly deps?: readonly TaskId[];
  /** The work to perform. */
  readonly run: TaskFn<R>;
  /**
   * Scheduling priority among ready tasks. Higher numbers run first. Ties are
   * broken by insertion order to keep scheduling deterministic. Default 0.
   */
  readonly priority?: number;
  /** Per-task retry policy. When omitted, the task is attempted exactly once. */
  readonly retry?: RetryPolicy;
  /**
   * Per-task timeout in milliseconds measured by the injected clock. When the
   * timeout elapses the task's signal aborts and the attempt fails with a
   * {@link TimeoutError}. `0` or omitted disables the timeout.
   */
  readonly timeoutMs?: number;
}

/** Terminal status of a task after a run completes. */
export type TaskStatus =
  | 'success'
  | 'failed'
  | 'skipped'
  | 'cancelled';

/** Records a single attempt of a task. */
export interface AttemptRecord {
  /** 1-indexed attempt number. */
  readonly attempt: number;
  /** Clock time the attempt started. */
  readonly startedAt: number;
  /** Clock time the attempt settled. */
  readonly endedAt: number;
  /** Duration in milliseconds (`endedAt - startedAt`). */
  readonly durationMs: number;
  /** Outcome of this individual attempt. */
  readonly outcome: 'success' | 'error' | 'timeout' | 'cancelled';
  /** Error captured when the attempt did not succeed. */
  readonly error?: unknown;
}

/** Per-task result in the final {@link RunReport}. */
export interface TaskResult<R = unknown> {
  readonly taskId: TaskId;
  readonly status: TaskStatus;
  /** Value produced on success. */
  readonly value?: R;
  /** Final error when the task failed. */
  readonly error?: unknown;
  /** All attempts in order. */
  readonly attempts: readonly AttemptRecord[];
  /** Clock time the task was first picked up, if it ever started. */
  readonly startedAt?: number;
  /** Clock time the task reached a terminal state. */
  readonly endedAt?: number;
  /** Total wall time across the task's lifecycle, by the injected clock. */
  readonly durationMs?: number;
}

/** Aggregate outcome of a whole run. */
export interface RunReport {
  /** `true` when every task reached `success`. */
  readonly ok: boolean;
  /** Per-task results keyed by task id. */
  readonly results: ReadonlyMap<TaskId, TaskResult>;
  /** Convenience buckets. */
  readonly succeeded: readonly TaskId[];
  readonly failed: readonly TaskId[];
  readonly skipped: readonly TaskId[];
  readonly cancelled: readonly TaskId[];
  /** Clock time the run began. */
  readonly startedAt: number;
  /** Clock time the run finished. */
  readonly endedAt: number;
  /** Total run duration by the injected clock. */
  readonly durationMs: number;
}

/**
 * Lifecycle hooks. Every hook is optional and invoked synchronously by the
 * executor. Hook exceptions are swallowed so a misbehaving observer cannot
 * corrupt the run; they never affect task outcomes.
 */
export interface SchedulerHooks {
  onStart?: (info: { taskId: TaskId; attempt: number; at: number }) => void;
  onSuccess?: (info: {
    taskId: TaskId;
    attempt: number;
    at: number;
    value: unknown;
  }) => void;
  onRetry?: (info: {
    taskId: TaskId;
    attempt: number;
    nextAttempt: number;
    delayMs: number;
    at: number;
    error: unknown;
  }) => void;
  onFailure?: (info: {
    taskId: TaskId;
    attempt: number;
    at: number;
    error: unknown;
  }) => void;
  onSkip?: (info: {
    taskId: TaskId;
    at: number;
    reason: 'dependency-failed' | 'cancelled';
    cause?: TaskId;
  }) => void;
}

/**
 * Injectable clock. The scheduler never touches `Date.now`, `setTimeout`, or
 * any wall-clock API directly; everything routes through this interface so a
 * fake clock can drive time forward in tests.
 */
export interface Clock {
  /** Current time in milliseconds. */
  now(): number;
  /**
   * Resolve after `ms` milliseconds of clock time. If `signal` aborts first the
   * returned promise rejects with the signal's reason (an {@link AbortError}).
   */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/**
 * Injectable random number generator. Returns a float in `[0, 1)`. Used only
 * for retry jitter; core scheduling logic is otherwise fully deterministic.
 */
export interface Rng {
  next(): number;
}

/** Options controlling a single {@link Scheduler} run. */
export interface SchedulerOptions {
  /** Maximum number of tasks executing concurrently. Must be >= 1. */
  readonly concurrency: number;
  /** Injected clock. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Injected RNG. Defaults to `Math.random`. */
  readonly rng?: Rng;
  /** Lifecycle hooks. */
  readonly hooks?: SchedulerHooks;
  /** Optional external cancellation signal for the whole run. */
  readonly signal?: AbortSignal;
}
