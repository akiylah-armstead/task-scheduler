/**
 * The scheduler orchestrates execution of a whole {@link TaskGraph}.
 *
 * Responsibilities:
 *  - maintain a priority-ordered ready queue of tasks whose dependencies have
 *    all succeeded;
 *  - dispatch ready tasks up to a configurable concurrency limit;
 *  - on task completion, unblock dependents or propagate failure/skip downstream;
 *  - honor run-level cancellation;
 *  - assemble a final {@link RunReport}.
 *
 * All time and randomness flow through the injected {@link Clock} and {@link Rng}
 * so an entire run is reproducible under a fake clock.
 */

import type {
  Clock,
  Rng,
  RunReport,
  SchedulerHooks,
  SchedulerOptions,
  TaskDefinition,
  TaskId,
  TaskResult,
} from './types.js';
import { TaskGraph } from './graph.js';
import { DefaultRng, SystemClock } from './clock.js';
import { executeTask } from './executor.js';
import { callHook } from './hooks.js';
import {
  AbortError,
  CancelledError,
  DependencyFailedError,
  SchedulerError,
} from './errors.js';

interface PendingTask {
  readonly id: TaskId;
  /** Count of dependencies not yet successfully completed. */
  remainingDeps: number;
}

/**
 * A reusable scheduler bound to an immutable graph. A single instance can be run
 * multiple times; each {@link Scheduler.run} produces an independent report.
 */
export class Scheduler {
  private readonly graph: TaskGraph;

  constructor(graph: TaskGraph) {
    this.graph = graph;
  }

  /** Build a scheduler directly from task definitions. */
  static fromDefinitions(defs: readonly TaskDefinition[]): Scheduler {
    return new Scheduler(TaskGraph.from(defs));
  }

  /** The validated graph this scheduler runs. */
  get taskGraph(): TaskGraph {
    return this.graph;
  }

  /**
   * Execute the graph and resolve with a {@link RunReport}. Never rejects for
   * task-level failures; only structural/programmer errors propagate.
   */
  async run(options: SchedulerOptions): Promise<RunReport> {
    if (options.concurrency < 1 || !Number.isInteger(options.concurrency)) {
      throw new RangeError(
        `concurrency must be an integer >= 1, received ${options.concurrency}`,
      );
    }
    return new Run(this.graph, options).execute();
  }
}

/**
 * Encapsulates the mutable state of a single execution. A fresh instance is
 * created per {@link Scheduler.run} call so runs never share state.
 */
class Run {
  private readonly graph: TaskGraph;
  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly hooks: SchedulerHooks;
  private readonly concurrency: number;

  private readonly runController = new AbortController();
  private externalAbortHandler?: () => void;
  private readonly externalSignal?: AbortSignal;

  /** Tasks not yet dispatched, by id. */
  private readonly pending = new Map<TaskId, PendingTask>();
  /** Priority-ordered ids whose dependencies have all succeeded. */
  private readonly ready: TaskId[] = [];
  /** Ids currently executing. */
  private readonly inFlight = new Set<TaskId>();
  /** Terminal results, by id. */
  private readonly results = new Map<TaskId, TaskResult>();
  /** Successful dependency values, by id (only for succeeded tasks). */
  private readonly values = new Map<TaskId, unknown>();

  private settledCount = 0;

  constructor(graph: TaskGraph, options: SchedulerOptions) {
    this.graph = graph;
    this.clock = options.clock ?? new SystemClock();
    this.rng = options.rng ?? new DefaultRng();
    this.hooks = options.hooks ?? {};
    this.concurrency = options.concurrency;
    if (options.signal) {
      this.externalSignal = options.signal;
    }
  }

  async execute(): Promise<RunReport> {
    const startedAt = this.clock.now();

    // Wire external cancellation into the internal run controller.
    if (this.externalSignal) {
      if (this.externalSignal.aborted) {
        this.runController.abort(new AbortError('run cancelled'));
      } else {
        this.externalAbortHandler = (): void => {
          this.runController.abort(new AbortError('run cancelled'));
        };
        this.externalSignal.addEventListener('abort', this.externalAbortHandler, {
          once: true,
        });
      }
    }

    // Seed pending counts and the initial ready set in topological order.
    for (const id of this.graph.order) {
      const deps = this.graph.depsOf(id);
      this.pending.set(id, { id, remainingDeps: deps.length });
    }
    for (const id of this.graph.order) {
      const p = this.pending.get(id)!;
      if (p.remainingDeps === 0) this.enqueueReady(id);
    }

    // If the run is already cancelled, every task is cancelled outright.
    if (this.runController.signal.aborted) {
      this.cancelAllPending();
    }

    try {
      await this.loop();
    } finally {
      if (this.externalSignal && this.externalAbortHandler) {
        this.externalSignal.removeEventListener(
          'abort',
          this.externalAbortHandler,
        );
      }
    }

    const endedAt = this.clock.now();
    return this.buildReport(startedAt, endedAt);
  }

  /**
   * Main dispatch loop. Repeatedly fills the in-flight set up to the concurrency
   * limit, then awaits the next completion. Terminates when every task has a
   * terminal result.
   */
  private async loop(): Promise<void> {
    const total = this.graph.size;
    const completions = new Set<Promise<void>>();

    const spawn = (id: TaskId): void => {
      this.inFlight.add(id);
      const p = this.dispatch(id).finally(() => {
        completions.delete(p);
      });
      completions.add(p);
    };

    while (this.settledCount < total) {
      // Fill available concurrency slots from the ready queue.
      while (
        this.inFlight.size < this.concurrency &&
        this.ready.length > 0
      ) {
        const id = this.ready.shift()!;
        spawn(id);
      }

      if (completions.size === 0) {
        // Nothing in flight and nothing ready. If tasks remain pending the run
        // was cancelled (or fully skipped); settle them and stop.
        if (this.settledCount < total) {
          this.cancelAllPending();
        }
        break;
      }

      // Wait for at least one in-flight task to settle, then re-evaluate.
      // eslint-disable-next-line no-await-in-loop
      await Promise.race(completions);
    }

    // Drain any stragglers (e.g. a final batch dispatched right before exit).
    if (completions.size > 0) {
      await Promise.all(completions);
    }
  }

  /** Execute a single ready task and fold its result back into run state. */
  private async dispatch(id: TaskId): Promise<void> {
    const node = this.graph.node(id);
    const depValues = new Map<TaskId, unknown>();
    for (const dep of node.deps) {
      if (this.values.has(dep)) depValues.set(dep, this.values.get(dep));
    }

    const result = await executeTask({
      node,
      depValues,
      clock: this.clock,
      rng: this.rng,
      hooks: this.hooks,
      runSignal: this.runController.signal,
    });

    this.inFlight.delete(id);
    this.settle(id, result);

    if (result.status === 'success') {
      this.values.set(id, result.value);
      this.onDependencySucceeded(id);
    } else if (result.status === 'cancelled') {
      this.propagateFailure(id, 'cancelled');
    } else {
      // `executeTask` only ever yields success/failed/cancelled.
      this.propagateFailure(id, 'failed');
    }
  }

  /** Decrement dependents' remaining-dep counts and enqueue newly-ready ones. */
  private onDependencySucceeded(id: TaskId): void {
    for (const dependent of this.graph.dependentsOf(id)) {
      const p = this.pending.get(dependent);
      if (!p) continue; // already settled
      p.remainingDeps -= 1;
      if (p.remainingDeps === 0) {
        // Do not start it if the run is being cancelled.
        if (this.runController.signal.aborted) {
          this.skipCancelled(dependent);
        } else {
          this.enqueueReady(dependent);
        }
      }
    }
  }

  /**
   * Mark every transitive dependent of a failed/cancelled task as skipped. The
   * direct cause is recorded so reports can explain the skip.
   */
  private propagateFailure(
    causeId: TaskId,
    causeStatus: 'failed' | 'cancelled',
  ): void {
    for (const dependent of this.graph.transitiveDependents(causeId)) {
      if (this.results.has(dependent)) continue;
      const p = this.pending.get(dependent);
      if (!p) continue;

      // Remove from the ready queue if it was already queued.
      const idx = this.ready.indexOf(dependent);
      if (idx >= 0) this.ready.splice(idx, 1);

      const at = this.clock.now();
      if (causeStatus === 'cancelled') {
        callHook(this.hooks.onSkip, {
          taskId: dependent,
          at,
          reason: 'cancelled',
          cause: causeId,
        });
        this.settle(dependent, this.skippedResult(dependent, at, 'cancelled', causeId));
      } else {
        callHook(this.hooks.onSkip, {
          taskId: dependent,
          at,
          reason: 'dependency-failed',
          cause: causeId,
        });
        this.settle(
          dependent,
          this.skippedResult(dependent, at, 'dependency-failed', causeId),
        );
      }
    }
  }

  /** Settle every still-pending task as cancelled (used on run cancellation). */
  private cancelAllPending(): void {
    for (const id of this.graph.order) {
      if (this.results.has(id) || this.inFlight.has(id)) continue;
      this.skipCancelled(id);
    }
    this.ready.length = 0;
  }

  private skipCancelled(id: TaskId): void {
    const at = this.clock.now();
    const idx = this.ready.indexOf(id);
    if (idx >= 0) this.ready.splice(idx, 1);
    callHook(this.hooks.onSkip, { taskId: id, at, reason: 'cancelled' });
    this.settle(id, {
      taskId: id,
      status: 'cancelled',
      error: new CancelledError(id),
      attempts: [],
      startedAt: at,
      endedAt: at,
      durationMs: 0,
    });
  }

  private skippedResult(
    id: TaskId,
    at: number,
    reason: 'dependency-failed' | 'cancelled',
    cause: TaskId,
  ): TaskResult {
    const error =
      reason === 'cancelled'
        ? new CancelledError(id)
        : new DependencyFailedError(id, cause);
    return {
      taskId: id,
      status: reason === 'cancelled' ? 'cancelled' : 'skipped',
      error,
      attempts: [],
      startedAt: at,
      endedAt: at,
      durationMs: 0,
    };
  }

  private enqueueReady(id: TaskId): void {
    // Insert maintaining priority order (higher first), ties by insertion order.
    const node = this.graph.node(id);
    let insertAt = this.ready.length;
    for (let i = 0; i < this.ready.length; i++) {
      const other = this.graph.node(this.ready[i]!);
      if (
        node.priority > other.priority ||
        (node.priority === other.priority && node.order < other.order)
      ) {
        insertAt = i;
        break;
      }
    }
    this.ready.splice(insertAt, 0, id);
  }

  private settle(id: TaskId, result: TaskResult): void {
    if (this.results.has(id)) return;
    this.results.set(id, result);
    this.pending.delete(id);
    this.settledCount += 1;
  }

  private buildReport(startedAt: number, endedAt: number): RunReport {
    const succeeded: TaskId[] = [];
    const failed: TaskId[] = [];
    const skipped: TaskId[] = [];
    const cancelled: TaskId[] = [];

    // Report in topological order for stable, readable output.
    for (const id of this.graph.order) {
      const r = this.results.get(id);
      if (!r) {
        // Defensive: should never happen once the loop terminates.
        throw new SchedulerError(`Task "${id}" has no result after run`);
      }
      switch (r.status) {
        case 'success':
          succeeded.push(id);
          break;
        case 'failed':
          failed.push(id);
          break;
        case 'skipped':
          skipped.push(id);
          break;
        case 'cancelled':
          cancelled.push(id);
          break;
      }
    }

    const ordered = new Map<TaskId, TaskResult>();
    for (const id of this.graph.order) ordered.set(id, this.results.get(id)!);

    return {
      ok: failed.length === 0 && skipped.length === 0 && cancelled.length === 0,
      results: ordered,
      succeeded,
      failed,
      skipped,
      cancelled,
      startedAt,
      endedAt,
      durationMs: endedAt - startedAt,
    };
  }
}
