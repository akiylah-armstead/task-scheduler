/**
 * Public entry point for the task-scheduler library.
 *
 * @packageDocumentation
 *
 * @example Defining and running a DAG
 * ```ts
 * import { Scheduler } from 'task-scheduler';
 *
 * const scheduler = Scheduler.fromDefinitions([
 *   { id: 'fetch', run: async () => fetchData() },
 *   { id: 'parse', deps: ['fetch'], run: async (ctx) => parse(ctx.deps.get('fetch')) },
 *   { id: 'save', deps: ['parse'], run: async (ctx) => save(ctx.deps.get('parse')) },
 * ]);
 *
 * const report = await scheduler.run({ concurrency: 4 });
 * console.log(report.ok, report.succeeded);
 * ```
 */

export { Scheduler } from './scheduler.js';
export { TaskGraph } from './graph.js';
export type { TaskNode } from './graph.js';

export {
  SystemClock,
  DefaultRng,
  FakeClock,
  SeededRng,
} from './clock.js';

export { executeTask } from './executor.js';
export type { ExecuteTaskParams } from './executor.js';

export {
  resolveRetryPolicy,
  baseDelayFor,
  applyJitter,
  delayBeforeAttempt,
  canRetry,
} from './retry.js';
export type { ResolvedRetryPolicy } from './retry.js';

export {
  SchedulerError,
  GraphError,
  CycleError,
  UnknownDependencyError,
  TimeoutError,
  AbortError,
  DependencyFailedError,
  CancelledError,
  isAbortError,
} from './errors.js';

export type {
  TaskId,
  BackoffKind,
  RetryPolicy,
  TaskContext,
  TaskFn,
  TaskDefinition,
  TaskStatus,
  AttemptRecord,
  TaskResult,
  RunReport,
  SchedulerHooks,
  Clock,
  Rng,
  SchedulerOptions,
} from './types.js';
