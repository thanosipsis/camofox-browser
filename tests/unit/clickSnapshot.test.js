import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import { clickFailure, createClickObserver, dispatchLocatorClick } from '../../lib/click-outcome.js';
import { clickSnapshotError, clickSnapshotGuard } from '../../lib/click-snapshot.js';
import { getPageRevision } from '../../lib/ref-locator.js';
import { createSnapshotView } from '../../lib/snapshot-view.js';
import { TabLock } from '../../lib/tab-lock.js';

function fixture() {
  const page = Object.assign(new EventEmitter(), {
    url: jest.fn(() => 'https://example.test/first'),
    isClosed: jest.fn(() => false),
  });
  const tab = { page };
  const snapshot = () => {
    tab.refs = new Map([['e1', { role: 'button', name: 'Continue', nth: 0 }]]);
    tab.lastSnapshot = '- button "Continue" [e1]';
    tab.lastSnapshotView = createSnapshotView({
      page, revision: getPageRevision(page), url: page.url(), refs: tab.refs, snapshot: tab.lastSnapshot,
    }, { mode: 'compact' });
    return tab.lastSnapshotView.id;
  };
  const id = snapshot();
  const currentTab = jest.fn(() => tab);
  const check = clickSnapshotGuard(id, tab, currentTab);
  const observer = createClickObserver(tab, () => true, () => false, check);
  return { page, tab, id, snapshot, currentTab, check, observer };
}

const stale = { statusCode: 409, code: 'stale_snapshot' };

test('snapshot binding is optional and only accepts a single click by ref', () => {
  const { id } = fixture();
  const body = { ref: 'e1', expected_snapshot_id: id };
  expect(clickSnapshotGuard(undefined)).toBeUndefined();
  expect(clickSnapshotError({ selector: 'button' })).toBeNull();
  expect(clickSnapshotError(body)).toBeNull();
  expect(clickSnapshotError({ ...body, expected_form_method: 'post' })).toBeNull();
  for (const change of [
    { ref: undefined }, { ref: ' e1' }, { ref: 'e0' }, { ref: ['e1'] }, { selector: 'button' },
    { selector: null }, { coordinates: {} }, { coordinates: { x: 1, y: 2 } }, { doubleClick: true },
    { expected_role: ' ' }, { expected_accessible_name: 2 }, { expected_snapshot_id: null },
    { expected_snapshot_id: [id] }, { expected_snapshot_id: '-'.repeat(36) }, { expected_snapshot_id: id + ' ' },
  ]) expect(clickSnapshotError({ ...body, ...change })).toBeTruthy();
});

test('a second caller can replace the snapshot while an identical-looking click waits for the lock', async () => {
  const { page, tab, snapshot, check, observer } = fixture();
  const lock = new TabLock({ queueTimeoutMs: 1000 });
  const read = lock.run(() => {
    page.url.mockReturnValue('https://example.test/second');
    page.emit('framenavigated', {});
    return snapshot();
  }, 1000);
  const input = jest.fn();
  const queued = lock.run(() => {
    check();
    return dispatchLocatorClick(observer, input);
  }, 1000);
  const latest = await read;
  await expect(queued).rejects.toMatchObject(stale);
  expect(input).not.toHaveBeenCalled();
  expect(tab.lastSnapshotView.id).toBe(latest);
  expect(tab.refs).toBe(tab.lastSnapshotView.refs);
});

test.each([
  ['new snapshot of the same document', ({ snapshot }) => snapshot()],
  ['discarded view', ({ tab }) => { tab.lastSnapshotView = null; }],
  ['discarded text', ({ tab }) => { tab.lastSnapshot = null; }],
  ['replaced text', ({ tab }) => { tab.lastSnapshot = 'Other content'; }],
  ['replacement refs with equal content', ({ tab }) => { tab.refs = new Map(tab.refs); }],
  ['replacement tab', ({ tab, currentTab }) => currentTab.mockReturnValue({ ...tab })],
  ['closed page', ({ page }) => page.isClosed.mockReturnValue(true)],
  ['replacement page', ({ page, tab }) => { tab.page = Object.assign(new EventEmitter(), { url: page.url, isClosed: page.isClosed }); }],
  ['changed URL', ({ page }) => page.url.mockReturnValue('https://example.test/second')],
  ['same-URL reload', ({ page }) => page.emit('framenavigated', {})],
  ['frame attach', ({ page }) => page.emit('frameattached', {})],
])('rejects %s during live checks before input starts', async (_label, invalidate) => {
  const state = fixture();
  state.check();
  invalidate(state);
  const input = jest.fn();
  const error = await dispatchLocatorClick(state.observer, input).catch(err => err);
  expect(error).toMatchObject(stale);
  expect(state.observer.started).toBe(false);
  expect(clickFailure(state.observer, error)).toBeNull();
  expect(input).not.toHaveBeenCalled();
});

test('a valid binding is consumed by dispatch, and cannot be used a second time', async () => {
  const { check, observer } = fixture();
  const input = jest.fn();
  check();
  await dispatchLocatorClick(observer, input);
  expect(input).toHaveBeenCalledTimes(1);
  expect(check).toThrow(expect.objectContaining(stale));
  observer.finish();
});
