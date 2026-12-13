import { EventEmitter } from 'node:events';
import { requestSignal, runWithRequestSignal } from '../../lib/request-signal.js';
import { jest } from '@jest/globals';
import { withTimeout } from '../../lib/inflight.js';
import { createNavigationGuard } from '../../lib/navigation-admission.js';
import { TabLock } from '../../lib/tab-lock.js';
import { createUserConcurrency } from '../../lib/user-concurrency.js';

describe('queued navigation', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('the outer deadline can expire while the tab is still locked', async () => {
    const lock = new TabLock({ queueTimeoutMs: 350 });
    const busy = Promise.withResolvers();
    const first = lock.run(() => busy.promise, 300);
    const tabState = {};
    const check = createNavigationGuard({ timeoutMs: 100, session: {}, tabState, currentTab: () => tabState });
    const goto = jest.fn();
    const queued = lock.run(() => {
      check();
      return goto();
    }, 100);
    const result = expect(withTimeout(queued, 100, 'navigate')).rejects.toThrow('navigate timed out after 100ms');
    await jest.advanceTimersByTimeAsync(100);
    await result;
    busy.resolve();
    await first;
    await expect(queued).rejects.toThrow('navigate timed out after 100ms');
    expect(goto).not.toHaveBeenCalled();
    await expect(lock.run(() => 'live', 100)).resolves.toBe('live');
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each([undefined, {}])('never revives a removed or replaced tab after user admission (%p)', async replacement => {
    const schedule = createUserConcurrency({ limit: 1 });
    const busy = Promise.withResolvers();
    const first = schedule('user', () => busy.promise);
    const tabState = {};
    let registered = tabState;
    const recoverPage = jest.fn();
    const queued = schedule('user', () => {
      const check = createNavigationGuard({ timeoutMs: 100, session: {}, tabState, currentTab: () => registered });
      check();
      return recoverPage();
    });
    registered = replacement;
    busy.resolve();
    await first;
    await expect(queued).rejects.toThrow('Tab destroyed');
    expect(recoverPage).not.toHaveBeenCalled();
  });

  test.each(['user queue', 'browser setup'])('teardown during %s prevents lock recreation', async phase => {
    const session = {};
    const tabState = {};
    const acquireLock = jest.fn();
    const setup = Promise.withResolvers();
    const check = createNavigationGuard({
      timeoutMs: 100, session, tabState, currentTab: () => tabState,
    });
    // closeSession drains the locks before it removes the registered tab.
    const navigate = async () => {
      check();
      await setup.promise;
      check();
      acquireLock();
    };
    if (phase === 'user queue') session._closing = true;
    const pending = navigate();
    session._closing = true;
    setup.resolve();
    await expect(pending).rejects.toThrow('Tab destroyed');
    expect(acquireLock).not.toHaveBeenCalled();
  });

  test('checks for a disconnected client again after setup', () => {
    const response = new EventEmitter();
    const tabState = { page: { isClosed: () => true } };
    const check = runWithRequestSignal(response, () => createNavigationGuard({
      signal: requestSignal(), timeoutMs: 100, session: {}, tabState, currentTab: () => tabState,
    }));
    // A registered tab is still eligible for ordinary dead-page recovery.
    expect(check).not.toThrow();
    response.emit('close');
    expect(check).toThrow('Request closed');
  });
});
