# task-scheduler

A robust, dependency-free, in-process **DAG task/job scheduler** for TypeScript/Node. Define tasks with dependencies, and the scheduler runs them in topological order under a configurable concurrency limit — with retries, backoff, per-task timeouts, cancellation, failure propagation, lifecycle hooks, and a detailed run report.

All non-determinism (time and randomness) is **injected**, so the scheduler is fully reproducible and can be unit-tested deterministically with a fake clock and a seeded RNG.

## Features

- **DAG modeling** — tasks with ids, dependencies, async work functions, and per-task priority.
- **Cycle detection** — cyclic graphs are rejected at construction time with a `CycleError` that reports the offending path. Dangling and duplicate ids are rejected too.
- **Topological scheduling** — a task runs only after *all* of its dependencies have succeeded.
- **Concurrency control** — a configurable `max-parallelism` cap with a priority-ordered ready queue. The number of in-flight tasks never exceeds the limit.
- **Priority ordering** — among ready tasks, higher `priority` runs first; ties break by insertion order for deterministic scheduling.
- **Retries with backoff** — `fixed` or `exponential` backoff, optional `maxDelayMs` cap, optional jitter (via an injectable RNG — no `Math.random` in core logic), and a per-task `isRetryable` predicate.
- **Per-task timeouts** — measured by the injected clock (no wall-clock in core logic). On timeout the task's `AbortSignal` fires and the attempt fails with a `TimeoutError` (which may itself be retried).
- **Cancellation** — an `AbortSignal`-style run signal prevents not-yet-started tasks from running and propagates cancellation to in-flight tasks and their dependents.
- **Failure policy** — a failed task fails its *transitive* dependents (marked `skipped`), while independent branches keep running. Per-task results and errors are collected.
- **Hooks** — `onStart`, `onSuccess`, `onRetry`, `onFailure`, `onSkip`. Hook exceptions are isolated and can never corrupt a run.
- **Run report** — per-task status, attempts (with durations and outcomes), and aggregate buckets (`succeeded` / `failed` / `skipped` / `cancelled`).

## Install / build / test

Requires **Node 22+**.

```bash
npm install      # install dev dependencies
npm run build    # compile TypeScript to dist/ (strict)
npm test         # run the vitest suite
```

Other scripts: `npm run typecheck` (no emit), `npm run test:watch`, `npm run clean`.

## Usage

### Defining and running a DAG

```ts
import { Scheduler } from 'task-scheduler';

const scheduler = Scheduler.fromDefinitions([
  { id: 'fetch', run: async () => fetchRows() },
  {
    id: 'transform',
    deps: ['fetch'],
    run: async (ctx) => transform(ctx.deps.get('fetch')),
  },
  {
    id: 'load',
    deps: ['transform'],
    run: async (ctx) => load(ctx.deps.get('transform')),
  },
]);

const report = await scheduler.run({ concurrency: 4 });

console.log(report.ok);          // true if every task succeeded
console.log(report.succeeded);   // ['fetch', 'transform', 'load']
console.log(report.results.get('load')?.value);
```

A task's `run` receives a `TaskContext` exposing:

- `taskId`, `attempt` (1-indexed),
- `deps` — a `Map` of successful dependency values,
- `signal` — an `AbortSignal` that fires on cancellation or timeout,
- `clock` — the injected clock; use `ctx.clock.sleep(ms, ctx.signal)` instead of `setTimeout` so timeouts and cancellation interrupt your waits.

### Retries, backoff, and timeouts

```ts
const scheduler = Scheduler.fromDefinitions([
  {
    id: 'call-api',
    timeoutMs: 5_000,
    retry: {
      maxAttempts: 4,          // initial attempt + up to 3 retries
      backoff: 'exponential',  // 'fixed' | 'exponential'
      baseDelayMs: 200,
      factor: 2,               // 200ms, 400ms, 800ms ...
      maxDelayMs: 5_000,       // cap any single delay
      jitter: 0.5,             // randomize within [delay*0.5, delay]
      isRetryable: (err) => !(err instanceof FatalError),
    },
    run: async (ctx) => callApi({ signal: ctx.signal }),
  },
]);
```

### Cancellation

```ts
const controller = new AbortController();
const runPromise = scheduler.run({ concurrency: 8, signal: controller.signal });

// later — e.g. on shutdown:
controller.abort();

const report = await runPromise; // tasks not yet finished become 'cancelled'
```

### Reading the report

```ts
const report = await scheduler.run({ concurrency: 4 });

for (const [id, result] of report.results) {
  console.log(id, result.status, `${result.attempts.length} attempt(s)`, `${result.durationMs}ms`);
  if (result.status === 'failed') console.error(id, result.error);
}
```

Each `TaskResult` has a `status` of `success`, `failed`, `skipped`, or `cancelled`, the produced `value` (on success) or `error`, and an `attempts` array recording every attempt's `outcome` (`success` / `error` / `timeout` / `cancelled`), start/end clock times, and duration.

## Architecture

The library is split into small, independently testable modules:

| Module           | Responsibility |
| ---------------- | -------------- |
| `src/types.ts`   | All public types: tasks, policies, context, results, report, hooks, `Clock`, `Rng`. |
| `src/errors.ts`  | Structured error classes (`CycleError`, `TimeoutError`, `DependencyFailedError`, …). |
| `src/clock.ts`   | `SystemClock`/`DefaultRng` (production) and `FakeClock`/`SeededRng` (deterministic test doubles). |
| `src/graph.ts`   | `TaskGraph`: validation, duplicate/dangling-edge checks, Kahn topological sort, cycle reconstruction, transitive-dependent analysis. |
| `src/retry.ts`   | Pure backoff math: delay computation, jitter, retry eligibility. |
| `src/executor.ts`| Runs a *single* task to a terminal state: retry loop, per-attempt timeout, abort handling. |
| `src/scheduler.ts`| Orchestration: ready queue, concurrency dispatch, failure/skip propagation, report assembly. |
| `src/hooks.ts`   | Isolated hook invocation. |

The clean split between `executor.ts` (one task) and `scheduler.ts` (the whole graph) is deliberate: the executor never touches the graph or the concurrency model, and the scheduler never touches retry/timeout mechanics.

## Semantics

### Concurrency & scheduling

- A task becomes **ready** when every dependency has reached `success`.
- Ready tasks are dispatched in priority order (higher first; ties by insertion order) up to `concurrency` simultaneous tasks.
- The in-flight count is strictly bounded by `concurrency`. The scheduler awaits the next completion before dispatching more work.

### Retries & backoff

- `maxAttempts` counts the initial attempt, so `maxAttempts: 1` disables retries.
- The delay before attempt *n* (for *n ≥ 2*) is `baseDelayMs` (fixed) or `baseDelayMs * factor^(n-2)` (exponential), capped by `maxDelayMs`.
- Jitter randomizes the delay within `[delay * (1 - jitter), delay]` using the injected RNG.
- `isRetryable(error, attempt)` can stop retries early (e.g. for non-transient errors).

### Timeouts

- A timeout is measured with the injected clock. When it elapses, the task's `AbortSignal` aborts and the attempt fails with `TimeoutError`.
- A timed-out attempt is treated like any other failure for retry purposes, so a flaky-slow task can recover on a later attempt.

### Cancellation

- Aborting the run signal aborts every in-flight task's `signal` and prevents any not-yet-started task from running.
- Cancelled tasks (and their dependents) are reported with status `cancelled`.

### Failure propagation

- A `failed` task marks all of its **transitive** dependents `skipped` (with a `DependencyFailedError` recording the cause).
- Independent branches are unaffected and continue to completion.
- `report.ok` is `true` only when *every* task succeeded.

## Determinism & testing

Nothing in the core touches `Date.now`, `setTimeout`, or `Math.random`. Tests inject a `FakeClock` (virtual time advanced explicitly) and a `SeededRng` (reproducible jitter), which makes it possible to assert exact ordering, concurrency caps, retry/backoff timing, timeout behavior, cancellation, and failure propagation without any real waiting. See `test/` for examples.

## References

- Kahn, A. B. (1962). *Topological sorting of large networks.* Communications of the ACM.
- AWS Architecture Blog — *Exponential Backoff and Jitter.*
- WHATWG DOM Standard — `AbortController` / `AbortSignal`.

## License

MIT — see [LICENSE](./LICENSE).
