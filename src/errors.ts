/**
 * Error types used throughout the scheduler.
 *
 * Each error carries enough structured context to drive control flow and to be
 * reported back to callers without string parsing.
 */

/** Base class for all scheduler-originated errors. */
export class SchedulerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    // Maintain a clean prototype chain across transpilation targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Thrown when constructing a graph that is malformed (e.g. duplicate ids). */
export class GraphError extends SchedulerError {}

/**
 * Thrown when a graph contains a dependency cycle. The {@link cycle} property
 * lists the task ids forming the cycle in order, with the first id repeated at
 * the end to make the loop explicit.
 */
export class CycleError extends GraphError {
  readonly cycle: readonly string[];

  constructor(cycle: readonly string[]) {
    super(`Cycle detected: ${cycle.join(' -> ')}`);
    this.cycle = cycle;
  }
}

/** Thrown when a task references a dependency id that does not exist. */
export class UnknownDependencyError extends GraphError {
  readonly taskId: string;
  readonly dependencyId: string;

  constructor(taskId: string, dependencyId: string) {
    super(`Task "${taskId}" depends on unknown task "${dependencyId}"`);
    this.taskId = taskId;
    this.dependencyId = dependencyId;
  }
}

/** Thrown when a task attempt exceeds its configured timeout. */
export class TimeoutError extends SchedulerError {
  readonly taskId: string;
  readonly timeoutMs: number;

  constructor(taskId: string, timeoutMs: number) {
    super(`Task "${taskId}" timed out after ${timeoutMs}ms`);
    this.taskId = taskId;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Rejection reason used when an {@link AbortSignal} fires. Mirrors the DOM
 * `AbortError` shape so callers can treat scheduler cancellation uniformly.
 */
export class AbortError extends SchedulerError {
  constructor(message = 'The operation was aborted') {
    super(message);
  }
}

/**
 * Raised when a task is skipped because one of its transitive dependencies
 * failed (or was itself skipped/cancelled).
 */
export class DependencyFailedError extends SchedulerError {
  readonly taskId: string;
  readonly dependencyId: string;

  constructor(taskId: string, dependencyId: string) {
    super(
      `Task "${taskId}" was skipped because dependency "${dependencyId}" did not succeed`,
    );
    this.taskId = taskId;
    this.dependencyId = dependencyId;
  }
}

/** Raised against tasks that never started because the run was cancelled. */
export class CancelledError extends SchedulerError {
  readonly taskId: string;

  constructor(taskId: string) {
    super(`Task "${taskId}" was cancelled before it started`);
    this.taskId = taskId;
  }
}

/** Type guard for {@link AbortError}-like rejections (ours or the DOM's). */
export function isAbortError(error: unknown): boolean {
  if (error instanceof AbortError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}
