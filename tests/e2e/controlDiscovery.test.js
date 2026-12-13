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

test('guarded clicks refuse reordered duplicates and still click a unique target', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/click-refs');
    await client.evaluate(tabId, `document.body.innerHTML =
      '<button id="first" onclick="document.body.dataset.clicked = this.id">Continue</button>' +
      '<button id="second" onclick="document.body.dataset.clicked = this.id">Continue</button>' +
      '<button id="unique" onclick="document.body.dataset.clicked = this.id">Inspect</button>'`);
    const first = await client.getSnapshot(tabId);
    const duplicateRef = first.snapshot.match(/button "Continue" \[(e\d+)\]/)?.[1];
    expect(duplicateRef).toBeDefined();
    await client.evaluate(tabId, 'document.body.prepend(document.getElementById("second"))');
    const result = await client.click(tabId, {
      ref: duplicateRef, expected_role: 'button', expected_accessible_name: 'Continue',
    });
    expect(result).toMatchObject({ ok: false, code: 'semantic_target_mismatch' });
    expect(await client.evaluate(tabId, 'document.body.dataset.clicked || "none"')).toMatchObject({ result: 'none' });

    const uniqueRef = result.snapshot.match(/button "Inspect" \[(e\d+)\]/)?.[1];
    expect(uniqueRef).toBeDefined();
    expect(await client.click(tabId, {
      ref: uniqueRef, expected_role: 'button', expected_accessible_name: 'Inspect',
    })).toMatchObject({ ok: true });
    expect(await client.evaluate(tabId, 'document.body.dataset.clicked')).toMatchObject({ result: 'unique' });
  } finally {
    await client.cleanup();
  }
});

test('guarded pointer clicks recheck native submission, method and owner with an unchanged name', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/click-refs');
    await client.evaluate(tabId, `document.body.innerHTML =
      '<form id="report" method="post"></form><form id="other" method="post"></form>' +
      '<button type="button" form="report">Continue</button>';
      window.clicks = 0;
      document.querySelector('button').onclick = () => ++window.clicks;
      document.addEventListener('submit', event => event.preventDefault())`);
    const first = await client.getSnapshot(tabId);
    const ref = first.snapshot.match(/button "Continue" \[(e\d+)\]/)?.[1];
    expect(ref).toBeDefined();
    const change = (expression) => client.evaluate(tabId, `document.querySelector('button').${expression}`);
    const click = (method, id) => client.click(tabId, {
      ref, expected_form_method: method, expected_form_id: id,
    });

    await change("removeAttribute('type')");
    const mismatch = { ok: false, code: 'semantic_target_mismatch' };
    expect(await click('none')).toMatchObject(mismatch);
    await change("setAttribute('formmethod', 'get')");
    expect(await click('post', 'report')).toMatchObject(mismatch);
    await change("removeAttribute('formmethod')");
    await change("setAttribute('form', 'other')");
    expect(await click('post', 'report')).toMatchObject(mismatch);
    expect(await client.evaluate(tabId, 'window.clicks')).toMatchObject({ result: 0 });

    expect(await click('post', 'other')).toMatchObject({ ok: true });
    expect(await client.evaluate(tabId, 'window.clicks')).toMatchObject({ result: 1 });
  } finally {
    await client.cleanup();
  }
});

test('input metadata honors autocomplete hints and the external form owner', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/click-refs');
    await client.evaluate(tabId, `document.body.innerHTML =
      '<form id="report" method="post"><input aria-label="First" autocomplete="cc-number"></form>' +
      '<input aria-label="Second" form="report">'`);
    await client.getSnapshot(tabId);
    const { inputs } = await client.request('GET', `/tabs/${tabId}/actionables?userId=${client.userId}`);
    expect(inputs.map(input => input.label)).toEqual(['First', 'Second']);
    for (const input of inputs) {
      expect(input.form).toMatchObject({ method: 'post', sensitiveSignals: { payment: true } });
    }
  } finally {
    await client.cleanup();
  }
});

test('discovery follows the accessible name and native form owner on crowded pages', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/click-refs');
    await client.evaluate(tabId, `document.body.innerHTML =
      '<span id="a">Catalog</span><span id="b">Stores</span>' +
      '<a href="#catalog" aria-label="Stores" aria-labelledby="a">C</a>' +
      '<a href="#stores" aria-label="Catalog" aria-labelledby="b">S</a>' +
      '<form id="report" method="post"><button form="missing">Unowned</button></form>' +
      '<button form="report">Continue</button>' +
      Array.from({length:9}, (_, i) => '<a href="#' + i + '">Item ' + i + '</a>').join(' ')`);
    const { snapshot } = await client.getSnapshot(tabId);
    const { actionables } = await client.request('GET', `/tabs/${tabId}/actionables?userId=${client.userId}`);
    const byName = name => actionables.find(item => item.label === name);
    for (const name of ['Catalog', 'Stores']) {
      const { href, ref } = byName(name);
      expect(new URL(href).hash).toBe('#' + name.toLowerCase());
      expect(snapshot).toContain(`link "${name}" [${ref}]`);
    }
    expect(byName('Continue').inForm).toBe(true);
    expect(byName('Unowned').inForm).toBe(false);
  } finally {
    await client.cleanup();
  }
});
