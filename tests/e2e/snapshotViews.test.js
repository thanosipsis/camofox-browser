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

test('versioned readers get form structure once and see changes to compact dialog text', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/pageA');
    const read = params => client.request('GET', '/tabs/' + tabId + '/snapshot?' +
      new URLSearchParams({ userId: client.userId, ...params }));
    await client.evaluate(tabId, `document.body.innerHTML =
      '<div role="alertdialog" aria-label="Review"><p>Select a record</p>' +
      '<form id="review"><input aria-label="Record"><button type="button">Confirm</button></form></div>'`);
    const first = await read({ maxChars: 20 });
    expect(first.structure.forms[0].id).toBe('review');
    expect(first.hasMore).toBe(true);
    const page = await read({ offset: first.nextOffset, snapshotId: first.snapshotId });
    expect(page.snapshotId).toBe(first.snapshotId);
    expect(page).not.toHaveProperty('structure');

    const compact = await read({ mode: 'compact' });
    expect(compact.snapshot).toContain('Select a record');
    await client.evaluate(tabId, "document.querySelector('p').textContent = 'This change is permanent'");
    const changed = await read({ mode: 'changed', snapshotId: compact.snapshotId });
    expect(changed.snapshot).toContain('This change is permanent');
  } finally {
    await client.cleanup();
  }
});

test('quoted and duplicate button names keep their ref order and viewport boxes', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/pageA');
    const names = ["Writer's #2", 'Open: Draft', 'Open: Draft', 'Compare {blue}'];
    const html = names.map((name, i) => '<button style="position:fixed;left:' +
      (20 + i * 120) + 'px;top:25px;width:110px;height:32px">' + name + '</button>').join('');
    await client.evaluate(tabId, 'document.body.innerHTML = ' + JSON.stringify(html));
    const view = await client.request('GET', '/tabs/' + tabId + '/snapshot?' +
      new URLSearchParams({ userId: client.userId, mode: 'compact', annotateScreenshot: true }));
    expect(view.refsCount).toBe(names.length);
    expect(view.screenshotAnnotations).toEqual(names.map((name, i) => ({
      refId: 'e' + (i + 1), role: 'button', name, x: 20 + i * 120, y: 25, width: 110, height: 32,
    })));
    const scoped = await client.request('GET', '/tabs/' + tabId + '/snapshot?' +
      new URLSearchParams({ userId: client.userId, scopeRef: 'e1' }));
    expect(scoped.snapshot).toContain('[e1]');
    expect(scoped.snapshot).not.toContain('[e2]');
  } finally {
    await client.cleanup();
  }
});
