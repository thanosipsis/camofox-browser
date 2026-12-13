import { expect, jest, test } from '@jest/globals';
import { diagnosticFields, diagnosticRequest } from '../../lib/diagnostics.js';

const init = jest.fn();
const captureEvent = jest.fn();
jest.unstable_mockModule('@sentry/node', () => ({ init, captureEvent, flush: async () => true }), { virtual: true });

test('diagnostics retain operation metadata and pseudonyms while discarding page content', () => {
  const session = 'private-session';
  const request = diagnosticRequest({
    reqId: '1234abcd', method: 'GET', route: { path: '/tabs/:tabId/snapshot' },
    originalUrl: '/tabs/private-tab/snapshot?userId=private-session',
  });
  const first = diagnosticFields({
    ...request, userId: session, tabId: 'private-tab', url: 'https://user:password@example.test/private?q=private#private',
    error: new Error('Timeout 1000ms exceeded selecting private-value'),
    status: 500, ms: 1000, frameName: 'private-frame',
    file: 'private-download.pdf', data: { message: 'private-content' },
  });
  const second = diagnosticFields({ userId: session, url: 'https://example.test/another' });

  expect(first).toEqual({
    reqId: '1234abcd', method: 'GET', route: '/tabs/:tabId/snapshot', status: 500, ms: 1000,
    error: 'timeout', userId: second.userId, tabId: expect.stringMatching(/^[a-f0-9]{16}$/),
    urlOriginId: second.urlOriginId,
  });
  expect(first.userId).not.toBe(first.tabId);
  expect(JSON.stringify(first)).not.toMatch(/private|password|example\.test/);
  expect(diagnosticRequest({ path: '/private' }).route).toBe('[unmatched]');
});

test('Sentry receives a classified event with a route template and omits request data and SDK context', async () => {
  const { initSentry, setupExpressErrorHandler, flush } = await import('../../lib/sentry.js');
  initSentry({ sentryDsn: 'test-dsn' });
  expect(await flush()).toBe(true);
  const options = init.mock.calls[0][0];
  expect(options).toMatchObject({ defaultIntegrations: false, sendDefaultPii: false });

  const use = jest.fn();
  setupExpressErrorHandler({ use });
  const err = new Error('Invalid URL: https://example.test/private?token=private-token');
  const next = jest.fn();
  use.mock.calls[0][0](err, {
    reqId: '1234abcd', method: 'GET', route: { path: '/tabs/:tabId/snapshot' },
    originalUrl: '/tabs/private-tab/snapshot?userId=private-session', query: { userId: 'private-session' },
  }, {}, next);

  const captured = captureEvent.mock.calls[0][0];
  const event = options.beforeSend({
    ...captured, request: { url: 'private-path' }, user: { id: 'private-session' },
    extra: { ...captured.extra, unrelated: 'private-field' },
    breadcrumbs: [{ message: 'private-breadcrumb' }],
  });
  expect(event).toMatchObject({
    level: 'error',
    exception: { values: [{ type: 'CamofoxError', value: 'invalid_url' }] },
    fingerprint: ['/tabs/:tabId/snapshot', 'invalid_url'],
    extra: { method: 'GET', route: '/tabs/:tabId/snapshot', reqId: '1234abcd' },
  });
  expect(JSON.stringify(event)).not.toMatch(/private|stack/);
  expect(next).toHaveBeenCalledWith(err);
});
