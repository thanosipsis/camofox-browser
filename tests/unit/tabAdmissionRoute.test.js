import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { jest } from '@jest/globals';
import { reservePageSlot } from '../../lib/page-lease.js';

// Run the real route through its first capacity check, without a browser.
const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
const route = source.match(/app\.post\('\/tabs', (async \(req, res\) => \{[\s\S]*?\n\})\);/)[1];
const helpers = source.match(/function (?:validateUrl|tabPageReservation)\([\s\S]*?\n\}/g).join('\n');

test.each([
  ['invalid URL', 'not-a-url', 400],
  ['late session build', 'https://example.test', 503],
])('POST /tabs keeps the last tab on %s', async (_scenario, url, expectedStatus) => {
  const session = { context: { pages: () => [{}] } };
  const build = Promise.withResolvers();
  const deadline = new Error('tab create timed out');
  const recycleOldestTab = jest.fn();
  let work;
  const handler = runInNewContext(helpers + '\n(' + route + ')', {
    URL, ALLOWED_URL_SCHEMES: ['http:', 'https:'], FLY_MACHINE_ID: '',
    MAX_TABS_PER_SESSION: 1, MAX_TABS_GLOBAL: 10, reservePageSlot, recycleOldestTab,
    sessions: new Map([['user', session]]), sessionTeardowns: new Map(), sessionCreations: new Map(),
    normalizeUserId: String, log() {}, cgroupMemory: () => null, tabCreateRequestTimeoutMs: () => 100,
    isTimeoutError: error => error === deadline, isTabCreateDeadlineTimeout: error => error === deadline,
    getSession: () => build.promise, sessionCreationCancelled: () => new Error('cancelled'),
    createPageWithRecoveryForUser: (_user, session, options) => options.reservePage(session),
    withTimeout: promise => {
      work = promise;
      return expectedStatus === 503 ? Promise.reject(deadline) : promise;
    },
    handleRouteError: (error, _req, res) => res.status(error.statusCode),
  });
  const res = { status(code) { this.statusCode = code; return this; }, set() {}, json() {} };
  if (expectedStatus === 400) build.resolve(session);
  await handler({ body: { userId: 'user', sessionKey: 'group', url } }, res);
  build.resolve(session);
  if (expectedStatus === 503) await expect(work).rejects.toThrow('cancelled');
  expect(recycleOldestTab).not.toHaveBeenCalled();
  expect(res.statusCode).toBe(expectedStatus);
});
