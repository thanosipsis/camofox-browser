/**
 * Snapshot windowing -- truncate large accessibility snapshots while
 * preserving pagination/navigation links at the tail.
 */

const MAX_SNAPSHOT_CHARS = 80000;  // ~20K tokens
const SNAPSHOT_TAIL_CHARS = 5000;  // keep last ~5K for pagination/nav links

// Offsets are UTF-16 indices. Back up one unit only when the cut splits a pair.
function codePointBoundary(text, index) {
  return index > 0 && text.codePointAt(index - 1) > 0xffff ? index - 1 : index;
}

/**
 * Return a window of the snapshot YAML.
 *  offset=0 (default): head chunk + tail (pagination/nav).
 *  offset=N: chars N..N+budget from the full snapshot.
 *  Default windows keep the navigation tail. Explicit caps return contiguous text.
 */
function windowSnapshot(yaml, offset = 0, maxChars) {
  if (maxChars !== undefined && yaml) {
    const totalChars = yaml.length;
    const start = codePointBoundary(yaml, Math.min(Math.max(0, offset), totalChars));
    let end = codePointBoundary(yaml, Math.min(start + maxChars, totalChars));
    // A cap of one must still deliver a whole supplementary character and advance.
    if (end === start && start < totalChars) end = start + 2;
    const hasMore = end < totalChars;
    return {
      text: yaml.slice(start, end),
      truncated: start > 0 || hasMore,
      totalChars,
      offset: start,
      hasMore,
      nextOffset: hasMore ? end : null,
    };
  }
  if (!yaml) return { text: '', truncated: false, totalChars: 0, offset: 0 };
  const total = yaml.length;
  if (total <= MAX_SNAPSHOT_CHARS) return { text: yaml, truncated: false, totalChars: total, offset: 0 };

  const contentBudget = MAX_SNAPSHOT_CHARS - SNAPSHOT_TAIL_CHARS - 200; // room for marker
  const tailStart = codePointBoundary(yaml, total - SNAPSHOT_TAIL_CHARS);
  const clampedOffset = codePointBoundary(yaml, Math.min(Math.max(0, offset), tailStart));
  const chunkEnd = codePointBoundary(yaml, Math.min(clampedOffset + contentBudget, tailStart));
  const hasMore = chunkEnd < tailStart;

  const marker = hasMore
    ? `\n[... truncated at char ${chunkEnd} of ${total}. Call snapshot with offset=${chunkEnd} to see more. Pagination links below. ...]\n`
    : '';

  return {
    text: yaml.slice(clampedOffset, chunkEnd) + marker + yaml.slice(tailStart),
    truncated: true,
    totalChars: total,
    offset: clampedOffset,
    hasMore,
    nextOffset: hasMore ? chunkEnd : null
  };
}

export { windowSnapshot, MAX_SNAPSHOT_CHARS, SNAPSHOT_TAIL_CHARS };
