import { describe, expect, jest, test } from '@jest/globals';
import { runInNewContext } from 'node:vm';
import { isClickDocumentReady, waitForClickReadiness } from '../../lib/click-readiness.js';

function createDocumentProbe() {
  let time = 0;
  const visibleElement = { getClientRects: () => [{}] };
  const content = {
    ...visibleElement,
    busy: false,
    busyDescendants: [],
    controls: [],
    innerText: 'Choose a place',
    closest: () => content.busy ? content : null,
    querySelectorAll: (selector) =>
      selector === '[aria-busy="true"]' ? content.busyDescendants : content.controls,
  };
  const document = {
    body: { ...content, innerText: 'Sidebar', busyDescendants: [visibleElement] },
    querySelectorAll: () => [content],
    readyState: 'interactive',
  };
  const evaluate = runInNewContext(`(${isClickDocumentReady})`, {
    document,
    performance: { now: () => time },
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  const sample = { grace: 80 };
  return {
    content,
    document,
    visibleElement,
    readyAt: (nextTime) => {
      time = nextTime;
      return evaluate(sample);
    },
  };
}

describe('post-click DOM readiness', () => {
  test('settles ready main content after a short grace even while other content is busy', () => {
    const { readyAt } = createDocumentProbe();
    expect(readyAt(0)).toBe(false);
    expect(readyAt(79)).toBe(false);
    expect(readyAt(80)).toBe(true);
  });

  test('waits through the fixture loading placeholder and accepts heading-only results', () => {
    const { content, readyAt } = createDocumentProbe();
    content.innerText = 'Loading';
    expect(readyAt(0)).toBe(false);
    expect(readyAt(80)).toBe(false);
    expect(readyAt(779)).toBe(false);
    content.innerText = 'Itinerary ready';
    expect(readyAt(780)).toBe(true);
  });

  test('waits for parsing, scoped busy indicators, and empty content to clear', () => {
    const { content, document, readyAt, visibleElement } = createDocumentProbe();
    document.readyState = 'loading';
    expect(readyAt(0)).toBe(false);
    expect(readyAt(80)).toBe(false);
    document.readyState = 'interactive';
    content.busy = true;
    expect(readyAt(120)).toBe(false);
    content.busy = false;
    content.busyDescendants = [visibleElement];
    expect(readyAt(160)).toBe(false);
    content.busyDescendants = [{ getClientRects: () => [] }];
    content.innerText = '';
    expect(readyAt(200)).toBe(false);
    content.controls = [visibleElement];
    expect(readyAt(240)).toBe(true);
  });
});

describe('post-click wait budget', () => {
  test('uses one bounded Playwright wait and disposes the result', async () => {
    const dispose = jest.fn().mockResolvedValue();
    const page = { waitForFunction: jest.fn().mockResolvedValue({ dispose }) };
    await waitForClickReadiness(page, 2000);
    expect(page.waitForFunction).toHaveBeenCalledTimes(1);
    expect(page.waitForFunction).toHaveBeenCalledWith(
      isClickDocumentReady, { grace: 80 }, { polling: 40, timeout: 1100 },
    );
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  test('a short budget limits the probe and its expiry is best effort', async () => {
    const page = { waitForFunction: jest.fn().mockRejectedValue(new Error('Timeout 60ms exceeded')) };
    await expect(waitForClickReadiness(page, 60)).resolves.toBeUndefined();
    expect(page.waitForFunction).toHaveBeenCalledWith(
      isClickDocumentReady, { grace: 30 }, { polling: 40, timeout: 60 },
    );
    await waitForClickReadiness(page, 0);
    expect(page.waitForFunction).toHaveBeenCalledTimes(1);
  });

  test('propagates browser closure for existing route error handling', async () => {
    const error = new Error('Target page, context or browser has been closed');
    const page = { waitForFunction: jest.fn().mockRejectedValue(error) };
    await expect(waitForClickReadiness(page)).rejects.toBe(error);
  });
});
