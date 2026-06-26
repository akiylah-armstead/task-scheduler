/**
 * Task graph construction, validation, and topological analysis.
 *
 * A {@link TaskGraph} is an immutable, validated DAG. Construction rejects
 * duplicate ids, dangling dependencies, and cycles up front so the executor can
 * assume a well-formed graph.
 */

import type { TaskDefinition, TaskId } from './types.js';
import { CycleError, GraphError, UnknownDependencyError } from './errors.js';

/** Internal, normalized representation of a single task node. */
export interface TaskNode<R = unknown> {
  readonly id: TaskId;
  readonly def: TaskDefinition<R>;
  /** Direct dependency ids (deduplicated, insertion order preserved). */
  readonly deps: readonly TaskId[];
  /** Ids of tasks that directly depend on this node. */
  readonly dependents: readonly TaskId[];
  /** Scheduling priority (higher runs first). */
  readonly priority: number;
  /** Insertion index, used as a deterministic tiebreaker. */
  readonly order: number;
}

/**
 * An immutable, validated DAG of tasks. Use {@link TaskGraph.from} to build one;
 * it throws on any structural problem so downstream code never sees an invalid
 * graph.
 */
export class TaskGraph {
  private readonly nodes: ReadonlyMap<TaskId, TaskNode>;
  private readonly topoOrder: readonly TaskId[];

  private constructor(
    nodes: ReadonlyMap<TaskId, TaskNode>,
    topoOrder: readonly TaskId[],
  ) {
    this.nodes = nodes;
    this.topoOrder = topoOrder;
  }

  /**
   * Build and validate a graph from a list of task definitions.
   *
   * @throws {GraphError} on duplicate ids.
   * @throws {UnknownDependencyError} when a dependency id is missing.
   * @throws {CycleError} when the dependencies form a cycle.
   */
  static from(defs: readonly TaskDefinition[]): TaskGraph {
    if (defs.length === 0) {
      return new TaskGraph(new Map(), []);
    }

    // 1. Index definitions, rejecting duplicates.
    const byId = new Map<TaskId, TaskDefinition>();
    const order = new Map<TaskId, number>();
    defs.forEach((def, index) => {
      if (def.id === '') {
        throw new GraphError('Task id must be a non-empty string');
      }
      if (byId.has(def.id)) {
        throw new GraphError(`Duplicate task id: "${def.id}"`);
      }
      byId.set(def.id, def);
      order.set(def.id, index);
    });

    // 2. Normalize deps, validate references, and build the dependents index.
    const depsById = new Map<TaskId, TaskId[]>();
    const dependentsById = new Map<TaskId, TaskId[]>();
    for (const def of defs) {
      dependentsById.set(def.id, dependentsById.get(def.id) ?? []);
      const seen = new Set<TaskId>();
      const deps: TaskId[] = [];
      for (const dep of def.deps ?? []) {
        if (dep === def.id) {
          throw new CycleError([def.id, def.id]);
        }
        if (!byId.has(dep)) {
          throw new UnknownDependencyError(def.id, dep);
        }
        if (seen.has(dep)) continue; // ignore duplicate edges
        seen.add(dep);
        deps.push(dep);
        const list = dependentsById.get(dep) ?? [];
        list.push(def.id);
        dependentsById.set(dep, list);
      }
      depsById.set(def.id, deps);
    }

    // 3. Topological sort (Kahn's algorithm) — also detects cycles.
    const topoOrder = TaskGraph.toposort(defs, depsById, dependentsById);

    // 4. Freeze into immutable nodes.
    const nodes = new Map<TaskId, TaskNode>();
    for (const def of defs) {
      nodes.set(def.id, {
        id: def.id,
        def,
        deps: depsById.get(def.id) ?? [],
        dependents: dependentsById.get(def.id) ?? [],
        priority: def.priority ?? 0,
        order: order.get(def.id) ?? 0,
      });
    }

    return new TaskGraph(nodes, topoOrder);
  }

  /**
   * Kahn's algorithm. Produces a deterministic topological order (ties broken by
   * priority then insertion order) and throws {@link CycleError} if any nodes
   * remain unsorted, reconstructing an explicit cycle for the error message.
   */
  private static toposort(
    defs: readonly TaskDefinition[],
    depsById: ReadonlyMap<TaskId, readonly TaskId[]>,
    dependentsById: ReadonlyMap<TaskId, readonly TaskId[]>,
  ): TaskId[] {
    const indegree = new Map<TaskId, number>();
    for (const def of defs) {
      indegree.set(def.id, (depsById.get(def.id) ?? []).length);
    }

    const priorityOf = new Map<TaskId, number>();
    const orderOf = new Map<TaskId, number>();
    defs.forEach((def, index) => {
      priorityOf.set(def.id, def.priority ?? 0);
      orderOf.set(def.id, index);
    });

    const cmp = (a: TaskId, b: TaskId): number => {
      const pa = priorityOf.get(a) ?? 0;
      const pb = priorityOf.get(b) ?? 0;
      if (pa !== pb) return pb - pa; // higher priority first
      return (orderOf.get(a) ?? 0) - (orderOf.get(b) ?? 0);
    };

    // Sorted "ready" set. Small graphs make a re-sorted array perfectly fine.
    const ready: TaskId[] = [];
    for (const def of defs) {
      if ((indegree.get(def.id) ?? 0) === 0) ready.push(def.id);
    }
    ready.sort(cmp);

    const result: TaskId[] = [];
    while (ready.length > 0) {
      const id = ready.shift()!;
      result.push(id);
      for (const dependent of dependentsById.get(id) ?? []) {
        const next = (indegree.get(dependent) ?? 0) - 1;
        indegree.set(dependent, next);
        if (next === 0) {
          // Insert maintaining sort order.
          const insertAt = lowerBound(ready, dependent, cmp);
          ready.splice(insertAt, 0, dependent);
        }
      }
    }

    if (result.length !== defs.length) {
      const cycle = TaskGraph.findCycle(defs, depsById);
      throw new CycleError(cycle);
    }

    return result;
  }

  /**
   * Reconstruct a concrete cycle via iterative DFS over the remaining graph,
   * used only to build a helpful {@link CycleError} message.
   */
  private static findCycle(
    defs: readonly TaskDefinition[],
    depsById: ReadonlyMap<TaskId, readonly TaskId[]>,
  ): TaskId[] {
    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map<TaskId, number>();
    for (const def of defs) color.set(def.id, WHITE);

    const stack: TaskId[] = [];
    const onStack = new Set<TaskId>();

    const dfs = (start: TaskId): TaskId[] | null => {
      // Explicit stack to avoid recursion limits on large graphs.
      const frames: { node: TaskId; iter: number }[] = [
        { node: start, iter: 0 },
      ];
      color.set(start, GRAY);
      stack.push(start);
      onStack.add(start);

      while (frames.length > 0) {
        const frame = frames[frames.length - 1]!;
        const deps = depsById.get(frame.node) ?? [];
        if (frame.iter < deps.length) {
          const next = deps[frame.iter]!;
          frame.iter += 1;
          const c = color.get(next);
          if (c === GRAY) {
            // Found a back edge; slice the current stack from `next`.
            const idx = stack.indexOf(next);
            const cycle = stack.slice(idx);
            cycle.push(next);
            return cycle;
          }
          if (c === WHITE) {
            color.set(next, GRAY);
            stack.push(next);
            onStack.add(next);
            frames.push({ node: next, iter: 0 });
          }
        } else {
          color.set(frame.node, BLACK);
          onStack.delete(frame.node);
          stack.pop();
          frames.pop();
        }
      }
      return null;
    };

    for (const def of defs) {
      if (color.get(def.id) === WHITE) {
        const cycle = dfs(def.id);
        if (cycle) return cycle;
      }
    }
    // Should be unreachable when called after a detected cycle.
    return [];
  }

  /** Whether a task with the given id exists. */
  has(id: TaskId): boolean {
    return this.nodes.has(id);
  }

  /** Look up a node, throwing if absent. */
  node(id: TaskId): TaskNode {
    const node = this.nodes.get(id);
    if (!node) throw new GraphError(`Unknown task: "${id}"`);
    return node;
  }

  /** All node ids in topological order. */
  get order(): readonly TaskId[] {
    return this.topoOrder;
  }

  /** Number of tasks in the graph. */
  get size(): number {
    return this.nodes.size;
  }

  /** Iterate over all nodes (insertion order). */
  values(): IterableIterator<TaskNode> {
    return this.nodes.values();
  }

  /** Direct dependency ids of a task. */
  depsOf(id: TaskId): readonly TaskId[] {
    return this.node(id).deps;
  }

  /** Direct dependent ids of a task. */
  dependentsOf(id: TaskId): readonly TaskId[] {
    return this.node(id).dependents;
  }

  /**
   * Compute the set of all transitive dependents of `id` (everything downstream
   * that would be affected if `id` fails). Excludes `id` itself.
   */
  transitiveDependents(id: TaskId): Set<TaskId> {
    const out = new Set<TaskId>();
    const queue = [...this.dependentsOf(id)];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (out.has(cur)) continue;
      out.add(cur);
      for (const d of this.dependentsOf(cur)) {
        if (!out.has(d)) queue.push(d);
      }
    }
    return out;
  }
}

/** Binary search for the insertion index that keeps `arr` sorted under `cmp`. */
function lowerBound<T>(arr: readonly T[], value: T, cmp: (a: T, b: T) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmp(arr[mid]!, value) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
