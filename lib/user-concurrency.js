import { createQueueWaiter } from './inflight.js';

export function createUserConcurrency({ limit, maxQueued = 32, timeoutMs = 30_000 }) {
  const users = new Map();
  const saturated = () => new Error('User concurrency limit reached, try again');

  return async function withUserConcurrency(key, operation, signal) {
    signal?.throwIfAborted();
    let state = users.get(key);
    if (!state) {
      state = { active: 0, queue: new Set() };
      users.set(key, state);
    }

    let deadline = Infinity;
    if (state.active < limit) {
      state.active++;
    } else {
      if (state.queue.size >= maxQueued) throw saturated();
      deadline = performance.now() + timeoutMs;
      const waiter = createQueueWaiter({
        signal, timeoutMs, timeoutError: saturated,
        remove: entry => state.queue.delete(entry),
      });
      state.queue.add(waiter);
      await waiter.promise;
    }

    try {
      signal?.throwIfAborted();
      // Slot handoff can run before an equally due or overdue queue timer.
      if (performance.now() >= deadline) throw saturated();
      return await operation();
    } finally {
      const next = state.queue.values().next().value;
      if (next) {
        state.queue.delete(next);
        // Hand the occupied slot directly to the oldest live waiter.
        next.resolve();
      } else if (--state.active === 0) {
        users.delete(key);
      }
    }
  };
}
