import { isAmbiguousSelectorError, isInvalidSelectorError, isTimeoutError, safePageUrl } from './browser-errors.js';

const observedClicks = new WeakMap();

export function recordClickPopup(opener, popup) {
  observedClicks.get(opener)?.observePopup(popup);
}

export function createClickObserver(tabState, isManagedPopup, hasConcurrentEvaluation, beforeDispatch) {
  const { page } = tabState;
  let phase = 'preparing';
  let finished = false;
  let firstPopup;
  let popupCount = 0;

  const observer = {
    get started() { return phase !== 'preparing'; },
    get dispatched() { return phase === 'dispatched'; },

    async dispatch(input) {
      if (finished || observer.started) throw new Error('Click input is no longer available');
      beforeDispatch?.();
      phase = 'dispatching';
      tabState.refs = new Map();
      tabState.lastSnapshot = null;
      tabState.lastStructure = null;
      if (!hasConcurrentEvaluation()) observedClicks.set(page, observer);
      await input();
      phase = 'dispatched';
    },

    observePopup(popup) {
      if (hasConcurrentEvaluation()) {
        // Independent evaluation can open a popup on the same page.
        popupCount += 2;
        return;
      }
      if (popupCount++ === 0) firstPopup = popup;
    },

    details() {
      const details = { url: safePageUrl(page) };
      if (page.isClosed()) details.tabClosed = true;
      if (popupCount === 1 && firstPopup && !firstPopup.state.page.isClosed() && isManagedPopup(firstPopup)) {
        const activeTabUrl = safePageUrl(firstPopup.state.page);
        if (activeTabUrl !== 'unknown') {
          details.activeTabId = firstPopup.tabId;
          details.activeTabUrl = activeTabUrl;
        }
      }
      return details;
    },

    finish() {
      finished = true;
      if (observedClicks.get(page) === observer) observedClicks.delete(page);
    },
  };
  return observer;
}

export async function dispatchLocatorClick(observer, input) {
  try {
    await observer.dispatch(input);
  } catch (error) {
    // Playwright has already settled this action. Keep the tab available to
    // verify its effect, even if the click timed out awaiting navigation.
    if (isTimeoutError(error)) throw new Error('Click dispatch could not be confirmed', { cause: error });
    throw error;
  }
}

export function clickFailure(observer, error) {
  if (!observer?.started) return null;
  if (observer.dispatched) {
    return { status: 200, body: { ok: true, ...observer.details(), refsAvailable: false, observationIncomplete: true } };
  }
  if (isInvalidSelectorError(error) || isAmbiguousSelectorError(error)) return null;
  return {
    status: 409,
    body: {
      ok: false,
      ...observer.details(),
      code: 'click_outcome_unknown',
      error: 'The click may have been dispatched. Inspect the current page or verify the result before deciding whether to click again.',
      retryable: false,
      recovery: 'inspect_before_retry',
    },
  };
}
