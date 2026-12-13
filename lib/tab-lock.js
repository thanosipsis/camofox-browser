import { isTimeoutError } from './browser-errors.js';
import { createQueueWaiter, withTimeout } from './inflight.js';

// Each tab serializes Playwright operations until its owner drains the lock.
export class TabLock {
  constructor({ queueTimeoutMs, onQueueTimeout = () => {}, onDepthChange = () => {} }) {
    this.queueTimeoutMs = queueTimeoutMs;
    this.onQueueTimeout = onQueueTimeout;
    this.onDepthChange = onDepthChange;
    this.queue = [];
    this.active = false;
    this.destroyed = false;
  }

  queueTimeout() {
    this.onQueueTimeout();
    return new Error('Tab lock queue timeout');
  }

  acquire(signal) {
    if (this.destroyed) throw new Error('Tab destroyed');
    const entry = createQueueWaiter({
      signal,
      timeoutMs: this.queueTimeoutMs,
      timeoutError: () => this.queueTimeout(),
      remove: waiter => {
        const idx = this.queue.indexOf(waiter);
        if (idx !== -1) this.queue.splice(idx, 1);
        this.onDepthChange();
      },
    });
    this.queue.push(entry);
    this.onDepthChange();
    this._tryNext();
    return entry.promise;
  }

  release() {
    if (this.destroyed) return;
    this.active = false;
    this._tryNext();
    this.onDepthChange();
  }

  _tryNext() {
    if (this.active || this.queue.length === 0) return;
    this.active = true;
    const entry = this.queue.shift();
    this.onDepthChange();
    entry.resolve();
  }

  drain() {
    this.destroyed = true;
    this.active = true;
    for (const entry of this.queue) {
      entry.reject(new Error('Tab destroyed'));
    }
    this.queue = [];
    this.onDepthChange();
  }

  // The operation has its own budget once admitted. A non-destructive timeout
  // keeps the lock until Playwright settles, even after the caller gets an error.
  async run(operation, timeoutMs, destroyOnTimeout, signal) {
    const deadline = performance.now() + this.queueTimeoutMs;
    await this.acquire(signal);
    const task = Promise.resolve().then(() => {
      signal?.throwIfAborted();
      // Teardown can run between selecting a waiter and its first microtask.
      if (this.destroyed) throw new Error('Tab destroyed');
      // The owner already released the tab. Reporting a stuck lock here
      // would tear it down under a younger waiter admitted by finally.
      if (performance.now() >= deadline) {
        this.onQueueTimeout();
        throw Object.assign(new Error('Tab queue deadline expired before dispatch'), {
          statusCode: 503, code: 'concurrency_timeout',
        });
      }
      return operation();
    });
    try {
      return await withTimeout(task, timeoutMs, 'action');
    } catch (err) {
      if (!destroyOnTimeout || !isTimeoutError(err)) throw err;
      // Closing the page is asynchronous. Reject pending and incoming actions
      // before starting cleanup, even if the timed-out operation settles first.
      this.drain();
      await destroyOnTimeout();
      throw Object.assign(err, { code: 'tab_timeout', statusCode: 410 });
    } finally {
      if (!this.destroyed) task.finally(() => this.release()).catch(() => {});
    }
  }
}
