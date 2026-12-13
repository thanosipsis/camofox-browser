import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { jest } from '@jest/globals';
import { clickFailure, createClickObserver, dispatchLocatorClick } from '../../lib/click-outcome.js';
import { TabLock } from '../../lib/tab-lock.js';

const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');

afterEach(() => jest.useRealTimers());

test.each(['/tabs/:tabId/click', '/act'])('%s cannot start input after timeout cleanup begins', async path => {
  jest.useFakeTimers();
  const prepare = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const lock = new TabLock({ queueTimeoutMs: 500 });
  const click = jest.fn();
  const target = { click, dispose: async () => {} };
  const tabState = { page: { url: () => 'about:blank', isClosed: () => false }, refs: new Map() };
  const destroyTimedOutTab = jest.fn(() => cleanup.promise);
  const route = source.slice(source.indexOf("app.post('" + path + "'")).match(/async \(req, res\) => \{[\s\S]*?\n\}/)[0];
  const handler = runInNewContext('(' + route + ')', {
    sessions: new Map([['user', {}]]), findTab: () => ({ tabState }), normalizeUserId: String,
    activationError() {}, clickFormError() {}, clickSnapshotError() {}, selectorValidationError() {},
    clickSnapshotGuard: () => () => {}, isGoogleSerp: () => false, log() {},
    withUserLimit: (_, fn) => fn(), withTabLock: (_, ...args) => lock.run(...args), HANDLER_TIMEOUT_MS: 100,
    observeTabClick: () => createClickObserver(tabState, () => false, () => false),
    guardedClickTarget: async () => { await prepare.promise; return { target }; },
    buildRefs: async () => { await prepare.promise; return new Map([['e1', {}]]); },
    refToLocator: () => target, dispatchLocatorClick, clickWithDownloadGuard: (_, input) => input(),
    destroyTimedOutTab, clickFailure, TypeTimeoutError: class {},
    handleRouteError: (err, _req, res) => res.status(err.statusCode).json({ code: err.code }),
  });
  const res = { status(code) { this.code = code; return this; }, json: jest.fn() };
  const action = handler({
    params: { tabId: 'tab' },
    body: { kind: 'click', userId: 'user', targetId: 'tab', ref: 'e1',
      ...(path === '/act' ? {} : { expected_snapshot_id: 'id' }) },
  }, res);
  await jest.advanceTimersByTimeAsync(100);
  expect(destroyTimedOutTab).toHaveBeenCalledTimes(1);
  prepare.resolve();
  await jest.advanceTimersByTimeAsync(1);
  cleanup.resolve();
  await action;
  expect(click).not.toHaveBeenCalled();
  expect(res.code).toBe(410);
  expect(res.json).toHaveBeenCalledWith({ code: 'tab_timeout' });
});
