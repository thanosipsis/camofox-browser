// The outer navigation deadline includes browser setup and the tab queue.
// Neither Promise.race nor an HTTP disconnect cancels those pending promises.
export function createNavigationGuard({ signal, timeoutMs, tabState, currentTab }) {
  const deadline = performance.now() + timeoutMs;
  return () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new Error(`navigate timed out after ${timeoutMs}ms`);
    // Recovery may replace a dead page on a registered tab. Never revive a
    // tab deleted or replaced while waiting for the user slot or tab lock.
    if (currentTab() !== tabState) throw new Error('Tab destroyed');
  };
}
