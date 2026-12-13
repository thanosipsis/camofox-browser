// The outer navigation deadline includes browser setup and the tab queue.
// Neither Promise.race nor an HTTP disconnect cancels those pending promises.
export function createNavigationGuard({ signal, timeoutMs, session, tabState, currentTab }) {
  const deadline = performance.now() + timeoutMs;
  return () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new Error(`navigate timed out after ${timeoutMs}ms`);
    // Teardown drains locks before clearing the session from the registry.
    // A matching tab alone cannot authorize recreating a lock in that gap.
    if (session._closing || currentTab() !== tabState) throw new Error('Tab destroyed');
  };
}
