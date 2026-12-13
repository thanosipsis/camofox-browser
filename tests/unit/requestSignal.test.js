import { jest } from '@jest/globals';
import { EventEmitter, getEventListeners } from 'node:events';
import { AsyncResource } from 'node:async_hooks';
import { requestSignal, runWithRequestSignal } from '../../lib/request-signal.js';
import { TabLock } from '../../lib/tab-lock.js';
import { createUserConcurrency } from '../../lib/user-concurrency.js';

function makeScheduler(kind) {
  if (kind === 'user') {
    const schedule = createUserConcurrency({ limit: 1, maxQueued: 1, timeoutMs: 100 });
    return fn => schedule('user', fn, requestSignal());
  }
  const lock = new TabLock({ queueTimeoutMs: 100 });
  return fn => lock.run(fn, 500, undefined, requestSignal());
}

describe.each(['tab', 'user'])('%s queue cancellation', kind => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('disconnect promptly removes a queued action without blocking the next caller', async () => {
    const run = makeScheduler(kind);
    const busy = Promise.withResolvers();
    const first = run(() => busy.promise);
    const response = new EventEmitter();
    const click = jest.fn();
    let signal;
    const queued = runWithRequestSignal(response, () => {
      signal = requestSignal();
      return run(click);
    });
    expect(requestSignal()).toBeUndefined();
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    response.emit('close');
    await expect(queued).rejects.toMatchObject({ code: 'request_closed' });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(response.listenerCount('close')).toBe(0);
    const next = run(() => 'live');
    busy.resolve();
    await first;
    await expect(next).resolves.toBe('live');
    expect(click).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('an already closed response cannot enter an idle queue', async () => {
    const run = makeScheduler(kind);
    const click = jest.fn();
    const response = Object.assign(new EventEmitter(), { destroyed: true });
    const rejected = runWithRequestSignal(response, () => run(click));
    await expect(rejected).rejects.toMatchObject({ code: 'request_closed' });
    expect(click).not.toHaveBeenCalled();
    expect(response.listenerCount('close')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('an in-flight action retains its slot after disconnect through failure', async () => {
    const run = makeScheduler(kind);
    const started = Promise.withResolvers();
    const action = Promise.withResolvers();
    const response = new EventEmitter();
    const first = runWithRequestSignal(response, () => run(() => {
      started.resolve(requestSignal());
      return action.promise;
    }));
    const signal = await started.promise;
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    response.emit('close');
    const click = jest.fn();
    const next = run(click);
    await jest.advanceTimersByTimeAsync(10);
    expect(click).not.toHaveBeenCalled();
    action.reject(new Error('late failure'));
    await expect(first).rejects.toThrow('late failure');
    await next;
    expect(click).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('queue expiry detaches the abort listener before the response closes', async () => {
    const run = makeScheduler(kind);
    const busy = Promise.withResolvers();
    const first = run(() => busy.promise);
    const response = new EventEmitter();
    let signal;
    const queued = runWithRequestSignal(response, () => {
      signal = requestSignal();
      return run(jest.fn());
    });
    const expired = expect(queued).rejects.toThrow(/queue timeout|concurrency limit/);
    await jest.advanceTimersByTimeAsync(100);
    await expired;
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    response.emit('close');
    busy.resolve();
    await first;
    expect(jest.getTimerCount()).toBe(0);
  });
});

test('detached resources cannot inherit HTTP objects or a later request’s signal', () => {
  const response = new EventEmitter();
  const detached = runWithRequestSignal(response, () => new AsyncResource('detached'));
  response.emit('close');
  const signal = detached.runInAsyncScope(requestSignal);
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(signal.aborted).toBe(true);
  expect(signal.reason.stack).not.toContain('EventEmitter.emit');
  const next = new EventEmitter();
  runWithRequestSignal(next, () => {
    expect(requestSignal().aborted).toBe(false);
    expect(detached.runInAsyncScope(requestSignal)).toBe(signal);
  });
  next.emit('close');
  detached.emitDestroy();
});
