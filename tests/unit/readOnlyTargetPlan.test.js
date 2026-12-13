import { expect, jest, test } from '@jest/globals';
import { resolveTargetPlan } from '../../examples/read-only-target-plan.mjs';

const ID = '7f8d9236-1648-45a6-8b83-af69e178e3b0';
const NEXT_ID = 'dfdd3380-a6e3-4ecb-9a08-8bbbb9df9580';
const ORIGIN = 'https://example.org';
const TARGETS = [{ role: 'link', name: 'Documentation' }, { role: 'button', name: 'Search' }];
const TEXT = '- main:\n  - link "Documentation" [e1]:\n    - /url: /docs\n  - button "Search" [e2]\n  - generic: Raw data';

function snapshot(text = TEXT, changes = {}) {
  return {
    url: `${ORIGIN}/dashboard`, snapshot: text, snapshotId: ID,
    snapshotKind: 'full', captureStatus: 'available',
    truncated: false, hasMore: false, totalChars: text.length, refsCount: 2, nextOffset: null,
    ...changes,
  };
}

const plan = { userId: 'u1', tabId: 't1', origin: ORIGIN, targets: TARGETS };

test('resolves a batch and replays it against a fresh snapshot with reassigned refs', async () => {
  const request = jest.fn()
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot(TEXT.replace('[e1]', '[e4]'), { snapshotId: NEXT_ID }));

  const result = await resolveTargetPlan({ ...plan, request });
  expect(result).toEqual({ snapshotId: ID, targets: TARGETS });
  expect(request.mock.calls).toEqual([[{
    method: 'GET', path: '/tabs/t1/snapshot?userId=u1&mode=changed&maxChars=32000',
  }]]);

  await expect(resolveTargetPlan({ ...plan, request, targets: result.targets }))
    .resolves.toEqual({ snapshotId: NEXT_ID, targets: TARGETS });
  expect(request).toHaveBeenCalledTimes(2);
});

test('optionally waits without consent mutation before requesting the full capture', async () => {
  const request = jest.fn().mockResolvedValueOnce({ ok: true, ready: true }).mockResolvedValueOnce(snapshot());
  await resolveTargetPlan({ ...plan, request, wait: { selector: '#spinner', state: 'hidden', timeout: 50 } });
  expect(request.mock.calls[0][0]).toEqual({
    method: 'POST', path: '/tabs/t1/wait',
    body: { userId: 'u1', selector: '#spinner', state: 'hidden', timeout: 50, dismissConsent: false },
  });
  expect(request.mock.calls[1][0].method).toBe('GET');
});

test('a timed-out wait prevents snapshot resolution', async () => {
  const request = jest.fn().mockResolvedValue({ ok: true, ready: false });
  await expect(resolveTargetPlan({ ...plan, request, wait: { selector: 'main' } })).rejects.toThrow(/wait/i);
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([
  snapshot(TEXT, { url: 'https://other.example.org/dashboard' }),
  snapshot(TEXT, { url: 'http://example.org/dashboard' }),
  snapshot(TEXT, { url: 'https://example.org:444/dashboard' }),
  snapshot(TEXT, { captureStatus: 'unavailable' }),
  snapshot(TEXT, { truncated: true }),
  snapshot(TEXT, { hasMore: true, nextOffset: 160 }),
  snapshot(TEXT, { snapshotKind: 'delta' }),
  snapshot(TEXT, { snapshotId: '' }),
  snapshot(TEXT, { totalChars: 12 }),
  snapshot(TEXT, { refsCount: 3 }),
  snapshot(TEXT.replace('[e2]', '[e1]')),
  snapshot(TEXT.replace('"Search" [e2]', '"Search" [e2] [disabled]')),
  snapshot(TEXT.replace('- main:', '- main [disabled]:')),
  snapshot(`${TEXT}\n- link "Documentation"`),
  snapshot(TEXT.replace('"Search"', '"Different"')),
  snapshot(TEXT.replace('- main:', '- iframe "Frame":')),
  snapshot(TEXT.replace('- main:', '- iframe "Malformed "Name"":')),
])('rejects incomplete, mismatched, disabled, ambiguous, or framed results (%#)', async payload => {
  const request = jest.fn().mockResolvedValue(payload);
  await expect(resolveTargetPlan({ ...plan, request })).rejects.toThrow();
});

test('rejects duplicate queries before using the transport', async () => {
  const request = jest.fn();
  await expect(resolveTargetPlan({ ...plan, request, targets: [TARGETS[0], TARGETS[0]] })).rejects.toThrow(/duplicate/i);
  expect(request).not.toHaveBeenCalled();
});

test('resolves path labels without collecting refs in the label or row value', async () => {
  const targets = ['/', '/docs/api/', '/docs/ [e2] /end/', "/Kim's: /docs/"].map(name => ({ role: 'link', name }));
  const text = [
    '- link / [e1]:',
    '  - /url: /',
    '- link /docs/api/ [e2]: /more/ [e4]',
    '- link /docs/ [e2] /end/ [e3]',
    `- 'link /Kim''s: /docs/ [e4]'`,
  ].join('\n');
  const request = async () => snapshot(text, { refsCount: targets.length });
  await expect(resolveTargetPlan({ ...plan, targets, request })).resolves.toEqual({ snapshotId: ID, targets });
});
