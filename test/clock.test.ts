import { describe, it, expect } from 'vitest';
import { FakeClock, SeededRng } from '../src/clock.js';
import { isAbortError } from '../src/errors.js';

describe('FakeClock', () => {
  it('starts at the configured time and reports now()', () => {
    const clock = new FakeClock(1000);
    expect(clock.now()).toBe(1000);
  });

  it('resolves a sleep once time advances past its deadline', async () => {
    const clock = new FakeClock(0);
    let resolved = false;
    const p = clock.sleep(100).then(() => {
      resolved = true;
    });
    expect(resolved).toBe(false);
    await clock.advance(50);
    expect(resolved).toBe(false);
    await clock.advance(50);
    await p;
    expect(resolved).toBe(true);
    expect(clock.now()).toBe(100);
  });

  it('fires multiple timers in deadline order', async () => {
    const clock = new FakeClock(0);
    const fired: number[] = [];
    void clock.sleep(30).then(() => fired.push(30));
    void clock.sleep(10).then(() => fired.push(10));
    void clock.sleep(20).then(() => fired.push(20));
    await clock.advance(30);
    expect(fired).toEqual([10, 20, 30]);
  });

  it('tracks pending count and next deadline', async () => {
    const clock = new FakeClock(0);
    void clock.sleep(5);
    void clock.sleep(15);
    expect(clock.pending).toBe(2);
    expect(clock.nextDeadline()).toBe(5);
    await clock.advance(5);
    expect(clock.pending).toBe(1);
    expect(clock.nextDeadline()).toBe(15);
  });

  it('tickToNext jumps exactly to the next deadline', async () => {
    const clock = new FakeClock(0);
    void clock.sleep(42);
    const fired = await clock.tickToNext();
    expect(fired).toBe(true);
    expect(clock.now()).toBe(42);
    expect(await clock.tickToNext()).toBe(false);
  });

  it('rejects a sleep when its signal aborts', async () => {
    const clock = new FakeClock(0);
    const controller = new AbortController();
    const p = clock.sleep(100, controller.signal);
    controller.abort();
    await expect(p).rejects.toSatisfy(isAbortError);
    expect(clock.pending).toBe(0);
  });

  it('rejects immediately if the signal is already aborted', async () => {
    const clock = new FakeClock(0);
    const controller = new AbortController();
    controller.abort();
    await expect(clock.sleep(100, controller.signal)).rejects.toSatisfy(
      isAbortError,
    );
  });

  it('runAll drains a chain of follow-on timers', async () => {
    const clock = new FakeClock(0);
    const order: string[] = [];
    void clock.sleep(10).then(async () => {
      order.push('first');
      await clock.sleep(10).then(() => order.push('second'));
    });
    await clock.runAll();
    expect(order).toEqual(['first', 'second']);
    expect(clock.now()).toBe(20);
  });
});

describe('SeededRng', () => {
  it('is deterministic for a given seed', () => {
    const a = new SeededRng(123);
    const b = new SeededRng(123);
    const seqA = Array.from({ length: 5 }, () => a.next());
    const seqB = Array.from({ length: 5 }, () => b.next());
    expect(seqA).toEqual(seqB);
  });

  it('produces values in [0, 1)', () => {
    const rng = new SeededRng(7);
    for (let i = 0; i < 1000; i++) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('produces different sequences for different seeds', () => {
    const a = new SeededRng(1);
    const b = new SeededRng(2);
    expect(a.next()).not.toBe(b.next());
  });
});
