import { createQueueWaiter } from './inflight.js';

export function createUserConcurrency({ limit, maxQueued = 32, timeoutMs = 30_000 }) {
  const users = new Map();
  const saturated = () => new Error('User concurrency limit reached, try again');

  // Keep the first N callers in arrival order, including those already
  // waiting in a tab's FIFO. A distinct read can use otherwise idle capacity
  // only when every earlier request runs entirely under a known lock.
  function admit(requests) {
    const occupied = new Set();
    for (const entry of requests) {
      if (entry.admitted) occupied.add(entry.lock ?? entry);
    }
    let index = 0;
    let immediate = true;
    for (const entry of requests) {
      const primary = index++ < limit;
      if (!entry.lock || (entry.admitted && !entry.started)) immediate = false;
      if (entry.admitted) continue;
      const slot = entry.lock ?? entry;
      if (!primary) {
        if (!immediate) break;
        if (occupied.has(slot)) continue;
        // Only a new arrival can acquire an idle lock synchronously. A
        // handoff can encounter a newly busy tab and start its destructive
        // lock deadline early. Never bypass a distinct waiting tab either.
        if (entry.waiter || slot.active || slot.queue.length) break;
      }
      if (!occupied.has(slot) && occupied.size >= limit) break;
      occupied.add(slot);
      entry.admitted = true;
      immediate = false;
      entry.waiter?.resolve();
    }
  }

  // lock is optional and only valid when operation synchronously enqueues
  // all its work on that exact lock. Unkeyed operations remain independent.
  return async function withUserConcurrency(key, operation, signal, lock) {
    signal?.throwIfAborted();
    let requests = users.get(key);
    if (!requests) {
      requests = new Set();
      users.set(key, requests);
    }
    if (requests.size >= limit + maxQueued) throw saturated();
    const entry = { lock, admitted: false, started: false };
    const remove = () => {
      requests.delete(entry);
      if (requests.size === 0) users.delete(key);
      else admit(requests);
    };
    requests.add(entry);
    admit(requests);

    let deadline = Infinity;
    if (!entry.admitted) {
      deadline = performance.now() + timeoutMs;
      entry.waiter = createQueueWaiter({ signal, timeoutMs, timeoutError: saturated, remove });
      await entry.waiter.promise;
      entry.waiter = null;
    } else if (Array.from(requests).some(other => other !== entry && other.admitted && !other.started)) {
      // An older handoff already owns the next microtask. Even an unkeyed
      // operation can request the same tab lock when it starts.
      await Promise.resolve();
    }

    try {
      entry.started = true;
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw saturated();
      return await operation();
    } finally {
      remove();
    }
  };
}
