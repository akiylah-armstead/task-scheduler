/**
 * Single-task execution: retries, per-attempt timeout, and cancellation.
 *
 * The executor knows how to run ONE task to a terminal state. It does not know
 * about the graph, the ready queue, or concurrency — that lives in the
 * scheduler. Keeping this boundary sharp makes both pieces independently
 * testable.
 */

import type {
  AttemptRecord,
  Clock,
  Rng,
  SchedulerHooks,
  TaskContext,
  TaskId,
  TaskResult,
} from './types.js';
import type { TaskNode } from './graph.js';
import {
  AbortError,
  CancelledError,
  TimeoutError,
  isAbortError,
} from './errors.js';
import {
  canRetry,
  delayBeforeAttempt,
  resolveRetryPolicy,
} from './retry.js';
import { callHook } from './hooks.js';

/** Inputs needed to execute a single task. */
export interface ExecuteTaskParams {
  readonly node: TaskNode;
  /** Successful values of this task's direct dependencies. */
  readonly depValues: ReadonlyMap<TaskId, unknown>;
  readonly clock: Clock;
  readonly rng: Rng;
  readonly hooks: SchedulerHooks;
  /** Run-level signal that aborts every in-flight task on cancellation. */
  readonly runSignal: AbortSignal;
}

/**
 * Run a single task to completion, honoring its retry policy, timeout, and the
 * run-level abort signal. Returns a terminal {@link TaskResult} with status
 * either `success`, `failed`, or `cancelled`.
 *
 * The function never throws for ordinary task failures; structural/programmer
 * errors (e.g. an invalid retry policy) still throw eagerly.
 */
export async function executeTask(
  params: ExecuteTaskParams,
): Promise<TaskResult> {
  const { node, depValues, clock, rng, hooks, runSignal } = params;
  const policy = resolveRetryPolicy(node.def.retry);
  const timeoutMs = node.def.timeoutMs ?? 0;

  const attempts: AttemptRecord[] = [];
  const taskStartedAt = clock.now();

  // If the run was already cancelled before we got here, short-circuit.
  if (runSignal.aborted) {
    return cancelledResult(node.id, attempts, taskStartedAt, clock.now());
  }

  let attempt = 0;
  for (;;) {
    attempt += 1;
    const startedAt = clock.now();

    callHook(hooks.onStart, { taskId: node.id, attempt, at: startedAt });

    const outcome = await runOneAttempt({
      node,
      depValues,
      clock,
      attempt,
      timeoutMs,
      runSignal,
    });

    const endedAt = clock.now();
    const record: AttemptRecord = {
      attempt,
      startedAt,
      endedAt,
      durationMs: endedAt - startedAt,
      outcome: outcome.kind,
      ...(outcome.kind === 'success' ? {} : { error: outcome.error }),
    };
    attempts.push(record);

    if (outcome.kind === 'success') {
      callHook(hooks.onSuccess, {
        taskId: node.id,
        attempt,
        at: endedAt,
        value: outcome.value,
      });
      return {
        taskId: node.id,
        status: 'success',
        value: outcome.value,
        attempts,
        startedAt: taskStartedAt,
        endedAt,
        durationMs: endedAt - taskStartedAt,
      };
    }

    // Cancellation always wins and is never retried.
    if (outcome.kind === 'cancelled') {
      callHook(hooks.onSkip, {
        taskId: node.id,
        at: endedAt,
        reason: 'cancelled',
      });
      return cancelledResult(node.id, attempts, taskStartedAt, endedAt);
    }

    // `error` or `timeout`: decide whether to retry.
    const retryable = canRetry(policy, attempt, outcome.error);
    if (!retryable) {
      callHook(hooks.onFailure, {
        taskId: node.id,
        attempt,
        at: endedAt,
        error: outcome.error,
      });
      return {
        taskId: node.id,
        status: 'failed',
        error: outcome.error,
        attempts,
        startedAt: taskStartedAt,
        endedAt,
        durationMs: endedAt - taskStartedAt,
      };
    }

    // Schedule the retry after a (possibly jittered) backoff delay.
    const delayMs = delayBeforeAttempt(policy, attempt + 1, rng);
    callHook(hooks.onRetry, {
      taskId: node.id,
      attempt,
      nextAttempt: attempt + 1,
      delayMs,
      at: endedAt,
      error: outcome.error,
    });

    if (delayMs > 0) {
      try {
        await clock.sleep(delayMs, runSignal);
      } catch (err) {
        if (isAbortError(err) || err instanceof AbortError) {
          // Cancelled while waiting to retry.
          const at = clock.now();
          callHook(hooks.onSkip, {
            taskId: node.id,
            at,
            reason: 'cancelled',
          });
          return cancelledResult(node.id, attempts, taskStartedAt, at);
        }
        throw err;
      }
    }
  }
}

type AttemptOutcome =
  | { kind: 'success'; value: unknown }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout'; error: unknown }
  | { kind: 'cancelled'; error: unknown };

interface RunOneAttemptParams {
  readonly node: TaskNode;
  readonly depValues: ReadonlyMap<TaskId, unknown>;
  readonly clock: Clock;
  readonly attempt: number;
  readonly timeoutMs: number;
  readonly runSignal: AbortSignal;
}

/**
 * Run a single attempt. Wires up a composite {@link AbortController} that fires
 * when either the run is cancelled or the per-task timeout elapses, then races
 * the task body against that signal.
 */
async function runOneAttempt(
  params: RunOneAttemptParams,
): Promise<AttemptOutcome> {
  const { node, depValues, clock, attempt, timeoutMs, runSignal } = params;

  const controller = new AbortController();
  const reasons = { timedOut: false, cancelled: false };

  // Propagate run-level cancellation into the per-attempt controller.
  const onRunAbort = (): void => {
    reasons.cancelled = true;
    controller.abort(new AbortError('run cancelled'));
  };
  if (runSignal.aborted) {
    onRunAbort();
  } else {
    runSignal.addEventListener('abort', onRunAbort, { once: true });
  }

  // Arm the timeout via the injected clock so tests control it deterministically.
  const timeoutController = new AbortController();
  let timeoutPromise: Promise<void> | undefined;
  if (timeoutMs > 0 && !controller.signal.aborted) {
    timeoutPromise = clock
      .sleep(timeoutMs, timeoutController.signal)
      .then(() => {
        if (!controller.signal.aborted) {
          reasons.timedOut = true;
          controller.abort(new TimeoutError(node.id, timeoutMs));
        }
      })
      .catch(() => {
        // Timeout sleep aborted because the task already settled — ignore.
      });
  }

  const ctx: TaskContext = {
    taskId: node.id,
    attempt,
    deps: depValues as ReadonlyMap<TaskId, never>,
    signal: controller.signal,
    clock,
  };

  try {
    const value = await Promise.resolve(node.def.run(ctx));
    // The task resolved. If it ignored an abort that already fired, honor the
    // abort reason rather than the (now-stale) value.
    if (controller.signal.aborted) {
      return classifyAbort(reasons, node.id, timeoutMs);
    }
    return { kind: 'success', value };
  } catch (err) {
    if (controller.signal.aborted) {
      return classifyAbort(reasons, node.id, timeoutMs, err);
    }
    return { kind: 'error', error: err };
  } finally {
    runSignal.removeEventListener('abort', onRunAbort);
    // Cancel the timeout sleep so the fake clock does not keep a stray timer.
    timeoutController.abort();
    if (timeoutPromise) await timeoutPromise.catch(() => undefined);
  }
}

function classifyAbort(
  reasons: { timedOut: boolean; cancelled: boolean },
  taskId: TaskId,
  timeoutMs: number,
  thrown?: unknown,
): AttemptOutcome {
  if (reasons.cancelled) {
    return { kind: 'cancelled', error: new AbortError('run cancelled') };
  }
  if (reasons.timedOut) {
    return { kind: 'timeout', error: new TimeoutError(taskId, timeoutMs) };
  }
  // Aborted for some other reason the task surfaced itself.
  return { kind: 'error', error: thrown ?? new AbortError() };
}

function cancelledResult(
  taskId: TaskId,
  attempts: AttemptRecord[],
  startedAt: number,
  endedAt: number,
): TaskResult {
  return {
    taskId,
    status: 'cancelled',
    error: new CancelledError(taskId),
    attempts,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
  };
}
