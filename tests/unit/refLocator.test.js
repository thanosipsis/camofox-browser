import { EventEmitter } from 'node:events';
import { expect, jest, test } from '@jest/globals';
import { getFrameRevision, getPageRevision, isSameUniqueRef, refLocator } from '../../lib/ref-locator.js';

function mockRoleScope() {
  return { getByRole: jest.fn(() => ({ nth: (index) => ({ index }) })) };
}

test('resolves the exact frame when another frame shares its URL, then refuses detach and reload', () => {
  const page = Object.assign(new EventEmitter(), mockRoleScope());
  const root = {};
  page.mainFrame = () => root;
  const url = 'https://example.test/frame';
  let detached = false;
  const frame = { ...mockRoleScope(), url: () => url, isDetached: () => detached, page: () => page };
  const sibling = { ...frame, ...mockRoleScope() };
  page.frames = () => [root, sibling, frame];
  const ref = { role: 'link', name: 'Details', nth: 1, frame, frameUrl: url, frameRevision: 0 };

  expect(refLocator(page, ref)).toEqual({ index: 1 });
  expect(frame.getByRole).toHaveBeenCalledWith('link', { name: 'Details', exact: true });
  expect(sibling.getByRole).not.toHaveBeenCalled();

  detached = true;
  page.emit('framedetached', frame);
  expect(refLocator(page, ref)).toBeNull();
  detached = false;
  page.emit('framenavigated', frame);
  expect(getFrameRevision(page, frame)).toBe(1);
  expect(getFrameRevision(page, sibling)).toBe(0);
  expect(getPageRevision(page)).toBe(2);
  expect(refLocator(page, ref)).toBeNull();
  expect(page.getByRole).not.toHaveBeenCalled();
});

test('guard requires the same unambiguous role, name and frame before and after capture', () => {
  const button = { role: 'button', name: 'Continue', nth: 0, frameRevision: 1 };
  const unique = new Map([['e1', button]]);
  const duplicate = new Map([...unique, ['e2', { ...button, nth: 1 }]]);
  const framedButton = { ...button, frame: {} };
  const movedToFrame = new Map([['e1', framedButton]]);
  const reloaded = new Map([['e1', { ...button, frameRevision: 2 }]]);
  expect(isSameUniqueRef('e1', unique, new Map(unique))).toBe(true);
  expect(isSameUniqueRef('e1', unique, new Map([...unique, ['e2', framedButton]]))).toBe(true);
  expect(isSameUniqueRef('e1', duplicate, unique)).toBe(false);
  expect(isSameUniqueRef('e1', unique, duplicate)).toBe(false);
  expect(isSameUniqueRef('e1', unique, movedToFrame)).toBe(false);
  expect(isSameUniqueRef('e1', unique, reloaded)).toBe(false);
});
