import { isTimeoutError } from './browser-errors.js';
import { withTimeout } from './inflight.js';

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

  acquire() {
    if (this.destroyed) throw new Error('Tab destroyed');
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) this.queue.splice(idx, 1);
        this.onQueueTimeout();
        this.onDepthChange();
        reject(new Error('Tab lock queue timeout'));
      }, this.queueTimeoutMs);
      this.queue.push(entry);
      this.onDepthChange();
      this._tryNext();
    });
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
    clearTimeout(entry.timer);
    this.onDepthChange();
    entry.resolve();
  }

  drain() {
    this.destroyed = true;
    this.active = true;
    for (const entry of this.queue) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Tab destroyed'));
    }
    this.queue = [];
    this.onDepthChange();
  }

  // The operation has its own budget once admitted. A non-destructive timeout
  // keeps the lock until Playwright settles, even after the caller gets an error.
  async run(operation, timeoutMs, destroyOnTimeout) {
    const deadline = performance.now() + this.queueTimeoutMs;
    await this.acquire();
    const task = Promise.resolve().then(() => {
      // Teardown can run between selecting a waiter and its first microtask.
      if (this.destroyed) throw new Error('Tab destroyed');
      // A release microtask can beat a queue timer that is already due.
      if (performance.now() >= deadline) {
        this.onQueueTimeout();
        throw new Error('Tab lock queue timeout');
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
