import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

test('versioned text pages, changes and deferred navigation use consistent captures', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  const { userId } = client;
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/pageA');
    const read = params => client.request('GET', '/tabs/' + tabId + '/snapshot?' + new URLSearchParams({ userId, ...params }));
    const first = await read({ maxChars: 12 });
    expect(first).toMatchObject({ captureStatus: 'available', nextOffset: 12, hasMore: true });
    const second = await read({ offset: first.nextOffset, snapshotId: first.snapshotId });
    expect(second.snapshotId).toBe(first.snapshotId);
    const full = await read({});
    expect(first.snapshot + second.snapshot).toBe(full.snapshot.slice(0, 24));
    const same = await read({ mode: 'changed', snapshotId: full.snapshotId });
    expect(same).toMatchObject({ snapshotKind: 'unchanged', snapshot: '' });
    const nav = await client.request('POST', '/tabs/' + tabId + '/navigate', {
      userId, url: testSiteUrl + '/pageB', deferRefs: true,
    });
    expect(nav.refsAvailable).toBe(false);
    await expect(read({ snapshotId: same.snapshotId, offset: 1 })).rejects.toMatchObject({
      status: 409, data: { code: 'stale_snapshot' },
    });
    const wait = selector => client.request('POST', '/tabs/' + tabId + '/wait', { userId, selector, timeout: 300 });
    expect(await wait('body')).toMatchObject({ ready: true });
    expect(await wait('#never-present')).toMatchObject({ ready: false });
    const compact = await read({ mode: 'compact' });
    expect(compact.snapshot).toContain('Page B');
    expect(compact.structure).toBeUndefined();
  } finally {
    await client.cleanup();
  }
});
