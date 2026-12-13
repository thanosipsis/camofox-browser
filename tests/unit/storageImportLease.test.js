import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { jest } from '@jest/globals';
import * as leases from '../../lib/page-lease.js';

// Run the route and its lease helpers without starting the server or a browser.
const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
const start = source.indexOf("app.post('/sessions/:userId/local-storage'");
const route = source.slice(start).match(/async \(req, res\) => \{[\s\S]*?\n\}/)[0];
const helpers = source.match(/async function (?:create|close)LeasedPage\([\s\S]*?\n\}/g).join('\n');

test.each(['create', 'teardown', 'navigate', 'close', 'success'])('local storage import releases its temporary page slot after %s', async stage => {
  const origin = 'https://example.test';
  const page = {
    url: () => origin,
    goto: async () => { if (stage === 'navigate') throw new Error('navigation failed'); },
    evaluate: async () => true,
  };
  const session = {
    context: {
      pages: () => [],
      newPage: async () => {
        if (stage === 'create') throw new Error('page creation failed');
        if (stage === 'teardown') session._closing = true;
        return page;
      },
    },
  };
  const safePageClose = jest.fn(async () => { if (stage === 'close') throw new Error('close failed'); });
  const handler = runInNewContext(helpers + '\n(' + route + ')', {
    ...leases, URL, getSession: async () => session, safePageClose,
    sessionCreationCancelled: () => new Error('session closing'),
    failuresTotal: { labels: () => ({ inc() {} }) }, classifyError() {}, safeError: e => e.message, log() {},
  });
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() {} };
  await handler({ params: { userId: 'user' }, body: { origins: [{ origin, localStorage: [] }] } }, res);

  expect(res.statusCode).toBe(stage === 'success' ? 200 : 500);
  expect(safePageClose).toHaveBeenCalledTimes(stage === 'create' ? 0 : 1);
  expect(leases.occupiedPageCount(session)).toBe(0);
});
