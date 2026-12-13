// Tracks a page while it exists outside a session tab group. Reapers use this
// to avoid treating a session as empty during context.newPage().
export function acquirePageLease(session) {
  const leases = session.pageLeases ||= new Set();
  const lease = { page: null, released: false };
  leases.add(lease);
  return lease;
}

export function setLeasedPage(lease, page) {
  lease.page = page;
  return page;
}

export function releasePageLease(session, lease) {
  if (!lease || lease.released) return;
  lease.released = true;
  session?.pageLeases?.delete(lease);
}

export function hasActivePageLeases(session) {
  return Boolean(session?.pageLeases?.size);
}

export function isPageLeased(session, page) {
  return Boolean(page && session?.pageLeases && [...session.pageLeases].some((lease) => lease.page === page));
}

export function occupiedPageCount(session) {
  let pages;
  try {
    pages = new Set(session.context.pages());
  } catch {
    pages = new Set([...session.tabGroups.values()].flatMap(group => [...group.values()].map(tab => tab.page)));
  }
  let count = pages.size;
  for (const lease of session.pageLeases ?? []) {
    if (!pages.has(lease.page)) count++;
  }
  return count;
}

export async function reservePageSlot(session, { sessions, perSessionLimit, globalLimit, recycle, assertOpen }) {
  const remainingSlots = () => {
    let total = 0;
    for (const candidate of sessions()) total += occupiedPageCount(candidate);
    return Math.min(perSessionLimit - occupiedPageCount(session), globalLimit - total);
  };

  assertOpen();
  let available = remainingSlots();
  // A popup can put us over the limit. In that case closing one managed
  // tab would still leave no slot for this request.
  if (available === 0) {
    await recycle();
    assertOpen();
    available = remainingSlots();
  }
  if (available <= 0) {
    throw Object.assign(new Error('Maximum tabs per session reached'), { statusCode: 429 });
  }
  // No await separates the capacity check from taking the lease.
  return acquirePageLease(session);
}
