import { describe, it, expect } from 'vitest';
import { TaskGraph } from '../src/graph.js';
import {
  CycleError,
  GraphError,
  UnknownDependencyError,
} from '../src/errors.js';
import type { TaskDefinition } from '../src/types.js';

const noop = (): void => undefined;

function def(id: string, deps: string[] = [], priority?: number): TaskDefinition {
  return priority === undefined
    ? { id, deps, run: noop }
    : { id, deps, run: noop, priority };
}

describe('TaskGraph construction', () => {
  it('builds an empty graph', () => {
    const g = TaskGraph.from([]);
    expect(g.size).toBe(0);
    expect(g.order).toEqual([]);
  });

  it('rejects duplicate ids', () => {
    expect(() => TaskGraph.from([def('a'), def('a')])).toThrow(GraphError);
  });

  it('rejects empty ids', () => {
    expect(() => TaskGraph.from([def('')])).toThrow(/non-empty/);
  });

  it('rejects unknown dependencies', () => {
    expect(() => TaskGraph.from([def('a', ['ghost'])])).toThrow(
      UnknownDependencyError,
    );
    try {
      TaskGraph.from([def('a', ['ghost'])]);
    } catch (err) {
      expect(err).toBeInstanceOf(UnknownDependencyError);
      expect((err as UnknownDependencyError).dependencyId).toBe('ghost');
    }
  });

  it('deduplicates repeated edges', () => {
    const g = TaskGraph.from([def('a'), def('b', ['a', 'a'])]);
    expect(g.depsOf('b')).toEqual(['a']);
    expect(g.dependentsOf('a')).toEqual(['b']);
  });
});

describe('cycle detection', () => {
  it('rejects a self-loop', () => {
    expect(() => TaskGraph.from([def('a', ['a'])])).toThrow(CycleError);
  });

  it('rejects a two-node cycle', () => {
    expect(() =>
      TaskGraph.from([def('a', ['b']), def('b', ['a'])]),
    ).toThrow(CycleError);
  });

  it('rejects a longer cycle and reports the path', () => {
    try {
      TaskGraph.from([
        def('a', ['c']),
        def('b', ['a']),
        def('c', ['b']),
      ]);
      throw new Error('expected CycleError');
    } catch (err) {
      expect(err).toBeInstanceOf(CycleError);
      const cycle = (err as CycleError).cycle;
      // First and last element must match, forming a closed loop.
      expect(cycle[0]).toBe(cycle[cycle.length - 1]);
      expect(new Set(cycle).size).toBeGreaterThanOrEqual(3);
    }
  });

  it('accepts a diamond DAG', () => {
    const g = TaskGraph.from([
      def('a'),
      def('b', ['a']),
      def('c', ['a']),
      def('d', ['b', 'c']),
    ]);
    expect(g.size).toBe(4);
  });
});

describe('topological order', () => {
  it('orders dependencies before dependents', () => {
    const g = TaskGraph.from([
      def('d', ['b', 'c']),
      def('b', ['a']),
      def('c', ['a']),
      def('a'),
    ]);
    const order = g.order;
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('b'));
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('c'));
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('d'));
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('d'));
  });

  it('breaks ties among roots by priority then insertion order', () => {
    const g = TaskGraph.from([
      def('low', [], 0),
      def('high', [], 10),
      def('mid', [], 5),
    ]);
    expect(g.order).toEqual(['high', 'mid', 'low']);
  });

  it('uses insertion order for equal priority', () => {
    const g = TaskGraph.from([def('x'), def('y'), def('z')]);
    expect(g.order).toEqual(['x', 'y', 'z']);
  });
});

describe('transitive dependents', () => {
  it('collects everything downstream', () => {
    const g = TaskGraph.from([
      def('a'),
      def('b', ['a']),
      def('c', ['b']),
      def('d', ['a']),
      def('e'),
    ]);
    const downstream = g.transitiveDependents('a');
    expect([...downstream].sort()).toEqual(['b', 'c', 'd']);
    expect(g.transitiveDependents('e').size).toBe(0);
  });
});
