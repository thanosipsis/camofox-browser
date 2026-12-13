import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

test('disappearing buttons and textboxes cannot exhaust discovery or close the tab', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/click-refs');
    const controls = () => client.request('GET', `/tabs/${tabId}/actionables?userId=${client.userId}`, null, { timeout: 4000 });
    await client.evaluate(tabId, `document.body.innerHTML = Array.from({length:36}, (_, i) =>
      '<button>Old ' + i + '</button><input aria-label="Input ' + i + '">').join('')`);
    expect((await client.getSnapshot(tabId)).refsCount).toBeGreaterThanOrEqual(72);
    await client.evaluate(tabId, 'document.body.innerHTML = "<button>Next</button>"');
    expect(await controls()).toMatchObject({ actionables: [], inputs: [] });
    expect((await client.getSnapshot(tabId)).snapshot).toContain('button "Next"');
    expect((await controls()).actionables).toMatchObject([{ label: 'Next' }]);
  } finally {
    await client.cleanup();
  }
});

test('an empty rebuild invalidates old controls and a renamed target cannot be clicked', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/click-refs');
    await client.evaluate(tabId, 'document.body.innerHTML = "<button>Next</button>"');
    const first = await client.getSnapshot(tabId);
    const ref = first.snapshot.match(/button "Next" \[(e\d+)\]/)?.[1];
    expect(ref).toBeDefined();
    await client.evaluate(tabId, `document.querySelector('button').textContent = 'Other';
      document.querySelector('button').onclick = () => document.body.textContent = 'Wrong action'`);
    const result = await client.click(tabId, { ref, expected_role: 'button', expected_accessible_name: 'Next' });
    expect(result).toMatchObject({ ok: false, code: 'semantic_target_mismatch' });
    expect((await client.getSnapshot(tabId)).snapshot).toContain('button "Other"');
    await client.evaluate(tabId, 'document.body.textContent = "Loading"');
    expect((await client.getSnapshot(tabId)).refsCount).toBe(0);
  } finally {
    await client.cleanup();
  }
});
