import { jest } from '@jest/globals';
import { webcrypto } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createContext, runInContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { inputsForRefs } from '../../lib/inputs.js';

const field = (name, nth = 0, extra = {}) => ({ role: 'textbox', name, nth, frameRevision: 0, ...extra });

function inputPage(html, matches) {
  const { document, HTMLInputElement, HTMLTextAreaElement } = parseHTML(`<html><body>${html}</body></html>`);
  // Linkedom does not implement form ownership or layout.
  for (const form of document.querySelectorAll('form')) {
    form.method = form.getAttribute('method') || 'get';
    form.target = form.getAttribute('target') || '';
    form.elements = [];
  }
  for (const element of document.querySelectorAll('input,textarea')) {
    const owner = element.getAttribute('form');
    element.form = owner === null ? element.closest('form') : document.getElementById(owner);
    element.form?.elements.push(element);
    element.autocomplete = element.getAttribute('autocomplete') || '';
    if (element.localName === 'input' && !element.type) element.type = 'text';
    element.getBoundingClientRect = () => ({
      width: 20, height: 10, top: element.hidden ? 900 : 10, bottom: 20, left: 10, right: 30,
    });
  }
  // Stand in for the browser's native getters when named controls shadow
  // the public properties on a particular form.
  class HTMLFormElement {
    get method() { return this.getAttribute('method') || 'get'; }
    get target() { return this.getAttribute('target') || ''; }
    get elements() { return [...document.querySelectorAll('input,textarea')].filter(node => node.form === this); }
  }
  const context = createContext({
    crypto: webcrypto, document, HTMLInputElement, HTMLTextAreaElement, HTMLFormElement,
    window: { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({}) },
  });
  const frame = {};
  const page = new EventEmitter();
  page.mainFrame = () => frame;
  page.getByRole = jest.fn((role, { name }) => ({
    evaluateAll: async (fn, ordinals) => {
      const ids = matches[`${role}:${name}`] ?? [];
      if (ids instanceof Error) throw ids;
      context.elements = ids.map((id) => document.getElementById(id));
      context.ordinals = ordinals;
      return runInContext(`(${fn})(elements, ordinals)`, context);
    },
  }));
  return { page, document };
}

test('groups exact duplicates while retaining hidden and missing ordinals, frame scope and ref order', async () => {
  const { page } = inputPage(`
    <input id="first" aria-label="City" hidden>
    <label for="other">Notes</label><textarea id="other">private notes</textarea>
    <input id="second" aria-label="City" value="private city" readonly>
    <input id="ignored" aria-label="City" value="not in snapshot">
    <input id="search" type="search" aria-label="City">`, {
    'textbox:City': ['first', 'second', 'ignored'],
    'textbox:Notes': ['other'],
    'textbox:Lost': new Error('detached'),
    'searchbox:City': ['search'],
  });
  const refs = new Map([
    ['e1', field('City')], ['e2', field('Notes')], ['e3', field('City', 1)], ['e4', field('Lost')],
    ['e5', field('Gone')], ['e6', field('City', 0, { role: 'searchbox' })],
    ['e7', field('Frame', 0, { frame: {} })], ['e8', field('Old', 0, { frameRevision: 1 })],
    ['e9', field('Button', 0, { role: 'button' })],
  ]);

  const result = await inputsForRefs(page, refs, Infinity);
  expect(result).not.toHaveProperty('inputsTruncated');
  const { inputs } = result;
  expect(inputs).toMatchObject([
    { ref: 'e2', inputType: 'textarea', label: 'Notes' },
    { ref: 'e3', inputType: 'text', label: 'City' },
    { ref: 'e6', inputType: 'search', label: 'City' },
  ]);
  expect(JSON.stringify(inputs)).not.toMatch(/private|identityToken|not in snapshot/);
  expect(page.getByRole.mock.calls).toEqual([
    ['textbox', { name: 'City', exact: true }],
    ['textbox', { name: 'Notes', exact: true }],
    ['textbox', { name: 'Lost', exact: true }],
    ['textbox', { name: 'Gone', exact: true }],
    ['searchbox', { name: 'City', exact: true }],
  ]);
});

test('keeps opaque identities across renames and input-driven focused replacements', async () => {
  const matches = { 'textbox:City': ['old'], 'textbox:Town': ['old'] };
  const { page, document } = inputPage('<input id="old"><input id="new"><input id="unrelated">', matches);
  const id = async (name) => (await inputsForRefs(page, new Map([['e1', field(name)]]), Infinity)).inputs[0].targetId;
  const first = await id('City');
  expect(first).toMatch(/^[\w-]{43}$/);
  expect(await id('Town')).toBe(first);
  const old = document.getElementById('old');
  old.dispatchEvent(new document.defaultView.Event('input'));
  expect(await id('Town')).toBe(first);
  old.dispatchEvent(new document.defaultView.Event('input'));
  old.remove();
  document.activeElement = document.getElementById('new');
  matches['textbox:Town'] = ['new'];
  expect(await id('Town')).toBe(first);
  document.body.appendChild(old);
  expect(await id('City')).not.toBe(first);
  matches['textbox:Town'] = ['unrelated'];
  expect(await id('Town')).not.toBe(first);
});

test('bounds simultaneous lookups and starts no further batch once the shared budget expires', async () => {
  const { page } = inputPage('', {});
  const reads = [];
  page.getByRole.mockImplementation(() => ({
    evaluateAll: () => {
      const read = Promise.withResolvers();
      reads.push(read);
      return read.promise;
    },
  }));
  const refs = new Map(Array.from({ length: 10 }, (_, i) => [`e${i}`, field(`Field ${i}`)]));
  const clock = jest.spyOn(performance, 'now').mockReturnValue(10);
  try {
    expect(await inputsForRefs(page, refs, 10)).toEqual({ inputs: [], inputsTruncated: true });
    expect(reads).toHaveLength(0);
    const pending = inputsForRefs(page, refs, 20);
    expect(reads).toHaveLength(4);
    clock.mockReturnValue(20);
    for (const [index, read] of [...reads.entries()].reverse()) {
      read.resolve([{ state: { visible: true }, identityToken: String(index) }]);
    }
    const result = await pending;
    expect(result.inputsTruncated).toBe(true);
    expect(result.inputs.map(({ ref }) => ref)).toEqual(['e0', 'e1', 'e2', 'e3']);
    expect(reads).toHaveLength(4);
  } finally {
    clock.mockRestore();
  }
});

test('an expired budget with no eligible input refs does not signal truncation', async () => {
  const { page } = inputPage('', {});
  const refs = new Map([
    ['e1', field('Frame', 0, { frame: {} })],
    ['e2', field('Old', 0, { frameRevision: 1 })],
    ['e3', field('Button', 0, { role: 'button' })],
  ]);
  expect(await inputsForRefs(page, refs, 0)).toEqual({ inputs: [] });
  expect(page.getByRole).not.toHaveBeenCalled();
});

test('discards results if the main document changes during discovery', async () => {
  const { page } = inputPage('<input id="city">', { 'textbox:City': ['city'] });
  const pending = inputsForRefs(page, new Map([['e1', field('City')]]), Infinity);
  page.emit('framenavigated', page.mainFrame());
  expect(await pending).toEqual({ inputs: [] });
});

test('the final batch inspects only enough controls to reach the 100 visible input cap', async () => {
  const { page } = inputPage('', {});
  page.getByRole.mockImplementation((role, { name }) => ({
    evaluateAll: async () => [{ state: { visible: name !== 'Field 0' }, identityToken: name }],
  }));
  const refs = new Map(Array.from({ length: 110 }, (_, i) => [`e${i}`, field(`Field ${i}`)]));
  const { inputs, inputsTruncated } = await inputsForRefs(page, refs, Infinity);
  expect(inputsTruncated).toBe(true);
  expect(inputs).toHaveLength(100);
  expect(inputs.at(-1).ref).toBe('e100');
  expect(page.getByRole).toHaveBeenCalledTimes(101);

  const exact = new Map([...refs].slice(0, 101));
  expect(await inputsForRefs(page, exact, Infinity)).toEqual({ inputs });
});

test('checks the native form owner for external and reassigned controls without reading their values', async () => {
  const { page } = inputPage(`
    <form id="account" method="post" target="_blank">
      <input type="password" value="do not relay">
    </form>
    <form id="other">
      <textarea id="memo" form="account">private memo</textarea>
      <input id="unowned" form="missing">
    </form>
    <input id="query" form="account">
    <input id="aux" form="account" autocomplete="one-time-code" value="123456">`, {
    'textbox:Query': ['query'], 'textbox:Memo': ['memo'], 'textbox:Unowned': ['unowned'],
  });
  const refs = new Map([['e1', field('Query')], ['e2', field('Memo')], ['e3', field('Unowned')]]);
  const { inputs } = await inputsForRefs(page, refs, Infinity);
  const account = {
    present: true, method: 'post', target: 'other',
    sensitiveSignals: { credentials: true, payment: false, oneTimeCode: true },
  };
  expect(inputs.map(({ form }) => form)).toMatchObject([account, account, { present: false }]);
  expect(JSON.stringify(inputs)).not.toMatch(/do not relay|private memo|123456/);
});

test.each([
  ['cc-number', true],
  ['section-a billing CC-EXP-MONTH', true],
  ['cc-csc', true],
  ['transaction-amount', true],
  ['other-cc-number', false],
  ['transaction-amount-extra', false],
])('payment signal respects autocomplete token boundaries for %s', async (autocomplete, payment) => {
  const { page } = inputPage(`
    <form>
      <input id="query"><input name="entry" autocomplete="${autocomplete}">
    </form>`, { 'textbox:Query': ['query'] });
  const { inputs: [input] } = await inputsForRefs(page, new Map([['e1', field('Query')]]), Infinity);
  expect(input.form.sensitiveSignals.payment).toBe(payment);
});

test('recognizes raw form hints when the browser does not reflect autocomplete tokens', async () => {
  const { page, document } = inputPage(`
    <form id="p"><input id="a" autocomplete="section-a cc-number"></form>
    <input id="q" form="p" autocomplete="one-time-code">
  `, { 'textbox:Search': ['q'] });
  for (const input of document.querySelectorAll('input')) {
    Object.defineProperty(input, 'autocomplete', { value: '' });
  }
  const { inputs: [fieldInfo] } = await inputsForRefs(page, new Map([['e1', field('Search')]]), Infinity);
  expect(fieldInfo.form.sensitiveSignals).toMatchObject({ payment: true, oneTimeCode: true });
});

test('a newly focused duplicate cannot inherit a still-attached field’s identity', async () => {
  const matches = { 'textbox:City': ['city'], 'textbox:State': ['state'] };
  const { page, document } = inputPage('<input id="city"><input id="state"><input id="other">', matches);
  const refs = new Map([['e1', field('City')], ['e2', field('State')]]);
  const { inputs: first } = await inputsForRefs(page, refs, Infinity);
  document.activeElement = document.getElementById('state');
  document.activeElement.dispatchEvent(new document.defaultView.Event('input'));
  document.activeElement = document.getElementById('other');
  matches['textbox:City'].push('other');
  refs.set('e3', field('City', 1));
  const { inputs: result } = await inputsForRefs(page, refs, Infinity);
  expect(new Set(result.map(input => input.targetId)).size).toBe(3);
  expect(result.slice(0, 2)).toEqual(first);
});

test.each(['method', 'target', 'elements'])('a control named %s cannot hide an external input', async (name) => {
  const { page, document } = inputPage(`
    <form id="account" method="post" target="_blank">
      <input name="${name}"><input type="password">
    </form>
    <input id="outside" form="account">`, { 'textbox:Outside': ['outside'] });
  document.getElementById('account')[name] = document.querySelector('[name]');
  const { inputs: [input] } = await inputsForRefs(page, new Map([['e1', field('Outside')]]), Infinity);
  expect(input?.form).toMatchObject({ method: 'post', target: 'other', sensitiveSignals: { credentials: true } });
});
