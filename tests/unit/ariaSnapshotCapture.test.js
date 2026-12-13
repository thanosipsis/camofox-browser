import { jest, test, expect } from '@jest/globals';
import { captureAriaSnapshot } from '../../lib/aria-snapshot.js';

function mockPage(mainYaml, childSpecs = []) {
  const mainFrame = {};
  const frames = childSpecs.map(([name, url, yaml]) => {
    const ariaSnapshot = jest.fn().mockResolvedValue(yaml);
    return { name: () => name, url: () => url, ariaSnapshot, locator: () => ({ ariaSnapshot }) };
  });
  const ariaSnapshot = jest.fn().mockResolvedValue(mainYaml);
  const page = {
    ariaSnapshot,
    isClosed: () => false,
    locator: () => ({ ariaSnapshot }),
    frames: () => [mainFrame, ...frames],
    mainFrame: () => mainFrame,
    waitForLoadState: jest.fn().mockResolvedValue(undefined),
    waitForTimeout: jest.fn().mockResolvedValue(undefined),
  };
  return { page, frames };
}

const options = { timeoutMs: 12000, log: () => {} };

test('uses one ready-state check and one capture per eligible frame', async () => {
  const { page, frames } = mockPage('- link "Open"', [
    ['pay', 'https://example.test/pay', '- link "Open"\n- link "Open"'],
    ['analytics', 'https://example.test/analytics', '- link "Open"'],
  ]);
  const { refs, snapshot } = await captureAriaSnapshot(page, options);
  expect(page.waitForLoadState).toHaveBeenCalledWith('domcontentloaded', { timeout: 2500 });
  expect(page.waitForTimeout).not.toHaveBeenCalled();
  expect(page.ariaSnapshot).toHaveBeenCalledTimes(1);
  expect(frames[0].ariaSnapshot).toHaveBeenCalledTimes(1);
  expect(frames[1].ariaSnapshot).not.toHaveBeenCalled();
  expect(snapshot).toBe('- link "Open" [e1]\n- iframe "pay":\n  - link "Open" [e2]\n  - link "Open" [e3]');
  expect([...refs.values()]).toEqual([
    { role: 'link', name: 'Open', nth: 0 },
    { role: 'link', name: 'Open', nth: 0, frameName: 'pay', frameUrl: 'https://example.test/pay' },
    { role: 'link', name: 'Open', nth: 1, frameName: 'pay', frameUrl: 'https://example.test/pay' },
  ]);
});

test('captures an available body after the best-effort DOM-ready wait fails', async () => {
  const { page } = mockPage('- button "Show"');
  page.waitForLoadState.mockRejectedValue(new Error('DOM load timed out'));
  const { refs, snapshot } = await captureAriaSnapshot(page, { ...options, settleMs: 100 });
  expect(page.waitForTimeout).not.toHaveBeenCalled();
  expect(refs.size).toBe(1);
  expect(snapshot).toBe('- button "Show" [e1]');
});

test('raw snapshots retain frame text without collecting refs', async () => {
  const { page } = mockPage('- button "Show"', [
    ['', 'https://example.test/details', '- link "More"'],
  ]);
  const { refs, snapshot } = await captureAriaSnapshot(page, { ...options, collectRefs: false, settleMs: 100 });
  expect(refs.size).toBe(0);
  expect(snapshot).toBe('- button "Show"\n- iframe "example.test":\n  - link "More"');
  expect(page.waitForTimeout).toHaveBeenCalledWith(100);
});

test('fresh empty and failed captures have no refs after a successful call', async () => {
  const { page } = mockPage('- link "Open"');
  expect((await captureAriaSnapshot(page, options)).refs.size).toBe(1);

  page.ariaSnapshot.mockResolvedValue('  ');
  expect(await captureAriaSnapshot(page, options)).toEqual({ refs: new Map(), snapshot: null });

  page.ariaSnapshot.mockRejectedValue(new Error('body unavailable'));
  expect(await captureAriaSnapshot(page, options)).toEqual({ refs: new Map(), snapshot: null });
  expect(page.ariaSnapshot).toHaveBeenCalledTimes(4);
});

test('returns no partial refs when an iframe stalls past the deadline', async () => {
  jest.useFakeTimers();
  try {
    const { page, frames } = mockPage('- button "Show"', [
      ['pay', 'https://example.test/pay', '- link "Open"'],
    ]);
    frames[0].ariaSnapshot.mockReturnValue(new Promise(() => {}));
    const capture = captureAriaSnapshot(page, options);
    await jest.advanceTimersByTimeAsync(options.timeoutMs);
    expect(frames[0].ariaSnapshot).toHaveBeenCalledTimes(1);
    expect(await capture).toEqual({ refs: new Map(), snapshot: null });
  } finally {
    jest.useRealTimers();
  }
});
