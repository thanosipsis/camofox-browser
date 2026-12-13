import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { navigatePage, waitForPageReady } from '../../lib/page-readiness.js';

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const log = jest.fn();

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('targeted page wait', () => {
  test.each(['attached', 'detached', 'visible', 'hidden'])('waits for %s without settling the page', async state => {
    const waitFor = jest.fn().mockResolvedValue(undefined);
    const page = {
      locator: jest.fn(() => ({ first: () => ({ waitFor }) })),
      waitForLoadState: jest.fn(),
      waitForFunction: jest.fn(),
    };

    await expect(waitForPageReady(page, { selector: '#result', state, timeout: 500, log })).resolves.toBe(true);
    expect(page.locator).toHaveBeenCalledWith('#result');
    expect(waitFor).toHaveBeenCalledWith({ state, timeout: 500 });
    expect(page.waitForLoadState).not.toHaveBeenCalled();
    expect(page.waitForFunction).not.toHaveBeenCalled();
  });

  test('defaults to visible and returns false within budget when the browser stalls', async () => {
    const waitFor = jest.fn(() => new Promise(() => {}));
    const page = { locator: () => ({ first: () => ({ waitFor }) }) };
    const result = waitForPageReady(page, { selector: '#result', timeout: 25, log });

    expect(waitFor).toHaveBeenCalledWith({ state: 'visible', timeout: 25 });
    await jest.advanceTimersByTimeAsync(25);
    await expect(result).resolves.toBe(false);
  });

  test.each(['Unexpected token in selector', 'Unknown engine "other" while parsing selector other=example'])(
    'returns a client error for %s', async message => {
      const waitFor = jest.fn().mockRejectedValue(new Error(message));
      const page = { locator: () => ({ first: () => ({ waitFor }) }) };

      await expect(waitForPageReady(page, { selector: '[', log })).rejects.toMatchObject({
        statusCode: 400,
        code: 'invalid_selector',
      });
    },
  );

  test('drains a dispatched consent click when its timeout reaches the deadline', async () => {
    const click = jest.fn(() => delay(30));
    const waitFor = jest.fn();
    const button = { isVisible: async () => true, click, waitFor };
    const page = { locator: () => ({ first: () => button }) };
    let result;
    const pending = waitForPageReady(page, { selector: '#result', dismissConsent: true, timeout: 25, log })
      .then(ready => { result = ready; });

    await jest.advanceTimersByTimeAsync(25);
    expect(result).toBeUndefined();
    expect(click).toHaveBeenCalledWith({ timeout: 25 });
    await jest.advanceTimersByTimeAsync(5);
    await pending;
    expect(result).toBe(false);
    expect(waitFor).not.toHaveBeenCalled();
  });
});

describe('generic page wait', () => {
  test('shares one deadline between loads, hydration and settling', async () => {
    const page = {
      waitForLoadState: jest.fn(() => delay(200)),
      waitForFunction: jest.fn(() => delay(200)),
      waitForTimeout: jest.fn(ms => delay(ms)),
    };
    const result = waitForPageReady(page, { timeout: 700, log });

    await jest.advanceTimersByTimeAsync(700);
    await expect(result).resolves.toBe(false);
    expect(page.waitForLoadState.mock.calls).toEqual([
      ['domcontentloaded', { timeout: 700 }],
      ['networkidle', { timeout: 500 }],
    ]);
    expect(page.waitForFunction).toHaveBeenCalledWith(expect.any(Function), undefined, { polling: 250, timeout: 300 });
    expect(page.waitForTimeout).toHaveBeenCalledWith(100);
  });

  test('does not start consent work if an earlier phase resumes after the deadline', async () => {
    const page = {
      waitForLoadState: jest.fn(() => delay(200)),
      locator: jest.fn(),
    };
    const result = waitForPageReady(page, { timeout: 50, dismissConsent: true, log });

    await jest.advanceTimersByTimeAsync(200);
    await expect(result).resolves.toBe(false);
    expect(page.locator).not.toHaveBeenCalled();
  });
});

describe('navigation readiness', () => {
  test('spends only the remaining navigation budget on DOMContentLoaded', async () => {
    const response = { headers: () => ({ 'content-type': 'text/html' }), status: () => 503 };
    const page = {
      goto: jest.fn(async () => {
        await delay(300);
        return response;
      }),
      waitForLoadState: jest.fn().mockResolvedValue(undefined),
    };

    const result = navigatePage(page, 'https://example.test/', { timeout: 500 });
    await jest.advanceTimersByTimeAsync(300);
    await expect(result).resolves.toBe(response);
    expect(page.goto).toHaveBeenCalledWith('https://example.test/', { waitUntil: 'commit', timeout: 500 });
    expect(page.waitForLoadState).toHaveBeenCalledWith('domcontentloaded', { timeout: 200 });
  });

  test('returns an image response without waiting for DOMContentLoaded', async () => {
    const response = { headers: () => ({ 'content-type': 'image/png' }) };
    const page = { goto: jest.fn().mockResolvedValue(response), waitForLoadState: jest.fn() };

    await expect(navigatePage(page, 'https://example.test/art.png')).resolves.toBe(response);
    expect(page.waitForLoadState).not.toHaveBeenCalled();
  });
});
