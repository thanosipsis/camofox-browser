import { describe, expect, jest, test } from '@jest/globals';
import { clickFailure, createClickObserver, dispatchLocatorClick, recordClickPopup } from '../../lib/click-outcome.js';

function page(path) {
  return { url: () => 'https://example.test/' + path, isClosed: jest.fn(() => false) };
}

function observe(opener, isManagedPopup, hasConcurrentEvaluation) {
  return createClickObserver({ page: opener }, isManagedPopup, hasConcurrentEvaluation);
}

function popup(tabId) {
  return { tabId, state: { page: page(tabId) } };
}

describe('click dispatch and result', () => {
  test('a timeout after input reports an uncertain outcome and never dispatches again', async () => {
    const opener = page('opener');
    const tabState = {
      page: opener, refs: new Map([['e1', 'old']]), lastSnapshot: 'old', lastStructure: {},
    };
    const observer = createClickObserver(tabState, () => true, () => false);
    const error = new Error('locator.click: Timeout 3000ms exceeded while waiting for navigation');
    let effects = 0;
    const input = async () => {
      effects++;
      throw error;
    };

    const dispatchError = await dispatchLocatorClick(observer, input).catch((caught) => caught);
    expect(dispatchError.cause).toBe(error);
    expect(clickFailure(observer, dispatchError)).toMatchObject({
      status: 409,
      body: {
        ok: false,
        url: opener.url(),
        code: 'click_outcome_unknown',
        retryable: false,
        recovery: 'inspect_before_retry',
      },
    });
    await expect(dispatchLocatorClick(observer, input)).rejects.toThrow('Click input is no longer available');
    expect(effects).toBe(1);
    expect(tabState).toMatchObject({ refs: new Map(), lastSnapshot: null, lastStructure: null });
    observer.finish();
  });

  test('a completed click remains successful if the opener closes before observation', async () => {
    const opener = page('opener');
    const observer = observe(opener, () => true, () => false);
    await observer.dispatch(async () => {});
    opener.isClosed.mockReturnValue(true);

    expect(clickFailure(observer, new Error('Target page, context or browser has been closed'))).toEqual({
      status: 200,
      body: {
        ok: true,
        url: opener.url(),
        tabClosed: true,
        refsAvailable: false,
        observationIncomplete: true,
      },
    });
    observer.finish();
  });

  test('preparing and invalid selectors retain their own errors', async () => {
    const observer = observe(page('opener'), () => true, () => false);
    expect(clickFailure(observer, new Error('Missing target'))).toBeNull();
    const error = new Error('strict mode violation: locator resolved to 2 elements');
    await expect(dispatchLocatorClick(observer, async () => { throw error; })).rejects.toBe(error);
    expect(clickFailure(observer, error)).toBeNull();
    observer.finish();
  });
});

describe('popup attribution', () => {
  test('returns a direct child of each opener without confusing parallel clicks', async () => {
    const first = page('first');
    const second = page('second');
    const firstClick = observe(first, () => true, () => false);
    const secondClick = observe(second, () => true, () => false);
    recordClickPopup(first, popup('before-dispatch'));
    await Promise.all([
      firstClick.dispatch(async () => recordClickPopup(first, popup('popup-a'))),
      secondClick.dispatch(async () => recordClickPopup(second, popup('popup-b'))),
    ]);

    expect(firstClick.details()).toEqual({
      url: first.url(), activeTabId: 'popup-a', activeTabUrl: 'https://example.test/popup-a',
    });
    expect(secondClick.details()).toEqual({
      url: second.url(), activeTabId: 'popup-b', activeTabUrl: 'https://example.test/popup-b',
    });
    firstClick.finish();
    secondClick.finish();
    recordClickPopup(first, popup('after-dispatch'));
    expect(firstClick.details().activeTabId).toBe('popup-a');
  });

  test('multiple popups stay ambiguous even when the first has already closed', async () => {
    const opener = page('opener');
    const click = observe(opener, () => true, () => false);
    await click.dispatch(async () => {
      recordClickPopup(opener, null);
      recordClickPopup(opener, popup('child'));
    });
    expect(click.details()).toEqual({ url: opener.url() });
    click.finish();
  });

  test('omits closed or no longer managed popups and overlaps with evaluation', async () => {
    const opener = page('opener');
    const child = popup('child');
    let registered = true;
    let evaluating = false;
    const click = observe(opener, () => registered, () => evaluating);
    await click.dispatch(async () => recordClickPopup(opener, child));
    child.state.page.isClosed.mockReturnValue(true);
    expect(click.details()).toEqual({ url: opener.url() });
    child.state.page.isClosed.mockReturnValue(false);
    registered = false;
    expect(click.details()).toEqual({ url: opener.url() });
    registered = true;
    evaluating = true;
    recordClickPopup(opener, popup('independent'));
    expect(click.details()).toEqual({ url: opener.url() });
    click.finish();
  });

  test('closing observation prevents late input after a handler deadline', async () => {
    const click = observe(page('opener'), () => true, () => false);
    const input = jest.fn();
    click.finish();
    await expect(click.dispatch(input)).rejects.toThrow('Click input is no longer available');
    expect(input).not.toHaveBeenCalled();
  });
});
