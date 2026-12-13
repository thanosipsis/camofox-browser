import { jest } from '@jest/globals';
import { typeIntoPage, typeValidationError } from '../../lib/type-interaction.js';

const input = { tagName: 'input', type: 'text' };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function fixture() {
  const page = {
    keyboard: { type: jest.fn(), press: jest.fn() },
    focus: jest.fn(),
  };
  const locator = { evaluate: jest.fn().mockResolvedValue(input), fill: jest.fn(), focus: jest.fn() };
  const closeTab = jest.fn();
  const run = (options = {}, resolveLocator = () => locator) => typeIntoPage(
    page,
    { text: 'abc', mode: 'fill', delay: 30, submit: true, ...options },
    { timeoutMs: 1000, resolveLocator, closeTab },
  );
  return { page, locator, closeTab, run };
}

describe('typing deadlines', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('fills the field and sends Enter once', async () => {
    const { page, locator, run } = fixture();
    await run();

    expect(locator.evaluate).toHaveBeenCalledWith(expect.any(Function), undefined, { timeout: 900 });
    expect(locator.fill).toHaveBeenCalledWith('abc', { timeout: 900 });
    expect(page.keyboard.press).toHaveBeenCalledTimes(1);
    expect(page.keyboard.press).toHaveBeenCalledWith('Enter');
  });

  test('types native keyboard events in order, including Unicode characters', async () => {
    const { page, run } = fixture();
    await run({ mode: 'keyboard', text: 'a😀b', focusSelector: '#input' }, () => null);

    expect(page.focus).toHaveBeenCalledWith('#input', { timeout: 900 });
    expect(page.keyboard.type.mock.calls).toEqual([['a', { delay: 30 }], ['😀', { delay: 30 }], ['b', { delay: 30 }]]);
    expect(page.keyboard.press).toHaveBeenCalledWith('Enter');
  });

  test('a stalled fill preflight cannot start fill or submit when it eventually settles', async () => {
    const { page, locator, closeTab, run } = fixture();
    const inspection = deferred();
    locator.evaluate.mockReturnValue(inspection.promise);
    const result = run().catch(error => error);
    await jest.advanceTimersByTimeAsync(1000);

    expect(await result).toMatchObject({ code: 'type_timeout', retryable: true, tabKept: true });
    inspection.resolve(input);
    await jest.advanceTimersByTimeAsync(10);
    expect(locator.fill).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalled();
    expect(closeTab).not.toHaveBeenCalled();
  });

  test('a Playwright fill timeout leaves the tab open and disallows an automatic retry', async () => {
    const { page, locator, closeTab, run } = fixture();
    locator.fill.mockRejectedValue(new Error('Timeout 900ms exceeded'));

    await expect(run()).rejects.toMatchObject({ retryable: false, tabKept: true });
    expect(page.keyboard.press).not.toHaveBeenCalled();
    expect(closeTab).not.toHaveBeenCalled();
  });

  test('a stalled character closes the tab and prevents later characters or Enter', async () => {
    const { page, closeTab, run } = fixture();
    const character = deferred();
    page.keyboard.type.mockReturnValueOnce(character.promise);
    const closed = deferred();
    closeTab.mockReturnValue(closed.promise);
    const finished = jest.fn();
    const result = run({ mode: 'keyboard' }, () => null).catch(error => { finished(); return error; });
    await jest.advanceTimersByTimeAsync(1000);

    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(finished).not.toHaveBeenCalled();
    closed.resolve();
    expect(await result).toMatchObject({ code: 'type_timeout', retryable: false, tabKept: false });
    character.resolve();
    await jest.advanceTimersByTimeAsync(10);
    expect(page.keyboard.type).toHaveBeenCalledTimes(1);
    expect(page.keyboard.press).not.toHaveBeenCalled();
  });

  test('a stalled Enter press closes the tab and reports an uncertain outcome', async () => {
    const { page, closeTab, run } = fixture();
    const press = deferred();
    page.keyboard.press.mockReturnValue(press.promise);
    const result = run().catch(error => error);
    await jest.advanceTimersByTimeAsync(1000);

    expect(await result).toMatchObject({ code: 'type_timeout', retryable: false, tabKept: false });
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(page.keyboard.press).toHaveBeenCalledTimes(1);
    press.resolve();
  });
});

describe('keyboard input budget', () => {
  const check = (text, delay, timeoutMs = 30000) => typeValidationError({ text, mode: 'keyboard', delay }, timeoutMs);

  test.each([-1, 1001, Infinity, NaN, '30', null])('rejects invalid delay %p', delay => {
    expect(check('a', delay)).toContain('keyboard delay');
  });

  test('limits the number of keyboard calls and counts Unicode code points', () => {
    expect(check('😀'.repeat(10), 1000)).toBeNull();
    expect(check('😀'.repeat(11), 1000)).toContain('exceeds');
    expect(check('a'.repeat(10001), 0)).toContain('exceeds');
    expect(check('abc', 500, 1000)).toContain('exceeds');
  });
});
