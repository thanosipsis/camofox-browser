import { acquirePageLease, isPageLeased, setLeasedPage } from './page-lease.js';

// Reads and selector waits may overlap actions that satisfy them. Protect
// their tabs from recycling without serializing the requests on a lock.
export function trackTabRequest(tabState, response) {
  if (!response || response.destroyed || response.writableEnded) return;
  tabState.activeRequests = (tabState.activeRequests ?? 0) + 1;
  const release = () => {
    response.off('finish', release);
    response.off('close', release);
    tabState.activeRequests--;
  };
  response.once('finish', release);
  response.once('close', release);
}

export function isEvaluating(tabState, now) {
  return Array.from(tabState.evaluating ?? []).some((running) => running.until > now);
}

export function claimIdleTab(session, sessionKey, tabLocks) {
  const group = session.tabGroups.get(sessionKey);
  if (!group) return null;

  const now = Date.now();
  let candidate = null;
  for (const [tabId, tabState] of group) {
    const lock = tabLocks.get(tabId);
    if (lock?.active || lock?.queue?.length || tabState.activeRequests) continue;
    if (tabState.activeDownloads || tabState.downloadWrites?.size) continue;
    if (isEvaluating(tabState, now) || isPageLeased(session, tabState.page)) continue;
    if (!candidate || tabState.toolCalls < candidate.tabState.toolCalls) {
      candidate = { tabId, tabState };
    }
  }
  if (!candidate) return null;

  // Remove the tab before cleanup yields so another action cannot start on
  // a page committed to closing. Keep its slot occupied through the close.
  const lease = acquirePageLease(session);
  setLeasedPage(lease, candidate.tabState.page);
  group.delete(candidate.tabId);
  if (!group.size) session.tabGroups.delete(sessionKey);
  return { ...candidate, lease };
}
