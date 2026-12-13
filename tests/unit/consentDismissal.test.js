import { jest } from '@jest/globals';
import { waitForPageReady } from '../../lib/page-readiness.js';

describe('consent dismissal safety contract', () => {
  test.each([undefined, false, 'false', true])('dismissConsent=%p requires explicit opt-in', async dismissConsent => {
    const click = jest.fn().mockResolvedValue(undefined);
    const page = {
      locator: jest.fn(selector => selector === '#ready'
        ? { first: () => ({ waitFor: async () => {} }) }
        : { first: () => ({ isVisible: async () => true, click }) }),
      waitForTimeout: async () => {},
    };
    const ready = await waitForPageReady(page, { selector: '#ready', dismissConsent, log: jest.fn() });
    expect(ready).toBe(true);
    expect(click).toHaveBeenCalledTimes(dismissConsent === true ? 1 : 0);
    const selectors = page.locator.mock.calls.map(([selector]) => selector);
    expect(selectors).toEqual(dismissConsent === true
      ? ['#onetrust-banner-sdk #onetrust-accept-btn-handler', '#ready'] : ['#ready']);
  });

  test('does not probe generic dialogs or overlays', async () => {
    const page = {
      locator: jest.fn(selector => selector === '#ready'
        ? { first: () => ({ waitFor: async () => {} }) }
        : { first: () => ({ isVisible: async () => false }) }),
    };
    expect(await waitForPageReady(page, { selector: '#ready', dismissConsent: true, log: jest.fn() })).toBe(true);
    for (const [selector] of page.locator.mock.calls) {
      expect(selector).toMatch(/^#(ready$|onetrust-banner-sdk |CybotCookiebotDialog|qc-cmp2-ui )/);
    }
  });
});
