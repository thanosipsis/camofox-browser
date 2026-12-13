import { runInNewContext } from 'node:vm';
import { expect, jest, test } from '@jest/globals';
import { parseHTML } from 'linkedom';
import { clickFormError, matchesClickForm } from '../../lib/click-form.js';

test('form checks are opt-in and cannot be bypassed with another click path', () => {
  expect(clickFormError({ selector: 'button' })).toBeNull();
  const body = { ref: 'e1', expected_form_method: 'none' };
  expect(clickFormError(body)).toBeNull();
  expect(clickFormError({ ...body, expected_form_method: 'post', expected_form_id: 'report' })).toBeNull();
  for (const change of [
    { ref: undefined }, { ref: ' ' }, { coordinates: { x: 1, y: 2 } }, { selector: 'button' },
    { activation: 'keyboard' }, { doubleClick: true }, { expected_form_method: null },
    { expected_role: ' ' }, { expected_accessible_name: 3 },
    { expected_form_method: 'invalid' }, { expected_form_id: '' }, { expected_form_id: 3 },
    { expected_form_id: 'a'.repeat(513) }, { expected_form_method: undefined, expected_form_id: 'report' },
  ]) expect(clickFormError({ ...body, ...change })).toBeTruthy();
});

function fixture(html) {
  const { document, HTMLButtonElement, HTMLInputElement, HTMLFormElement, Element } =
    parseHTML(`<html><body>${html}</body></html>`);
  // Supply the native properties linkedom does not implement.
  for (const form of document.querySelectorAll('form')) Object.setPrototypeOf(form, HTMLFormElement.prototype);
  const node = document.querySelector('button,input,[role="button"]');
  if (node.localName === 'button' && !node.type) node.type = 'submit';
  Object.defineProperty(node, 'form', {
    get: () => node.hasAttribute('form') ? document.getElementById(node.getAttribute('form')) : node.closest('form'),
  });
  const handle = { scrollIntoViewIfNeeded: jest.fn() };
  const elements = [node];
  const locator = {
    evaluateAll: jest.fn(async (fn, args) => {
      expect(args.target).toBe(handle);
      return runInNewContext(`(${fn})(elements, args)`, {
        elements, args: { ...args, target: node }, document,
        HTMLButtonElement, HTMLInputElement, HTMLFormElement, Element, CSS: { escape: String },
      });
    }),
  };
  const check = (formMethod, formId, budget = () => 1000) =>
    matchesClickForm(locator, handle, { formMethod, formId }, budget);
  return { node, handle, elements, locator, check };
}

test.each([
  ['<button>Continue</button>', 'none'],
  ['<form method="POST"><button type="button">Continue</button></form>', 'none'],
  ['<form><button>Continue</button></form>', 'get'],
  ['<form method="POST"><button>Continue</button></form>', 'post'],
  ['<form method="POST"><button formmethod="">Continue</button></form>', 'get'],
  ['<form method="POST"><button formmethod="other">Continue</button></form>', 'get'],
  ['<form method="dialog"><input type="submit"></form>', 'dialog'],
  ['<form method="get"><input type="image" formmethod="POST"></form>', 'post'],
])('checks the effective method for %s', async (html, expected) => {
  const { check } = fixture(html);
  for (const method of ['none', 'get', 'post', 'dialog']) {
    expect(await check(method)).toBe(method === expected);
  }
});

test('checks the live external owner after scrolling and rejects ambiguous IDs', async () => {
  const { node, handle, check } = fixture(`
    <form id="a"><button type="button">Continue</button></form>
    <form id="b" method="post"></form>`);
  handle.scrollIntoViewIfNeeded.mockImplementationOnce(() => {
    node.type = 'submit';
    node.setAttribute('form', 'b');
  });
  expect(await check('none')).toBe(false);
  expect(await check('get', 'a')).toBe(false);
  expect(await check('post', 'a')).toBe(false);
  node.form.method = node; // A named control can hide the form property.
  expect(await check('post', 'b')).toBe(true);
  node.ownerDocument.body.insertAdjacentHTML('beforeend', '<div id="b"></div>');
  expect(await check('post', 'b')).toBe(false);
});

test('a custom role, reset or disabled button cannot pass as a plain native button', async () => {
  for (const html of ['<div role="button"></div>', '<button type="reset"></button>', '<button disabled></button>']) {
    expect(await fixture(html).check('none')).toBe(false);
  }
});

test('rejects duplicate matches, replacement nodes and detachment before dispatch', async () => {
  const { node, elements, check } = fixture('<button>Continue</button>');
  elements.push(node.cloneNode(true));
  expect(await check('none')).toBe(false);
  elements.shift();
  expect(await check('none')).toBe(false);
  elements[0] = node;
  node.remove();
  expect(await check('none')).toBe(false);
});

test('fails closed on a lost context, failed scroll or expired input budget', async () => {
  const { locator, handle, check } = fixture('<button type="button">Continue</button>');
  handle.scrollIntoViewIfNeeded.mockRejectedValueOnce(new Error('detached'));
  expect(await check('none')).toBe(false);
  expect(locator.evaluateAll).not.toHaveBeenCalled();
  locator.evaluateAll.mockRejectedValueOnce(new Error('context destroyed'));
  expect(await check('none')).toBe(false);
  expect(await check('none', undefined, () => 0)).toBe(false);
  let left = 100;
  locator.evaluateAll.mockImplementationOnce(async () => {
    left = 0;
    return true;
  });
  expect(await check('none', undefined, () => left)).toBe(false);
});
