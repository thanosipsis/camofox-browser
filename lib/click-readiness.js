import { isDeadContextError, isPageCrashedError } from './browser-errors.js';

const CLICK_READY_TIMEOUT_MS = 1100;
const CLICK_READY_GRACE_MS = 80;
const CLICK_READY_POLL_MS = 40;

// This function runs in the clicked document. Poll transient DOM signals only
// so ongoing animation, timers, and network activity do not delay the click.
export function isClickDocumentReady(sample) {
  sample.start ??= performance.now();
  if (performance.now() - sample.start < sample.grace || document.readyState === 'loading') {
    return false;
  }

  const visible = (element) => element.getClientRects().length > 0
    && getComputedStyle(element).visibility === 'visible';
  const content = Array.from(document.querySelectorAll('main, [role="main"]')).find(visible)
    || document.body;
  if (!content || content.closest('[aria-busy="true"]')) return false;
  if (Array.from(content.querySelectorAll('[aria-busy="true"]')).some(visible)) return false;

  const text = (content.innerText ?? content.textContent).trim();
  if (/^(?:loading|please wait|processing|working)[\s.…!]*$/i.test(text)) return false;
  if (text) return true;

  // Icon-only controls and media are also meaningful content.
  return Array.from(content.querySelectorAll(
    'a[href], button, input, select, textarea, [role="button"], img, svg, video, canvas, iframe',
  )).some(visible);
}

export async function waitForClickReadiness(page, budgetMs = CLICK_READY_TIMEOUT_MS) {
  const timeout = Math.min(CLICK_READY_TIMEOUT_MS, budgetMs);
  if (timeout <= 0) return;

  try {
    const result = await page.waitForFunction(isClickDocumentReady, {
      grace: Math.min(CLICK_READY_GRACE_MS, timeout / 2),
    }, { polling: CLICK_READY_POLL_MS, timeout });
    await result.dispose();
  } catch (err) {
    if (isDeadContextError(err) || isPageCrashedError(err)) throw err;
    // Readiness is best effort. The click has already completed and the
    // current DOM can still be used to rebuild refs after a missed deadline.
  }
}
