async function coalesceInflight(map, key, factory) {
  const existing = map.get(key);
  if (existing) {
    existing.controller.signal.throwIfAborted();
    return existing.promise;
  }

  const controller = new AbortController();
  const promise = Promise.resolve().then(() => {
    controller.signal.throwIfAborted();
    return factory(controller.signal);
  }).finally(() => map.delete(key));
  map.set(key, { controller, promise });
  return promise;
}

function cancelInflight(map, key, reason) {
  map.get(key)?.controller.abort(reason);
}

// The creation that discovered a disconnect is still waiting for a fresh
// browser. Builders already bound to the old instance check its identity
// and connection again after each await before publishing a context.
export function cancelSessionCreations(creations, reason, error) {
  if (reason === 'browser_disconnected') return;
  for (const key of creations.keys()) cancelInflight(creations, key, error());
}

function withTimeout(promise, ms, label, onTimeout) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onTimeout?.() ?? new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export { cancelInflight, coalesceInflight, withTimeout };

// Only queued work is cancellable. Detach on every exit, including handoff,
// so a disconnected caller never releases a slot while Playwright is running.
export function createQueueWaiter({ signal, timeoutMs, timeoutError, remove }) {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers();
  const waiter = {
    promise,
    resolve() { dispose(); resolve(); },
    reject(error) { dispose(); reject(error); },
  };
  function cancel(error) {
    remove(waiter);
    waiter.reject(error);
  }
  const abort = () => cancel(signal.reason);
  const timer = setTimeout(() => cancel(timeoutError()), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  function dispose() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  return waiter;
}
