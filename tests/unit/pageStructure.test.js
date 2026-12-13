import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { extractPageStructure } from '../../lib/page-structure.js';

function documentScope(html, roleMatches = {}, frame = {}) {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  document.forms = document.querySelectorAll('form');
  for (const control of document.querySelectorAll('input, select, textarea, button')) {
    const ownerId = control.getAttribute('form');
    control.form = ownerId === null ? control.closest('form') : document.getElementById(ownerId);
    if (control.localName === 'button' && !control.type) control.type = 'submit';
    if (control.localName === 'input' && !control.type) control.type = 'text';
  }
  const evaluate = (fn, ...args) => runInNewContext(`(${fn})(...args)`, { document, args });
  const locator = (elements) => ({
    and: (other) => locator(elements.filter((element) => other.elements.includes(element))),
    or: (other) => locator([...new Set([...elements, ...other.elements])]),
    nth: (index) => locator(elements.slice(index, index + 1)),
    evaluateAll: async (fn, args) => evaluate(fn, elements, args),
    elements,
  });
  return {
    isClosed: () => false,
    evaluate: async (fn, args) => evaluate(fn, args),
    locator: (selector) => locator([...document.querySelectorAll(selector)]),
    getByRole: (role, { name }) => locator((roleMatches[`${role}:${name}`] || []).map((id) => document.getElementById(id))),
    url: () => frame.url,
    name: () => frame.name || '',
  };
}

const ariaRef = (role, name, nth = 0, frame = {}) => ({ role, name, nth, ...frame });

test('finds true submitters, reads their effective methods, and suppresses populated values', async () => {
  const page = documentScope(`
    <span id="external-label">Send report</span>
    <button id="external" form="first" aria-labelledby="external-label" aria-label="Wrong" formmethod="POST">Send</button>
    <form id="first" method="GET">
      <input id="phone" aria-label="Phone" value="5551234567">
      <input id="csrf" type="hidden" value="hidden-token">
      <button id="local">Run report</button>
      <button id="invalid" formmethod="invalid">Invalid override</button>
      <button id="reset" type="reset">Reset</button>
      <button id="open" type="button">Open tools</button>
      <button id="transfer" form="second" formmethod="dialog">Open dialog</button>
      <input id="image" type="image" alt="Send image" formmethod="POST">
      <input id="with-other-owner" form="second" value="moved field">
    </form>
    <form id="second" method="POST"><input id="account" value="payee name"></form>
  `, {
    'textbox:Phone': ['phone'],
    'button:Run report': ['local'],
    'button:Send report': ['external'],
    'button:Open dialog': ['transfer'],
  });
  const refs = new Map([
    ['e1', ariaRef('textbox', 'Phone')],
    ['e2', ariaRef('button', 'Run report')],
    ['e3', ariaRef('button', 'Send report')],
    ['e4', ariaRef('button', 'Open dialog')],
  ]);

  const structure = await extractPageStructure(page, { refs });
  const [first, second] = structure.forms;
  expect(first.fields).toMatchObject([{ id: 'phone', ref: 'e1' }]);
  expect(second.fields.map(({ id }) => id)).toEqual(['with-other-owner', 'account']);
  expect(first.submitControls).toMatchObject([
    { id: 'external', label: 'Send report', method: 'post', refStatus: 'resolved', ref: 'e3' },
    { id: 'local', label: 'Run report', method: 'get', refStatus: 'resolved', ref: 'e2' },
    { id: 'invalid', method: 'get', refStatus: 'unresolved' },
    { id: 'image', label: 'Send image', method: 'post', refStatus: 'unresolved' },
  ]);
  expect(second.submitControls).toMatchObject([
    { id: 'transfer', method: 'dialog', ref: 'e4' },
  ]);
  expect(JSON.stringify(structure)).not.toMatch(/5551234567|hidden-token|payee name|moved field|selector/);
});

test('leaves duplicate and misidentified submitters unresolved and scopes matches to exact frames', async () => {
  const frameInfo = { url: 'https://example.test/form', name: 'embedded' };
  const frame = documentScope('<form id="embedded" method="post"><button id="frame">Continue</button></form>', {
    'button:Continue': ['frame'],
  }, frameInfo);
  const page = documentScope(`
    <button id="unowned">Review</button>
    <form id="first"><button id="local">Continue</button><button id="review">Review</button>
      <button id="save-one">Save</button></form>
    <form id="second"><button id="save-two">Save</button><button id="legacy">Legacy</button></form>
  `, {
    'button:Continue': ['local'],
    'button:Review': ['unowned', 'review'],
    'button:Save': ['save-one', 'save-two'],
    'button:Legacy': ['legacy'],
  });
  const refs = new Map([
    ['e1', ariaRef('button', 'Continue')],
    ['e2', ariaRef('button', 'Review')],
    ['e4', ariaRef('button', 'Save')],
    ['e5', ariaRef('button', 'Save', 1)],
    ['e6', ariaRef('button', 'Continue', 0, { frame, frameUrl: frameInfo.url })],
    ['e7', ariaRef('button', 'Legacy', 0, { frameUrl: frameInfo.url })],
  ]);
  const { forms } = await extractPageStructure(page, { refs });
  expect(forms.map((form) => form.submitControls.map(({ ref }) => ref))).toEqual([
    ['e1', undefined, undefined], [undefined, undefined], ['e6'],
  ]);
  expect(forms[0].submitControls[1].refStatus).toBe('unresolved');
  expect(forms[1].submitControls[0].refStatus).toBe('unresolved');
  expect(forms[2]).toMatchObject({
    frameName: 'embedded', frameUrl: frameInfo.url, submitControls: [{ ref: 'e6', method: 'post' }],
  });
});

test('sensitive selects omit options when autocomplete is available only in markup', async () => {
  const page = documentScope(`
    <form>
      <select id="entry" autocomplete="section-a billing cc-exp-year">
        <option value="private">private</option>
      </select>
      <select id="plain"><option value="public">public</option></select>
    </form>
  `);
  const { forms } = await extractPageStructure(page);
  expect(forms[0].fields[0].options).toBeUndefined();
  expect(forms[0].fields[1].options[0].value).toBe('public');
});
