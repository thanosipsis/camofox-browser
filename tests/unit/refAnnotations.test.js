import { EventEmitter } from 'node:events';
import { afterEach, expect, jest, test } from '@jest/globals';
import { getRefAnnotations } from '../../lib/ref-annotations.js';

const box = { x: -7.8, y: 10.1, width: 24.6, height: 15 };
const button = { role: 'button', name: 'Details', frameRevision: 0 };
const refs = (count) => new Map(Array.from({ length: count }, (_, nth) => [`e${nth + 1}`, { ...button, nth }]));

function mockPage(lookup) {
  const root = {};
  return Object.assign(new EventEmitter(), {
    mainFrame: () => root,
    isClosed: () => false,
    getByRole: jest.fn(() => ({ nth: index => ({ boundingBox: options => lookup(index, options) }) })),
  });
}

afterEach(() => jest.useRealTimers());

test('a slow first ref leaves other workers free and preserves duplicate ordinals in snapshot order', async () => {
  const first = Promise.withResolvers();
  const lookup = jest.fn(async nth => nth === 0 ? first.promise : { ...box, y: nth });
  const page = mockPage(lookup);
  const result = getRefAnnotations(page, refs(16), { revision: 0, deadline: performance.now() + 5000 });
  expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(4);
  expect(lookup.mock.calls.length).toBeLessThanOrEqual(8);
  await new Promise(resolve => setImmediate(resolve));
  expect(lookup).toHaveBeenCalledTimes(16);
  first.resolve(box);
  const annotations = await result;
  expect(annotations.map(({ refId, y }) => [refId, y])).toEqual(
    Array.from({ length: 16 }, (_, i) => [`e${i + 1}`, i || 10]));
  expect(page.getByRole).toHaveBeenCalledWith('button', { name: 'Details', exact: true });
});

test('retains rounding and frame coordinates while skipping stale, missing, empty and failed boxes', async () => {
  const page = mockPage(async nth => {
    if (nth === 0) throw new Error('detached');
    if (nth === 1) return null;
    if (nth === 2) return { ...box, width: 0 };
    return box;
  });
  const frame = {
    page: () => page, url: () => 'https://example.test/frame', isDetached: () => false,
    getByRole: jest.fn(() => ({ nth: index => ({ boundingBox: async () => ({ ...box, x: index + 100 }) }) })),
  };
  const targets = refs(4);
  targets.set('e9', { ...button, frame, frameUrl: frame.url(), frameRevision: 1, nth: 0 });
  targets.set('e10', { ...button, frame, frameUrl: frame.url(), nth: 1 });
  const annotations = await getRefAnnotations(page, targets, { revision: 0, deadline: performance.now() + 5000 });
  expect(frame.getByRole).toHaveBeenCalledTimes(1);
  expect(annotations).toEqual([
    { refId: 'e4', role: 'button', name: 'Details', x: -8, y: 10, width: 25, height: 15 },
    { refId: 'e10', role: 'button', name: 'Details', x: 101, y: 10, width: 25, height: 15 },
  ]);
});

test('missing refs share a deadline, cap each lookup and drain all started work', async () => {
  jest.useFakeTimers();
  const timeouts = [];
  const page = mockPage((_, { timeout }) => {
    timeouts.push(timeout);
    return new Promise((_, reject) => setTimeout(() => reject(new Error('missing')), timeout));
  });
  const result = getRefAnnotations(page, refs(100), { revision: 0, deadline: performance.now() + 1050 });
  const width = timeouts.length;
  await jest.advanceTimersByTimeAsync(1050);
  expect(await result).toEqual([]);
  expect(timeouts).toEqual([...Array(width).fill(1000), ...Array(width).fill(50)]);
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['disconnect', 'navigation', 'close'])('no new lookups after %s', async reason => {
  const controller = new AbortController();
  const page = mockPage(async () => box);
  const result = getRefAnnotations(page, refs(100), {
    revision: 0, deadline: performance.now() + 5000, signal: controller.signal,
  });
  const started = page.getByRole.mock.calls.length;
  if (reason === 'disconnect') controller.abort();
  if (reason === 'navigation') page.emit('framenavigated', page.mainFrame());
  if (reason === 'close') page.isClosed = () => true;
  await result;
  expect(page.getByRole).toHaveBeenCalledTimes(started);
});
