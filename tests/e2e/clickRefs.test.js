import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

describe('Clicking element refs', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
  });

  test('guarded clicks deliver one trusted pointer sequence at each target', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/pageA`);
      await client.evaluate(tabId, `
        document.body.innerHTML = '<button>Start</button><button style="position:fixed;right:20px;bottom:20px">End</button>';
        window.events = [];
        for (const type of ['pointerdown', 'pointerup', 'click']) {
          document.addEventListener(type, event => {
            window.events.push([event.target.textContent, type, event.isTrusted]);
          });
        }
      `);

      const expected = [];
      for (const [ref, name] of [['e2', 'End'], ['e2', 'End'], ['e1', 'Start']]) {
        const snapshot = await client.getSnapshot(tabId);
        await client.click(tabId, {
          ref, expected_role: 'button', expected_accessible_name: name, expected_snapshot_id: snapshot.snapshotId,
        });
        expected.push([name, 'pointerdown', true], [name, 'pointerup', true], [name, 'click', true]);
        expect((await client.evaluate(tabId, 'window.events')).result).toEqual(expected);
      }
    } finally {
      await client.cleanup();
    }
  });

  test('a click can return the next guarded view without replaying input', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/pageA`);
      await client.evaluate(tabId, `
        window.count = 0;
        document.body.innerHTML = '<button>Preview</button>';
        document.querySelector('button').onclick = e => e.target.textContent = 'Viewed ' + ++window.count;
      `);
      const first = await client.getSnapshot(tabId);
      const target = {
        ref: 'e1', expected_role: 'button', expected_accessible_name: 'Preview',
        expected_snapshot_id: first.snapshotId, includeSnapshot: true,
      };
      await expect(client.click(tabId, { ...target, includeSnapshot: 'false' })).rejects.toMatchObject({ status: 400 });
      const { postActionSnapshot: next } = await client.click(tabId, target);
      expect(next.snapshot).toContain('button "Viewed 1" [e1]');
      expect(next.snapshotId).toBeTruthy();
      expect(next.snapshotId).not.toEqual(first.snapshotId);
      await expect(client.click(tabId, target)).rejects.toMatchObject({ status: 409 });
      const second = await client.click(tabId, {
        ref: 'e1', expected_snapshot_id: next.snapshotId, expected_role: 'button', expected_accessible_name: 'Viewed 1',
      });
      expect(second).not.toHaveProperty('postActionSnapshot');
      expect((await client.evaluate(tabId, 'window.count')).result).toBe(2);
    } finally {
      await client.cleanup();
    }
  });

  test('clicks the unnamed element represented by a ref', async () => {
    const client = createClient(serverUrl);

    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/click-refs`);
      const snapshot = await client.getSnapshot(tabId);
      const unnamedButton = snapshot.snapshot.split('\n').find((line) => /^\s*- button \[e\d+\]/.test(line));
      const ref = unnamedButton?.match(/\[(e\d+)\]/)?.[1];

      expect(ref).toBeDefined();
      await client.click(tabId, { ref });

      const updatedSnapshot = await client.getSnapshot(tabId);
      expect(updatedSnapshot.snapshot).toContain('Clicked unnamed button');
      expect(updatedSnapshot.snapshot).not.toContain('Wrong navigation button');
    } finally {
      await client.cleanup();
    }
  });

  test('matches button names exactly when resolving refs', async () => {
    const client = createClient(serverUrl);

    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/click-refs`);
      const snapshot = await client.getSnapshot(tabId);
      const saveButton = snapshot.snapshot.split('\n').find((line) => /- button "Save" \[e\d+\]/.test(line));
      const ref = saveButton?.match(/\[(e\d+)\]/)?.[1];

      expect(ref).toBeDefined();
      await client.click(tabId, { ref });

      const updatedSnapshot = await client.getSnapshot(tabId);
      expect(updatedSnapshot.snapshot).toContain('Clicked Save');
      expect(updatedSnapshot.snapshot).not.toContain('Clicked Save all');
    } finally {
      await client.cleanup();
    }
  });

  test('clicks the unnamed element represented by a frame ref', async () => {
    const client = createClient(serverUrl);

    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/click-refs-frame`);
      const snapshot = await client.getSnapshot(tabId);
      const unnamedButton = snapshot.snapshot.split('\n').find((line) => /^\s*- button \[e\d+\]/.test(line));
      const ref = unnamedButton?.match(/\[(e\d+)\]/)?.[1];

      expect(ref).toBeDefined();
      await client.click(tabId, { ref });

      const updatedSnapshot = await client.getSnapshot(tabId);
      expect(updatedSnapshot.snapshot).toContain('Clicked unnamed frame button');
      expect(updatedSnapshot.snapshot).not.toContain('Wrong frame button');
    } finally {
      await client.cleanup();
    }
  });
});

test('another observer cannot reuse a bound click on a different document with the same button', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/pageA');
    const observe = async () => {
      await client.evaluate(tabId, `document.body.innerHTML =
        '<button type="button" onclick="document.body.dataset.hits++">Open</button>';
        document.body.dataset.hits = '0'`);
      return client.getSnapshot(tabId);
    };
    const first = await observe();
    await client.navigate(tabId, testSiteUrl + '/pageB');
    const latest = await observe();
    expect(first.snapshotId).not.toEqual(latest.snapshotId);
    expect(first.snapshot).toEqual(latest.snapshot);
    const click = id => client.click(tabId, {
      ref: 'e1', expected_role: 'button', expected_accessible_name: 'Open', expected_snapshot_id: id,
    });
    await expect(click(first.snapshotId)).rejects.toMatchObject({
      status: 409, data: { code: 'stale_snapshot' },
    });
    const hits = async () => (await client.evaluate(tabId, 'document.body.dataset.hits')).result;
    expect(await hits()).toBe('0');
    await expect(click(latest.snapshotId)).resolves.toMatchObject({ ok: true });
    expect(await hits()).toBe('1');
    await expect(click(latest.snapshotId)).rejects.toMatchObject({
      status: 409, data: { code: 'stale_snapshot' },
    });
    expect(await hits()).toBe('1');
  } finally {
    await client.cleanup();
  }
});
