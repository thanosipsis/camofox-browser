import { jest } from '@jest/globals';
import { cancelInflight, cancelSessionCreations, coalesceInflight, withTimeout } from '../../lib/inflight.js';
import { occupiedPageCount, releasePageLease, reservePageSlot, setLeasedPage } from '../../lib/page-lease.js';
import { createUserConcurrency } from '../../lib/user-concurrency.js';

describe('operation scheduling', () => {
  afterEach(() => jest.useRealTimers());

  test('an expired waiter gives way to the next live request', async () => {
    jest.useFakeTimers();
    const schedule = createUserConcurrency({ limit: 1, maxQueued: 2, timeoutMs: 100 });
    const first = Promise.withResolvers();
    const active = schedule('user', () => first.promise);
    const shouldNotRun = jest.fn();
    const expired = expect(schedule('user', shouldNotRun)).rejects.toThrow('User concurrency limit reached');
    jest.advanceTimersByTime(50);
    const second = Promise.withResolvers();
    const next = jest.fn(() => second.promise);
    const waiting = schedule('user', next);
    await expect(schedule('user', shouldNotRun)).rejects.toThrow('User concurrency limit reached');
    jest.advanceTimersByTime(50);
    await expired;
    first.resolve('finished');
    await expect(active).resolves.toBe('finished');
    expect(next).toHaveBeenCalledTimes(1);
    expect(shouldNotRun).not.toHaveBeenCalled();
    second.resolve('admitted');
    await expect(waiting).resolves.toBe('admitted');
    expect(jest.getTimerCount()).toBe(0);
  });

  test('handoff at the queue deadline skips expired work and serves the next live waiter', async () => {
    jest.useFakeTimers();
    const schedule = createUserConcurrency({ limit: 1, timeoutMs: 100 });
    const active = schedule('user', () => new Promise(resolve => setTimeout(resolve, 100)));
    const click = jest.fn();
    const expired = schedule('user', click).catch(err => err.message);
    await jest.advanceTimersByTimeAsync(50);
    const next = schedule('user', () => 'admitted');
    await jest.advanceTimersByTimeAsync(50);
    await active;
    expect(click).not.toHaveBeenCalled();
    await expect(expired).resolves.toContain('User concurrency limit reached');
    await expect(next).resolves.toBe('admitted');
    expect(jest.getTimerCount()).toBe(0);
  });

  test('settled work clears its deadline and timeout still reports the operation label', async () => {
    jest.useFakeTimers();
    await expect(withTimeout(Promise.resolve('done'), 100, 'action')).resolves.toBe('done');
    expect(jest.getTimerCount()).toBe(0);
    const stalled = Promise.withResolvers();
    const result = expect(withTimeout(stalled.promise, 100, 'create')).rejects.toThrow('create timed out after 100ms');
    jest.advanceTimersByTime(100);
    await result;
    stalled.resolve();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('disconnect recovery preserves the triggering request but an explicit stop cancels it', async () => {
    const creations = new Map();
    const attempt = reason => coalesceInflight(creations, 'user', async signal => {
      cancelSessionCreations(creations, reason, () => new Error('stopped'));
      await Promise.resolve();
      signal.throwIfAborted();
      return 'fresh';
    });
    await expect(attempt('browser_disconnected')).resolves.toBe('fresh');
    await expect(attempt('admin_stop')).rejects.toThrow('stopped');
  });

  test('cancelling creation invalidates its owner until late resource disposal finishes', async () => {
    const creations = new Map();
    const build = Promise.withResolvers();
    const publish = jest.fn();
    const close = jest.fn();
    const create = () => coalesceInflight(creations, 'user', async signal => {
      const context = await build.promise;
      if (signal.aborted) {
        await close(context);
        signal.throwIfAborted();
      }
      return publish(context);
    });

    const request = expect(create()).rejects.toThrow('creation cancelled');
    await Promise.resolve();
    cancelInflight(creations, 'user', new Error('creation cancelled'));
    await expect(create()).rejects.toThrow('creation cancelled');
    const lateContext = {};
    build.resolve(lateContext);
    await request;
    expect(close).toHaveBeenCalledWith(lateContext);
    expect(publish).not.toHaveBeenCalled();
    await expect(coalesceInflight(creations, 'user', async () => 'fresh')).resolves.toBe('fresh');
  });

  test('competing tabs reserve global capacity before page creation', async () => {
    const livePages = Array.from({ length: 9 }, () => ({}));
    const active = { context: { pages: () => livePages } };
    const firstPages = [];
    const first = { context: { pages: () => firstPages } };
    const second = { context: { pages: () => [] } };
    const options = {
      sessions: () => [active, first, second],
      perSessionLimit: 10,
      globalLimit: 10,
      recycle: async () => {},
      assertOpen: () => {},
    };

    const [one, two] = await Promise.allSettled([
      reservePageSlot(first, options),
      reservePageSlot(second, options),
    ]);
    expect(one.status).toBe('fulfilled');
    expect(two.reason).toMatchObject({ statusCode: 429 });
    expect(occupiedPageCount(first)).toBe(1);

    firstPages.push(setLeasedPage(one.value, {}));
    expect(occupiedPageCount(first)).toBe(1);
    releasePageLease(first, one.value);
    firstPages.pop();
    await expect(reservePageSlot(second, options)).resolves.toBeDefined();
  });
});
