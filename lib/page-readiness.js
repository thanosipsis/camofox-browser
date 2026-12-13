import { isInvalidSelectorError } from './browser-errors.js';

export const MAX_PAGE_WAIT_TIMEOUT_MS = 60_000;
export const SELECTOR_WAIT_STATES = ['attached', 'detached', 'visible', 'hidden'];

export async function navigatePage(page, url, { timeout = 30_000 } = {}) {
  const deadline = performance.now() + timeout;
  const response = await page.goto(url, { waitUntil: 'commit', timeout });
  const contentType = response?.headers()?.['content-type']?.toLowerCase() || '';
  if (!contentType.startsWith('image/')) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error(`Navigation timed out after ${timeout}ms`);
    await page.waitForLoadState('domcontentloaded', { timeout: remaining });
  }
  return response;
}

export async function waitForPageReady(page, {
  selector,
  state = 'visible',
  timeout = 10_000,
  waitForNetwork = true,
  dismissConsent = false,
  log,
}) {
  const deadline = performance.now() + timeout;
  const remaining = () => Math.ceil(deadline - performance.now());
  const deadlineError = () => new Error(`Page wait timed out after ${timeout}ms`);
  const stepTimeout = (max = Infinity) => {
    const budget = remaining();
    if (budget <= 0) throw deadlineError();
    return Math.min(max, budget);
  };

  const settlePage = async () => {
    await page.waitForLoadState('domcontentloaded', { timeout: stepTimeout() });
    if (waitForNetwork) {
      await page.waitForLoadState('networkidle', { timeout: stepTimeout(5000) }).catch(() => {
        log('warn', 'networkidle timeout, continuing');
      });
    }
    const hydration = await page.waitForFunction(() => {
      const recent = performance.getEntriesByType('resource').slice(-5);
      return document.readyState === 'complete' && recent.every(entry => performance.now() - entry.responseEnd > 400);
    }, undefined, { polling: 250, timeout: stepTimeout(10_000) }).catch(() => {
      log('warn', 'hydration wait failed, continuing');
    });
    await hydration?.dispose();
    await page.waitForTimeout(stepTimeout(200));
  };

  let timer;
  let consentClick;
  try {
    const expiration = new Promise((_, reject) => {
      timer = setTimeout(() => reject(deadlineError()), timeout);
    });
    const wait = async () => {
      if (selector === undefined) await settlePage();
      if (dismissConsent === true) {
        await dismissConsentDialogs(page, stepTimeout, async (button) => {
          consentClick = button.click({ timeout: stepTimeout(1000) }).catch(() => {});
          await consentClick;
          consentClick = undefined;
        }, log);
      }
      if (selector !== undefined) {
        await page.locator(selector).first().waitFor({ state, timeout: stepTimeout() });
      }
      return remaining() > 0;
    };
    return await Promise.race([wait(), expiration]);
  } catch (err) {
    // A dispatched consent click must settle before the request releases the
    // handoff gate. Its Playwright timeout uses the remaining wait budget.
    await consentClick;
    const badSelector = err.name === 'InvalidSelectorError' ||
      isInvalidSelectorError(err) || /Unknown engine .* while parsing selector/.test(err.message);
    if (selector !== undefined && badSelector) {
      throw Object.assign(new Error('Invalid selector'), { statusCode: 400, code: 'invalid_selector' });
    }
    log('warn', 'page ready failed', { error: err.message });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function dismissConsentDialogs(page, stepTimeout, click, log) {
  // Restrict the opt-in to consent manager controls.
  const dismissSelectors = [
    '#onetrust-banner-sdk #onetrust-accept-btn-handler',
    '#onetrust-banner-sdk #onetrust-reject-all-handler',
    '#onetrust-banner-sdk #onetrust-close-btn-container button',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
    '#CybotCookiebotDialogBodyButtonDecline',
    '#qc-cmp2-ui button[mode="primary"]',
  ];

  for (const selector of dismissSelectors) {
    stepTimeout();
    const button = page.locator(selector).first();
    if (await button.isVisible().catch(() => false)) {
      await click(button);
      log('info', 'dismissed consent dialog', { selector });
      await page.waitForTimeout(stepTimeout(300));
      break;
    }
  }
}
