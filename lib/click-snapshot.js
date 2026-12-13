import { getPageRevision } from './ref-locator.js';
import { cachedSnapshotView, staleSnapshot } from './snapshot-view.js';

export function clickSnapshotError(body) {
  const { expected_snapshot_id: id, ref, selector, coordinates, doubleClick } = body;
  if (id === undefined) return null;
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    return 'expected_snapshot_id must be the snapshotId returned by a snapshot.';
  }
  if (typeof ref !== 'string' || !/^e[1-9]\d*$/.test(ref) || selector !== undefined || coordinates !== undefined
    || (doubleClick !== undefined && doubleClick !== false)) {
    return 'expected_snapshot_id requires a single click by ref without selector or coordinates.';
  }
  if ((body.expected_role !== undefined && (typeof body.expected_role !== 'string' || !body.expected_role.trim()))
    || (body.expected_accessible_name !== undefined && typeof body.expected_accessible_name !== 'string')) {
    return 'Snapshot preconditions require a valid role and accessible name when supplied.';
  }
  return null;
}

// Resolve the latest view on every check. A different caller can replace it
// while this click waits for the lock, even with an identical role, name and ref.
export function clickSnapshotGuard(snapshotId, tabState, currentTab) {
  if (snapshotId === undefined) return;
  return () => {
    const { page, lastSnapshotView: view } = tabState;
    if (currentTab() !== tabState || page.isClosed()) throw staleSnapshot();
    cachedSnapshotView(view, { snapshotId, legacy: view?.legacy }, {
      page,
      revision: getPageRevision(page),
      url: page.url(),
      refs: tabState.refs,
      hasCurrentSnapshot: typeof tabState.lastSnapshot === 'string' && tabState.lastSnapshot === view?.source,
    });
  };
}
