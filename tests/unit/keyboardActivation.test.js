import { jest, test, expect } from '@jest/globals';
import { activateButton, activationError } from '../../lib/keyboard-activation.js';
import { clickFailure, createClickObserver } from '../../lib/click-outcome.js';

const body = {
  activation: 'keyboard', ref: 'e1', expected_role: 'button',
  expected_accessible_name: 'Next', expectedVisible: '#result',
};
const info = { role: 'button', name: 'Next' };
const origin = 'https://fixture.test';
const env = process.env.CAMOFOX_KEYBOARD_ORIGINS;
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  if (env === undefined) delete process.env.CAMOFOX_KEYBOARD_ORIGINS;
  else process.env.CAMOFOX_KEYBOARD_ORIGINS = env;
});

function fixture() {
  process.env.CAMOFOX_KEYBOARD_ORIGINS = origin;
  const button = { press: jest.fn(), evaluate: jest.fn().mockResolvedValue(true), dispose: jest.fn().mockResolvedValue() };
  const target = { count: jest.fn().mockResolvedValue(1), elementHandle: async () => button };
  const expected = { isVisible: jest.fn(async () => button.press.mock.calls.length > 0) };
  const page = {
    url: jest.fn(() => origin + '/test'), isClosed: jest.fn(() => false),
    getByRole: () => target, locator: jest.fn(() => expected),
  };
  const dispatch = jest.fn(fn => fn());
  const run = (budgetMs = 4000) => activateButton(page, info, body, dispatch, budgetMs);
  return { run, button, expected, target, dispatch, page };
}

test('keyboard is explicit and never accepts partial guard information', () => {
  expect(activationError({})).toBeNull();
  expect(activationError(body)).toBeNull();
  for (const change of [{ activation: 'typo' }, { coordinates: {} }, { ref: '' }, { expected_role: 'link' },
    { expected_accessible_name: '' }, { selector: 'button' }, { expectedVisible: '' }, { doubleClick: true }]) {
    expect(activationError({ ...body, ...change })).toBeTruthy();
  }
});

test.each(['origin', 'duplicate', 'existing', 'ineligible', 'detached'])('rejects %s before dispatch', async reason => {
  const { run, button, expected, target, dispatch } = fixture();
  if (reason === 'origin') process.env.CAMOFOX_KEYBOARD_ORIGINS = origin + '.other';
  if (reason === 'duplicate') target.count.mockResolvedValue(2);
  if (reason === 'existing') expected.isVisible.mockResolvedValue(true);
  if (reason === 'ineligible') button.evaluate.mockResolvedValue(false);
  if (reason === 'detached') button.evaluate.mockImplementation(async check => check({ isConnected: false }));
  await expect(run()).rejects.toMatchObject({ code: 'keyboard_ineligible' });
  expect(dispatch).not.toHaveBeenCalled();
});

test('presses once and verifies a newly visible target', async () => {
  const { run, expected, button, page } = fixture();
  await run();
  expect(page.locator).toHaveBeenCalledWith('css=#result');
  expect(button.press).toHaveBeenCalledWith('Enter', expect.objectContaining({ timeout: expect.any(Number) }));
  expect(button.press).toHaveBeenCalledTimes(1);
  expect(expected.isVisible).toHaveBeenCalledTimes(2);
  expect(button.dispose).toHaveBeenCalled();
});

test('confirms a delayed result within one short polling interval', async () => {
  jest.useFakeTimers();
  const { run, button, expected } = fixture();
  expected.isVisible.mockImplementation(async () => performance.now() >= 350);
  const completion = run().then(() => performance.now());
  await jest.runAllTimersAsync();
  const confirmedAt = await completion;
  expect(confirmedAt).toBeGreaterThanOrEqual(350);
  expect(confirmedAt).toBeLessThanOrEqual(390);
  expect(button.press).toHaveBeenCalledTimes(1);
});

test.each(['ambiguous', 'closed', 'wrong origin', 'late'])('rejects invalid results after dispatch (%s)', async reason => {
  jest.useFakeTimers();
  const { run, button, expected, page, dispatch } = fixture();
  const observer = createClickObserver({ page }, () => false, () => false);
  dispatch.mockImplementation(fn => observer.dispatch(fn));
  expected.isVisible.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
    if (reason === 'ambiguous') throw new Error('strict mode violation: locator resolved to 2 elements');
    if (reason === 'closed') page.isClosed.mockReturnValue(true);
    if (reason === 'wrong origin') page.url.mockReturnValue('https://other.test/');
    if (reason === 'late') jest.spyOn(performance, 'now').mockReturnValue(4001);
    return true;
  });
  const error = await run().catch(err => err);
  observer.finish();
  expect(error).toHaveProperty('message', 'Keyboard result could not be verified');
  expect(clickFailure(observer, error)).toMatchObject({
    status: 409, body: { code: 'click_outcome_unknown', retryable: false },
  });
  expect(button.press).toHaveBeenCalledTimes(1);
  expect(expected.isVisible).toHaveBeenCalledTimes(2);
  expect(button.dispose).toHaveBeenCalled();
});

test.each(['absent', 'stalled'])('uses only the remaining budget after Enter (%s result)', async reason => {
  jest.useFakeTimers();
  const { run, button, expected } = fixture();
  button.press.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 300)));
  expected.isVisible.mockResolvedValue(false);
  if (reason === 'stalled') expected.isVisible.mockResolvedValueOnce(false).mockImplementation(() => new Promise(() => {}));
  const rejection = expect(run(500)).rejects.toThrow('Keyboard result could not be verified');
  await jest.runAllTimersAsync();
  await rejection;
  expect(performance.now()).toBe(500);
  expect(button.press).toHaveBeenCalledTimes(1);
  if (reason === 'stalled') expect(expected.isVisible).toHaveBeenCalledTimes(2);
});

test('caps both polling time and browser traffic for a missing result', async () => {
  jest.useFakeTimers();
  const { run, expected } = fixture();
  expected.isVisible.mockResolvedValue(false);
  const rejection = expect(run(10_000)).rejects.toThrow('Keyboard result could not be verified');
  await jest.runAllTimersAsync();
  await rejection;
  expect(performance.now()).toBe(4000);
  expect(expected.isVisible.mock.calls.length).toBeLessThan(60);
});

test('a stalled preflight cannot dispatch after the deadline', async () => {
  jest.useFakeTimers();
  const { run, button, dispatch } = fixture();
  button.evaluate.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(true), 700)));
  const rejection = expect(run(500)).rejects.toMatchObject({ code: 'keyboard_ineligible' });
  await jest.advanceTimersByTimeAsync(500);
  await rejection;
  await jest.runAllTimersAsync();
  expect(dispatch).not.toHaveBeenCalled();
  expect(button.dispose).toHaveBeenCalled();
});
