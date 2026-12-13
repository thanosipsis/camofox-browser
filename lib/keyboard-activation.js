import { withTimeout } from './inflight.js';

function ineligible() {
  return Object.assign(new Error('Keyboard activation requires a unique, eligible button and a new visible target.'), {
    statusCode: 422, code: 'keyboard_ineligible',
  });
}

export function activationError(body) {
  if (body.activation === 'keyboard') {
    if (!body.ref || body.selector != null || body.coordinates != null || body.doubleClick
      || body.expected_role !== 'button' || typeof body.expected_accessible_name !== 'string'
      || !body.expected_accessible_name.trim() || typeof body.expectedVisible !== 'string'
      || !body.expectedVisible.trim() || body.expectedVisible.length > 512 || body.expectedVisible.includes('>>')) {
      return 'Keyboard activation requires a button ref, expected_role, expected_accessible_name and expectedVisible CSS selector.';
    }
  } else if ((body.activation !== undefined && body.activation !== 'pointer') || body.expectedVisible !== undefined) {
    return 'Use pointer or keyboard activation. Only keyboard accepts expectedVisible.';
  }
  return null;
}

// Restrict this alternative input method to workflows explicitly enabled by the operator.
export async function activateButton(page, info, body, dispatch, budgetMs, pinned) {
  const origin = new URL(page.url()).origin;
  const allowed = (process.env.CAMOFOX_KEYBOARD_ORIGINS || '').split(',').map(s => s.trim());
  if (!/^https?:\/\//.test(origin) || !allowed.includes(origin) || !info || info.frame || info.frameUrl
    || info.role !== 'button' || info.name !== body.expected_accessible_name || budgetMs < 500) throw ineligible();

  const deadline = performance.now() + Math.min(4000, budgetMs);
  const left = () => {
    const ms = Math.ceil(deadline - performance.now());
    if (!(ms > 0) || page.isClosed() || new URL(page.url()).origin !== origin) throw ineligible();
    return ms;
  };
  // These read-only calls have no Playwright timeout. Reject late replies even
  // if the event loop was too busy to fire the deadline timer first.
  const read = async probe => {
    const timeout = left();
    const value = await withTimeout(probe(), timeout, 'Keyboard activation', ineligible);
    left();
    return value;
  };
  const expected = page.locator('css=' + body.expectedVisible);
  const visible = () => read(() => expected.isVisible());
  const target = page.getByRole('button', { name: info.name, exact: true });
  if (await read(() => target.count()) !== 1 || await visible()) throw ineligible();

  // Pin the exact node we checked so a later render cannot retarget Enter.
  const button = pinned ?? await target.elementHandle({ timeout: Math.min(500, left()) });
  try {
    const eligible = await read(() => button.evaluate((el, origin) => {
      if (!el.isConnected || location.origin !== origin || !(el instanceof HTMLButtonElement) || el.type !== 'button'
        || el.form || el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]')
        || getComputedStyle(el).visibility !== 'visible') return false;
      const rect = el.getBoundingClientRect();
      const front = el.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return rect.width > 0 && rect.height > 0 && !!front && el.contains(front);
    }, origin));
    if (!eligible || left() <= 1) throw ineligible();
    await dispatch(async () => {
      await button.press('Enter', { timeout: Math.min(1500, left()) });
      // Failed verification is an uncertain mutation. Never retry it with a pointer.
      try {
        // waitFor backs off to 500ms. Keep Playwright's strict visibility and
        // shadow DOM semantics, but sample more often for quick transitions.
        const fastUntil = performance.now() + 1000;
        while (!await visible()) {
          const interval = performance.now() < fastUntil ? 40 : 100;
          await new Promise(resolve => setTimeout(resolve, Math.min(interval, left())));
        }
      } catch (cause) {
        throw new Error('Keyboard result could not be verified', { cause });
      }
    });
  } finally {
    if (!pinned) await button.dispose().catch(() => {});
  }
}
