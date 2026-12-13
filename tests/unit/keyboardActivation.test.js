import { jest, test, expect } from '@jest/globals';
import { activateButton, activationError } from '../../lib/keyboard-activation.js';

const body = {
  activation: 'keyboard', ref: 'e1', expected_role: 'button',
  expected_accessible_name: 'Next', expectedVisible: '#result',
};
const info = { role: 'button', name: 'Next' };
const origin = 'https://fixture.test';
const env = process.env.CAMOFOX_KEYBOARD_ORIGINS;
afterEach(() => {
  if (env === undefined) delete process.env.CAMOFOX_KEYBOARD_ORIGINS;
  else process.env.CAMOFOX_KEYBOARD_ORIGINS = env;
});

function fixture() {
  process.env.CAMOFOX_KEYBOARD_ORIGINS = origin;
  const button = { press: jest.fn(), evaluate: jest.fn().mockResolvedValue(true), dispose: jest.fn().mockResolvedValue() };
  const target = { count: jest.fn().mockResolvedValue(1), elementHandle: async () => button };
  const expected = { isVisible: jest.fn().mockResolvedValue(false), waitFor: jest.fn() };
  const page = { url: () => origin + '/test', getByRole: () => target, locator: () => expected };
  const dispatch = jest.fn(fn => fn());
  const run = () => activateButton(page, info, body, dispatch, 4000);
  return { run, button, expected, target, dispatch };
}

test('keyboard is explicit and never accepts partial guard information', () => {
  expect(activationError({})).toBeNull();
  expect(activationError(body)).toBeNull();
  for (const change of [{ activation: 'typo' }, { coordinates: {} }, { ref: '' }, { expected_role: 'link' },
    { expected_accessible_name: '' }, { selector: 'button' }, { expectedVisible: '' }, { doubleClick: true }]) {
    expect(activationError({ ...body, ...change })).toBeTruthy();
  }
});

test.each(['origin','duplicate','existing','ineligible'])('rejects %s before dispatch', async reason => {
  const { run, button, expected, target, dispatch } = fixture();
  if (reason === 'origin') process.env.CAMOFOX_KEYBOARD_ORIGINS = origin + '.other';
  if (reason === 'duplicate') target.count.mockResolvedValue(2);
  if (reason === 'existing') expected.isVisible.mockResolvedValue(true);
  if (reason === 'ineligible') button.evaluate.mockResolvedValue(false);
  await expect(run()).rejects.toMatchObject({ code: 'keyboard_ineligible' });
  expect(dispatch).not.toHaveBeenCalled();
});

test('presses once and verifies a newly visible target', async () => {
  const { run, expected, button } = fixture();
  await run();
  expect(button.press).toHaveBeenCalledWith('Enter', expect.objectContaining({ timeout: expect.any(Number) }));
  expect(expected.waitFor).toHaveBeenCalledWith(expect.objectContaining({ state: 'visible' }));
  expect(button.dispose).toHaveBeenCalled();
});

test('missing effect after dispatch never retries', async () => {
  const { run, button, expected } = fixture();
  expected.waitFor.mockRejectedValue(new Error('missing effect'));
  await expect(run()).rejects.toThrow('Keyboard result could not be verified');
  expect(button.press).toHaveBeenCalledTimes(1);
  expect(button.dispose).toHaveBeenCalled();
});
