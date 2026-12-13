import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { expect, jest, test } from '@jest/globals';
import { actionablesForRefs } from '../../lib/actionables.js';

test('uses the visible duplicate link’s original ref even with ample unique candidates', async () => {
  const first = { role: 'link', label: 'Details', href: 'https://example.test/first', visible: false };
  const second = { role: 'link', label: 'Details', href: 'https://example.test/second', visible: true };
  const otherLinks = Array.from({ length: 8 }, (_, index) => ({ ...second, label: `Page ${index}` }));
  const refs = new Map([
    ['e1', { role: 'link', name: 'Details', nth: 0 }],
    ['e2', { role: 'link', name: 'Details', nth: 1 }],
    ...otherLinks.map(({ label }, index) => [`e${index + 3}`, { role: 'link', name: label, nth: 0 }]),
  ]);
  const exact = jest.fn().mockResolvedValue([null, { href: second.href, visible: true }]);
  const bulk = jest.fn().mockResolvedValue([first, second, ...otherLinks]);
  const frame = {};
  const page = {
    mainFrame: () => frame,
    locator: () => ({ evaluateAll: bulk }),
    getByRole: jest.fn(() => ({ evaluateAll: exact })),
  };

  const result = await actionablesForRefs(page, refs, 20, performance.now() + 1000);
  expect(result).toHaveLength(9);
  expect(result.filter((item) => item.label === 'Details')).toEqual([
    { ref: 'e2', role: 'link', label: 'Details', href: second.href, visible: true },
  ]);
  expect(bulk).toHaveBeenCalledTimes(1);
  expect(exact).toHaveBeenCalledTimes(1);
  expect(page.getByRole).toHaveBeenCalledWith('link', { name: 'Details', exact: true });
});

test.each([0, 20, 300])('a hidden twin cannot take a named link’s ref among %i ordinary links', async (count) => {
  const label = `Writer's: "Catalog"`;
  const ordinary = Array.from({ length: count }, (_, i) => `<a href="#item${i}">Item ${i}</a>`).join(' ');
  const { document, HTMLAnchorElement } = parseHTML(`<html><body>
    <span id="label">${label}</span><a id="good" aria-labelledby="label" href="#good">C</a>
    ${count === 20 ? `<span aria-hidden="true"><a href="#bad">${label}</a></span>`
      : `<a aria-hidden="true" href="#bad">${label}</a>`}
    ${ordinary}</body></html>`);
  const window = { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({}) };
  for (const element of document.querySelectorAll('a')) {
    element.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 20, right: 20, width: 20, height: 20 });
  }
  const frame = {};
  const locator = nodes => ({
    evaluateAll: async (fn, includeLabel) => runInNewContext(`(${fn})(nodes, includeLabel)`,
      { document, window, HTMLAnchorElement, nodes, includeLabel }),
  });
  const page = {
    mainFrame: () => frame,
    locator: (selector) => locator([...document.querySelectorAll(selector)]),
    getByRole: jest.fn(() => locator([document.getElementById('good')])),
  };
  const refs = new Map([
    ['e1', { role: 'link', name: label, nth: 0 }],
    ...Array.from({ length: count }, (_, i) => [`e${i + 2}`, { role: 'link', name: `Item ${i}`, nth: 0 }]),
  ]);
  const result = await actionablesForRefs(page, refs, 200, Infinity);
  expect(result).toHaveLength(Math.min(count + 1, 200));
  expect(result[0]).toMatchObject({ ref: 'e1', label, href: '#good' });
  expect(page.getByRole).toHaveBeenCalledTimes(1);
  expect(page.getByRole).toHaveBeenCalledWith('link', { name: label, exact: true });
});

test('mixes referenced labels, offscreen items and duplicate ordinals without looking up every link', async () => {
  const group = { role: 'link', name: 'More', nth: 0 };
  const refs = new Map([
    ['e1', group],
    ['e2', { role: 'link', name: 'Visible', nth: 0 }],
    ['e3', { ...group, nth: 1 }],
    ['e4', { role: 'link', name: 'Offscreen', nth: 0 }],
  ]);
  const bulk = [
    { role: 'link', needsLookup: true },
    { role: 'link', label: 'Visible', href: '#visible', visible: true },
    { role: 'link', label: 'More', href: '#second', visible: true },
    { role: 'link', label: 'Offscreen', href: '#below', visible: false },
  ];
  const exact = jest.fn().mockResolvedValue([
    { href: '#first', visible: true }, { href: '#second', visible: true },
  ]);
  const frame = {};
  const page = {
    mainFrame: () => frame,
    locator: () => ({ evaluateAll: async () => bulk }),
    getByRole: jest.fn(() => ({ evaluateAll: exact })),
  };
  const result = await actionablesForRefs(page, refs, 20, Infinity);
  expect(result.map(({ ref, href }) => [ref, href])).toEqual([
    ['e1', '#first'], ['e2', '#visible'], ['e3', '#second'],
  ]);
  expect(exact).toHaveBeenCalledTimes(1);
  expect(page.getByRole).toHaveBeenCalledWith('link', { name: 'More', exact: true });
  const expired = await actionablesForRefs(page, refs, 20, 0);
  expect(expired.map(({ ref }) => ref)).toEqual(['e2']);
  expect(exact).toHaveBeenCalledTimes(1);
});
