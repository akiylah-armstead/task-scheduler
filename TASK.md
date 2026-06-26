# Extension Tasks

This repository is a **complete, polished reference implementation** of a DAG task scheduler. The build is clean under `tsc --strict`, and the full `vitest` suite passes (`npm test`). There is no planted bug and there are no stubs — every feature described in the README is implemented and tested.

Use it as a starting point for the following self-contained extension tasks. Each is independently achievable and comes with acceptance criteria. Keep the existing determinism discipline: **no `Date.now`, `setTimeout`, or `Math.random` in `src/` core logic** — route everything through the injected `Clock` and `Rng`.

---

## Task 1 — Result caching / memoization

**Goal.** Allow a task to declare a cache key so that, within a run (and optionally across runs via a pluggable store), its successful result is reused instead of re-executed.

**Suggested design.**
- Extend `TaskDefinition` with an optional `cacheKey?: string` (or `cacheKey?: (ctx) => string`).
- Add a `CacheStore` interface (`get(key)` / `set(key, value)`) with an in-memory default and the option to inject an external store via `SchedulerOptions`.
- On dispatch, if a cached value exists for the key, settle the task as `success` with that value and a synthetic zero-attempt record flagged as a cache hit.

**Acceptance criteria.**
- A task with a cache hit does **not** invoke its `run` function.
- Cache hits still unblock dependents and thread the cached value through `ctx.deps`.
- The report distinguishes cache hits (e.g. an `attempts` entry with `outcome: 'cache-hit'` or a boolean on `TaskResult`).
- New deterministic tests cover hit, miss, and cross-run reuse with an injected store.

---

## Task 2 — Persistent journal & crash-resume

**Goal.** Record task outcomes to a pluggable journal so an interrupted run can resume without repeating already-succeeded tasks.

**Suggested design.**
- Define a `Journal` interface (`append(entry)` / `load()`), with a JSON-file and in-memory implementation. Keep all I/O behind the interface so core logic stays pure.
- On `run`, replay the journal to pre-mark succeeded tasks as complete (seeding their values) before scheduling begins.
- Append an entry whenever a task reaches a terminal state.

**Acceptance criteria.**
- Given a journal in which task `A` already succeeded, a resumed run skips `A`'s `run` function but still treats `A`'s dependents as runnable.
- A run that crashes (simulated by aborting mid-way) leaves a journal that, when replayed, completes the remaining tasks exactly once.
- Tests use an in-memory journal and a fake clock; no real filesystem required in the unit tests.

---

## Task 3 — Resource pools / weighted concurrency

**Goal.** Beyond a single global concurrency cap, support named resource pools so tasks can declare resource costs (e.g. `{ cpu: 2, db: 1 }`) and the scheduler only dispatches a task when every pool has capacity.

**Suggested design.**
- Add `resources?: Record<string, number>` to `TaskDefinition` and `pools?: Record<string, number>` to `SchedulerOptions`.
- In the dispatch loop, a ready task may start only if each requested pool has enough remaining capacity; otherwise it waits. Acquire on start, release on settle.
- Preserve priority ordering and avoid starvation/deadlock (a task whose demand exceeds total pool capacity should fail fast with a clear error at validation time).

**Acceptance criteria.**
- The sum of in-flight tasks' demands never exceeds any pool's capacity (assert with a tracking probe).
- The global `concurrency` cap still applies on top of pool limits.
- A task requesting more than a pool's total capacity is rejected up front.
- Deterministic tests assert that weighted tasks serialize correctly under a fake clock.

---

## Task 4 — Dynamic task spawning

**Goal.** Let a running task contribute new tasks to the graph (a common need for fan-out workloads where the work set is discovered at runtime).

**Suggested design.**
- Give `TaskContext` a `spawn(def: TaskDefinition)` method that registers a new task whose dependencies must already exist (including the spawning task itself).
- The scheduler integrates spawned tasks into the pending/ready bookkeeping, re-running cycle/dependency validation incrementally so a spawn can never introduce a cycle.
- The run completes only when the original *and* all dynamically spawned tasks have settled.

**Acceptance criteria.**
- A parent task can spawn N children that all run, respecting concurrency and priority.
- Spawning a task that would create a cycle or reference an unknown dependency throws synchronously from `spawn`.
- The final report includes spawned tasks with correct statuses.
- Failure propagation still holds: if a spawned task fails, its dependents are skipped.

---

### Working agreement

- Add tests alongside any new feature; `npm test` must stay green.
- `npm run build` must remain clean under strict TypeScript.
- Keep modules small and the executor/scheduler boundary intact.
