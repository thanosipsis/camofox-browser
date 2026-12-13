import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import { createPageWithSessionRecovery } from '../../lib/new-page-recovery.js';
import { occupiedPageCount, releasePageLease, reservePageSlot } from '../../lib/page-lease.js';
import { claimIdleTab, trackTabRequest } from '../../lib/tab-recycling.js';

function fixture({ perSessionLimit = 1, globalLimit = 10 } = {}) {
  const pages = new Set();
  const session = { context: { pages: () => [...pages] }, tabGroups: new Map() };
  const sessions = new Set([session]);
  const locks = new Map();
  const addTab = (id, toolCalls = 0, key = 'main') => {
    const group = session.tabGroups.get(key) ?? new Map();
    const tab = { page: {}, toolCalls };
    group.set(id, tab);
    session.tabGroups.set(key, group);
    pages.add(tab.page);
    return tab;
  };
  const options = {
    sessions: () => sessions,
    perSessionLimit,
    globalLimit,
    recycle: jest.fn(() => {
      const claim = claimIdleTab(session, 'main', locks);
      if (!claim) return;
      pages.delete(claim.tabState.page);
      releasePageLease(session, claim.lease);
    }),
    assertOpen() {
      if (session._closing) throw new Error('session closing');
    },
  };
  const reserve = () => reservePageSlot(session, options);
  return { session, pages, sessions, options, reserve, locks, addTab };
}

describe('tab admission under pressure', () => {
  test.each([[1, 10], [10, 1]])(
    'a popup over the limit preserves both tabs when one eviction cannot help (%i per session, %i global)',
    async (perSessionLimit, globalLimit) => {
      const { pages, options, reserve, addTab } = fixture({ perSessionLimit, globalLimit });
      addTab('opener');
      addTab('popup');
      await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
      expect(options.recycle).not.toHaveBeenCalled();
      expect(pages.size).toBe(2);
    },
  );

  test('a closing session still consumes global capacity until teardown finishes', async () => {
    const { sessions, reserve } = fixture({ globalLimit: 1 });
    const closing = { _closing: true, context: { pages: () => [{}] } };
    sessions.add(closing);
    await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
    sessions.delete(closing);
    await expect(reserve()).resolves.toBeDefined();
  });

  test('a late page retains its reservation until the close completes', async () => {
    const { session, pages, reserve } = fixture();
    const opening = Promise.withResolvers();
    const closing = Promise.withResolvers();
    session.context.newPage = () => opening.promise;
    await expect(createPageWithSessionRecovery({
      session, reservePage: reserve,
      withTimeout: async () => { throw new Error('timeout'); },
      isTimeoutError: () => true, isSessionResponsive: async () => true,
      log: () => {},
    })).rejects.toMatchObject({ code: 'new_page_timeout' });
    await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
    const late = { close: jest.fn(() => closing.promise) };
    pages.add(late);
    opening.resolve(late);
    await Promise.resolve();
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(occupiedPageCount(session)).toBe(1);
    pages.delete(late);
    await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
    closing.resolve();
    await new Promise(setImmediate);
    await expect(reserve()).resolves.toBeDefined();
  });
});

describe('recycling a tab for a pending open', () => {
  test('overlapping selector waits protect their tab until the last response finishes or disconnects', async () => {
    const { addTab, reserve, pages } = fixture();
    const tab = addTab('waiting');
    const first = new EventEmitter();
    const second = new EventEmitter();
    trackTabRequest(tab, first);
    trackTabRequest(tab, second);
    first.emit('finish');
    first.emit('close');
    await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
    expect(pages.has(tab.page)).toBe(true);
    second.emit('close');
    await expect(reserve()).resolves.toBeDefined();
    expect(pages.has(tab.page)).toBe(false);
  });

  test('an evaluation remains protected up to its own deadline even after disconnect', async () => {
    const { addTab, reserve, pages } = fixture();
    const tab = addTab('running');
    const response = new EventEmitter();
    trackTabRequest(tab, response);
    tab.evaluating = new Set([{ until: 0 }, { until: Date.now() + 30_000 }]);
    response.emit('close');
    await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
    expect(pages.has(tab.page)).toBe(true);
    tab.evaluating = new Set([{ until: 0 }]);
    await expect(reserve()).resolves.toBeDefined();
  });

  test('a late open after the response ended does not leave permanent protection', async () => {
    const { addTab, reserve } = fixture();
    const tab = addTab('opening');
    const response = new EventEmitter();
    trackTabRequest(tab, response);
    await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
    response.writableEnded = true;
    response.emit('finish');
    trackTabRequest(tab, response);
    await expect(reserve()).resolves.toBeDefined();
  });

  test('skips active, queued and writing tabs and chooses the oldest least-used idle tab in the same group', async () => {
    const { addTab, reserve, locks, session } = fixture({ perSessionLimit: 7 });
    addTab('elsewhere', 0, 'other');
    addTab('locked');
    addTab('queued');
    addTab('writing').downloadWrites = new Set([{}]);
    addTab('busy-history', 7);
    addTab('first', 3);
    addTab('second', 3);
    locks.set('locked', { active: true });
    locks.set('queued', { active: false, queue: [{}] });
    await expect(reserve()).resolves.toBeDefined();
    expect([...session.tabGroups.get('main').keys()]).toEqual(['locked', 'queued', 'writing', 'busy-history', 'second']);
    expect(session.tabGroups.get('other').has('elsewhere')).toBe(true);
  });

  test('claims the tab before cleanup yields and preserves capacity while its close is pending', async () => {
    const { session, addTab, locks, pages, reserve } = fixture();
    const tab = addTab('original');
    const claim = claimIdleTab(session, 'main', locks);
    expect(claim.tabState).toBe(tab);
    expect(session.tabGroups.has('main')).toBe(false);
    expect(claimIdleTab(session, 'main', locks)).toBeNull();
    expect(occupiedPageCount(session)).toBe(1);
    pages.delete(tab.page);
    await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
    releasePageLease(session, claim.lease);
    await expect(reserve()).resolves.toBeDefined();
  });

  test('a popup that appears during recycling takes the freed slot without a second eviction', async () => {
    const { addTab, reserve, options, pages } = fixture();
    addTab('original');
    const opening = reserve();
    const popup = addTab('popup');
    await expect(opening).rejects.toMatchObject({ statusCode: 429 });
    expect(options.recycle).toHaveBeenCalledTimes(1);
    expect(pages.has(popup.page)).toBe(true);
  });

  test('teardown during recycling cannot admit a page on the closing session', async () => {
    const { session, addTab, reserve } = fixture();
    addTab('original');
    const opening = reserve();
    session._closing = true;
    await expect(opening).rejects.toThrow('session closing');
    expect(occupiedPageCount(session)).toBe(0);
  });
});
