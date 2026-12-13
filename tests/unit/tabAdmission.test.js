import { jest } from '@jest/globals';
import { createPageWithSessionRecovery } from '../../lib/new-page-recovery.js';
import { occupiedPageCount, reservePageSlot } from '../../lib/page-lease.js';

function fixture({ perSessionLimit = 1, globalLimit = 10 } = {}) {
  const pages = new Set();
  const session = { context: { pages: () => [...pages] }, tabGroups: new Map() };
  const sessions = new Set([session]);
  const options = {
    sessions: () => sessions,
    perSessionLimit,
    globalLimit,
    recycle: jest.fn(),
    assertOpen() {
      if (session._closing) throw new Error('session closing');
    },
  };
  const reserve = () => reservePageSlot(session, options);
  return { session, pages, sessions, options, reserve };
}

describe('tab admission under pressure', () => {
  test.each([[1, 10], [10, 1]])(
    'a popup over the limit preserves both tabs when one eviction cannot help (%i per session, %i global)',
    async (perSessionLimit, globalLimit) => {
      const { pages, options, reserve } = fixture({ perSessionLimit, globalLimit });
      const opener = {};
      pages.add(opener);
      pages.add({});
      options.recycle.mockImplementation(() => pages.delete(opener));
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
