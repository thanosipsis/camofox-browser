import { getPageRevision, refLocator } from './ref-locator.js';

const MAX_CONCURRENT_LOOKUPS = 4;

// Playwright reports boxes in main-viewport CSS pixels, including child frames.
// Keep all started calls under the tab lock and let a free worker take the next
// ref without waiting for a missing sibling to time out.
export async function getRefAnnotations(page, refs, { revision, deadline, signal }) {
  if (!page || !refs?.size) return [];

  const pending = refs.entries();
  const annotations = [];
  let nextIndex = 0;
  async function worker() {
    for (const [refId, info] of pending) {
      if (signal?.aborted || page.isClosed() || getPageRevision(page) !== revision) return;
      const timeout = Math.min(1000, Math.floor(deadline - performance.now()));
      if (timeout <= 0) return; // Playwright treats zero as unlimited.
      const index = nextIndex++;
      try {
        const locator = refLocator(page, info);
        if (!locator) continue;
        const box = await locator.boundingBox({ timeout });
        if (box && box.width > 0 && box.height > 0) {
          annotations[index] = {
            refId,
            role: info.role,
            name: info.name,
            x: Math.round(box.x),
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          };
        }
      } catch {
        // A disappeared element should not hide other refs.
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_LOOKUPS, refs.size) }, worker));
  return annotations.filter(Boolean);
}
