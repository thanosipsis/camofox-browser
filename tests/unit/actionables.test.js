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
