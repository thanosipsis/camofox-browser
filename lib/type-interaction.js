import { isTimeoutError } from './browser-errors.js';

const MAX_KEY_DELAY_MS = 1000;
const MAX_KEYBOARD_COST_MS = 10000;
const TARGET_TIMEOUT_MS = 10000;
const SUBMIT_TIMEOUT_MS = 3000;
const PLAYWRIGHT_TIMEOUT_MARGIN_MS = 100;
const NON_FILLABLE_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);

export function typeValidationError({ ref, selector, text, mode, delay }, timeoutMs) {
  if (mode !== 'fill' && mode !== 'keyboard') return "mode must be 'fill' or 'keyboard'";
  if (typeof text !== 'string') return 'text is required';
  if (mode === 'fill') return !ref && !selector ? 'ref or selector required for mode=fill' : null;
  if (!Number.isFinite(delay) || delay < 0 || delay > MAX_KEY_DELAY_MS) {
    return `keyboard delay must be a number from 0 to ${MAX_KEY_DELAY_MS} ms`;
  }

  // Account for each browser call even with zero requested delay.
  const maxCharacters = Math.floor(Math.min(timeoutMs, MAX_KEYBOARD_COST_MS) / Math.max(1, delay));
  let characters = 0;
  for (const _ of text) {
    if (++characters > maxCharacters) return 'Keyboard input exceeds the typing budget. Use fill mode or shorter text.';
  }
  return null;
}

export class TypeTimeoutError extends Error {
  constructor({ mutationStarted, tabKept }) {
    super(mutationStarted
      ? 'Typing timed out after input may have reached the page. Verify the current page and submission outcome before trying again.'
      : 'Typing timed out before entering text. Take a fresh snapshot before retrying.');
    this.code = 'type_timeout';
    this.retryable = !mutationStarted;
    this.tabKept = tabKept;
  }
}

async function assertLocatorFillable(locator, timeout) {
  const info = await locator.evaluate((el) => {
    const tagName = el.tagName?.toLowerCase?.() || '';
    const type = tagName === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    const role = el.getAttribute?.('role') || '';
    const contentEditable = el.isContentEditable;
    return { tagName, type, role, contentEditable };
  }, undefined, { timeout });
  if (info.contentEditable || info.tagName === 'textarea') return;
  if (info.tagName === 'input' && !NON_FILLABLE_INPUT_TYPES.has(info.type)) return;
  if (info.role === 'textbox' || info.role === 'searchbox') return;
  const target = info.type ? `${info.tagName}[type=${info.type}]` : (info.role ? `${info.tagName}[role=${info.role}]` : info.tagName || 'element');
  throw Object.assign(new Error(`Element ${target} is not fillable. Use click for buttons and other controls.`), {
    code: 'element_not_actionable',
    statusCode: 422,
  });
}

export async function typeIntoPage(page, { text, mode, delay, submit, focusSelector }, { timeoutMs, resolveLocator, closeTab }) {
  const deadline = performance.now() + timeoutMs;
  let mutationStarted = false;

  async function run(operation, { maxMs = timeoutMs, mutates = false, minMs = 0 } = {}) {
    const ms = Math.min(maxMs, Math.floor(deadline - performance.now()));
    if (ms <= minMs) throw new TypeTimeoutError({ mutationStarted, tabKept: true });

    let timer;
    let pending = false;
    try {
      if (mutates) mutationStarted = true;
      return await Promise.race([
        operation(Math.max(1, ms - PLAYWRIGHT_TIMEOUT_MARGIN_MS)),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            pending = true;
            reject(new TypeTimeoutError({ mutationStarted, tabKept: !mutates }));
          }, ms);
        }),
      ]);
    } catch (error) {
      if (pending && mutates) await closeTab();
      if (!(error instanceof TypeTimeoutError) && isTimeoutError(error)) {
        throw new TypeTimeoutError({ mutationStarted, tabKept: true });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const locator = await run(resolveLocator, { maxMs: TARGET_TIMEOUT_MS });
  if (mode === 'fill') {
    await run((timeout) => assertLocatorFillable(locator, timeout), { maxMs: TARGET_TIMEOUT_MS });
    await run((timeout) => locator.fill(text, { timeout }), { maxMs: TARGET_TIMEOUT_MS, mutates: true });
  } else {
    if (locator) await run((timeout) => locator.focus({ timeout }), { maxMs: TARGET_TIMEOUT_MS, mutates: true });
    else if (focusSelector) await run((timeout) => page.focus(focusSelector, { timeout }), { maxMs: TARGET_TIMEOUT_MS, mutates: true });
    // Page keyboard calls have no Playwright timeout. Dispatch one character at a
    // time so an expired request cannot continue generating input server-side.
    for (const character of text) {
      await run(() => page.keyboard.type(character, { delay }), { mutates: true, minMs: delay });
    }
  }
  if (submit) await run(() => page.keyboard.press('Enter'), { maxMs: SUBMIT_TIMEOUT_MS, mutates: true });
}
