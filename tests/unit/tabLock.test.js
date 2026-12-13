import { jest } from '@jest/globals';
import { browserErrorCode, browserErrorRecovery, browserErrorStatus, isTabLockQueueTimeout } from '../../lib/browser-errors.js';
import { createUserConcurrency } from '../../lib/user-concurrency.js';
import { TabLock } from '../../lib/tab-lock.js';

describe('tab operation admission', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('a late settlement cannot dispatch the next action while the timed-out page closes', async () => {
    const lock = new TabLock({ queueTimeoutMs: 500 });
    const operation = Promise.withResolvers();
    const close = Promise.withResolvers();
    const cleanup = jest.fn(async () => {
      await close.promise;
      lock.drain();
    });
    const first = expect(lock.run(() => operation.promise, 100, cleanup))
      .rejects.toMatchObject({ code: 'tab_timeout', statusCode: 410 });
    const click = jest.fn();
    const queued = lock.run(click, 100).catch(err => err.message);
    await jest.advanceTimersByTimeAsync(100);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await expect(lock.run(click, 100)).rejects.toThrow('Tab destroyed');
    operation.resolve();
    await jest.advanceTimersByTimeAsync(1);
    close.resolve();
    await first;
    expect(click).not.toHaveBeenCalled();
    await expect(queued).resolves.toBe('Tab destroyed');
    expect(jest.getTimerCount()).toBe(0);
  });

  test('draining after handoff but before dispatch cancels the selected action', async () => {
    const lock = new TabLock({ queueTimeoutMs: 500 });
    const click = jest.fn();
    const queued = lock.run(click, 100);
    lock.drain();
    await expect(queued).rejects.toThrow('Tab destroyed');
    expect(click).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a late handoff skips the expired waiter without destroying the tab under a live request', async () => {
    const onQueueTimeout = jest.fn();
    const lock = new TabLock({ queueTimeoutMs: 100, onQueueTimeout });
    // A timer registered first can release the slot in a microtask before the
    // queued waiter's equally due timer runs.
    const busy = new Promise(resolve => setTimeout(resolve, 100));
    const first = lock.run(() => busy, 200);
    const click = jest.fn();
    const schedule = createUserConcurrency({ limit: 2 });
    const expired = schedule('user', () => lock.run(click, 200)).catch(err => err);
    await jest.advanceTimersByTimeAsync(50);
    const order = [];
    const next = lock.run(() => order.push('press'), 200);
    const last = lock.run(() => order.push('scroll'), 200);
    await jest.advanceTimersByTimeAsync(50);
    await Promise.all([first, next, last]);
    expect(click).not.toHaveBeenCalled();
    expect(order).toEqual(['press', 'scroll']);
    const error = await expired;
    expect(isTabLockQueueTimeout(error)).toBe(false);
    expect(browserErrorStatus(error)).toBe(503);
    expect(browserErrorCode(error)).toBe('concurrency_timeout');
    expect(browserErrorRecovery(error)).toBe('retry');
    expect(onQueueTimeout).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('expiry while the owner is still busy retains the destructive queue-timeout path', async () => {
    const lock = new TabLock({ queueTimeoutMs: 100 });
    const busy = Promise.withResolvers();
    const first = lock.run(() => busy.promise, 200);
    const click = jest.fn();
    const expired = lock.run(click, 200).catch(err => err);
    await jest.advanceTimersByTimeAsync(50);
    const next = lock.run(click, 200).catch(err => err.message);
    await jest.advanceTimersByTimeAsync(50);
    expect(isTabLockQueueTimeout(await expired)).toBe(true);
    lock.drain();
    busy.resolve();
    await first;
    await expect(next).resolves.toBe('Tab destroyed');
    expect(click).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a timeout that keeps the tab still holds the lock until the operation ends', async () => {
    const lock = new TabLock({ queueTimeoutMs: 500 });
    const operation = Promise.withResolvers();
    const first = expect(lock.run(() => operation.promise, 100)).rejects.toThrow('action timed out after 100ms');
    const click = jest.fn(() => 'clicked');
    const queued = lock.run(click, 100);
    await jest.advanceTimersByTimeAsync(200);
    await first;
    expect(click).not.toHaveBeenCalled();
    operation.reject(new Error('late failure'));
    await expect(queued).resolves.toBe('clicked');
    expect(click).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
