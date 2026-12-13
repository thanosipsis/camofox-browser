import { jest } from '@jest/globals';
import { createUserConcurrency } from '../../lib/user-concurrency.js';
import { TabLock } from '../../lib/tab-lock.js';

const tab = () => new TabLock({ queueTimeoutMs: 1000 });

function fixture(options) {
  const run = createUserConcurrency(options);
  const read = (lock, fn, signal, timeout = 2000) =>
    run('user', () => lock.run(fn, timeout, undefined, signal), signal, lock);
  return { run, read };
}

afterEach(() => jest.useRealTimers());

test.each([2, 3, 4])('independent reads use capacity behind a single tab at limit %i', async limit => {
  const { read } = fixture({ limit });
  const a = tab();
  const busy = Promise.withResolvers();
  const order = [];
  const pending = [read(a, () => { order.push('A1'); return busy.promise; })];
  pending.push(read(a, () => order.push('A2')));
  // A direct tab-only action must not jump ahead of A2.
  pending.push(a.run(() => order.push('press'), 2000));
  for (let i = 3; i <= limit + 1; i++) pending.push(read(a, () => order.push('A' + i)));
  const b = read(tab(), () => order.push('B'));
  await b;
  expect(order).toEqual(['A1', 'B']);
  busy.resolve();
  await Promise.all(pending);
  expect(order).toEqual(['A1', 'B', 'A2', 'press', ...Array.from({ length: limit - 1 }, (_, i) => 'A' + (i + 3))]);
});

test('extra reads use the same aggregate bound and preserve an unkeyed barrier until cancellation', async () => {
  const { run, read } = fixture({ limit: 2, maxQueued: 2 });
  const busy = Promise.withResolvers();
  const a = tab();
  const active = [read(a, () => busy.promise), read(a, () => {})];
  const controller = new AbortController();
  const mutation = jest.fn();
  const waiting = run('user', mutation, controller.signal);
  const independent = jest.fn(() => busy.promise);
  const b = read(tab(), independent);
  await expect(read(tab(), mutation)).rejects.toThrow('User concurrency limit reached');
  expect(independent).not.toHaveBeenCalled();
  controller.abort(new Error('closed'));
  await expect(waiting).rejects.toThrow('closed');
  expect(independent).not.toHaveBeenCalled();
  const c = read(tab(), mutation);
  await expect(read(tab(), mutation)).rejects.toThrow('User concurrency limit reached');
  expect(mutation).not.toHaveBeenCalled();
  busy.resolve();
  await Promise.all([...active, b, c]);
  expect(independent).toHaveBeenCalledTimes(1);
  expect(mutation).toHaveBeenCalledTimes(1);
});

test.each([[true, true], [true, false], [false, true], [false, false]])(
  'a fresh request cannot overtake a handoff when two slots open together (read flags %s, %s)',
  async (pendingRead, freshRead) => {
    const { run, read } = fixture({ limit: 2 });
    const busy = Promise.withResolvers();
    const first = run('user', () => busy.promise);
    const second = run('user', () => busy.promise);
    const order = [];
    const a = tab();
    const enqueue = (isRead, label) => isRead
      ? read(a, () => order.push(label))
      : run('user', () => a.run(() => order.push(label), 2000));
    const pending = enqueue(pendingRead, 'pending');
    busy.resolve();
    // Both user slots have been released, but the pending read has not resumed.
    await Promise.resolve();
    const fresh = enqueue(freshRead, 'fresh');
    await Promise.all([first, second, pending, fresh]);
    expect(order).toEqual(['pending', 'fresh']);
  },
);

test('a tab-only backlog must not start a later read’s destructive lock deadline early', async () => {
  jest.useFakeTimers();
  const { read } = fixture({ limit: 2, timeoutMs: 300 });
  const a = tab();
  const b = new TabLock({ queueTimeoutMs: 350 });
  const slow = () => new Promise(resolve => setTimeout(resolve, 200));
  const input = [b.run(slow, 500), b.run(slow, 500)];
  const active = [read(a, slow), read(a, () => {})];
  const pending = read(b, () => 'B');
  const later = jest.fn();
  const c = read(tab(), later);
  await jest.advanceTimersByTimeAsync(10);
  expect(later).not.toHaveBeenCalled();
  expect(b.queue).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(390);
  await Promise.all([...input, ...active, c]);
  await expect(pending).resolves.toBe('B');
  expect(jest.getTimerCount()).toBe(0);
});

test('timeout leaves the live tab serialized and expiry removes excess user waiters', async () => {
  jest.useFakeTimers();
  const { read } = fixture({ limit: 2, timeoutMs: 100 });
  const hold = Promise.withResolvers();
  const a = tab();
  const timeout = expect(read(a, () => hold.promise, undefined, 50)).rejects.toThrow('action timed out');
  const next = jest.fn();
  const queued = read(a, next);
  const b = read(tab(), () => hold.promise);
  const expired = expect(read(tab(), next)).rejects.toThrow('User concurrency limit reached');
  await jest.advanceTimersByTimeAsync(100);
  await Promise.all([timeout, expired]);
  expect(next).not.toHaveBeenCalled();
  hold.resolve();
  await Promise.all([queued, b]);
  expect(next).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('mixed read bursts preserve FIFO and the live work bound through aborts and failures', async () => {
  for (const limit of [1, 2, 3, 4]) {
    for (let seed = 1; seed <= 20; seed++) {
      let state = seed;
      const random = n => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) % n;
      const { read } = fixture({ limit });
      const tabs = Array.from({ length: 5 }, tab);
      const starts = tabs.map(() => []);
      const expected = tabs.map(() => []);
      let active = 0;
      let peak = 0;
      const work = Array.from({ length: 30 }, (_, i) => {
        const index = random(5);
        const abort = random(7) === 0;
        const fail = random(5) === 0;
        const delay = random(6);
        const controller = new AbortController();
        const task = read(tabs[index], async () => {
          starts[index].push(i);
          peak = Math.max(peak, ++active);
          for (let j = 0; j < delay; j++) await Promise.resolve();
          active--;
          if (fail) throw new Error('fixture failure');
        }, controller.signal);
        if (abort) controller.abort(new Error('closed'));
        else expected[index].push(i);
        return task;
      });
      await Promise.allSettled(work);
      expect(starts).toEqual(expected);
      expect(peak).toBeLessThanOrEqual(limit);
      expect(active).toBe(0);
    }
  }
});
