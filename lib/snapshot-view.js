import { randomUUID } from 'node:crypto';
import { snapshotRef } from './aria-annotate.js';
import { isSameUniqueRef } from './ref-locator.js';
import { MAX_SNAPSHOT_CHARS, windowSnapshot } from './snapshot.js';

const MODES = ['full', 'compact', 'changed'];
const IMPORTANT_ROW = /^\s*-\s+'?(?:heading|status|alert|alertdialog|dialog)\b/;
const ANNOUNCEMENT = /^\s*-\s+'?(?:status|alert)\b/;

function invalidOptions(error) {
  throw Object.assign(new Error(error), { statusCode: 400, code: 'invalid_snapshot_options' });
}

// The same events that advance getPageRevision make a saved view unusable,
// even if the URL stays the same. Keep action refs for their own frame checks.
export function trackSnapshotNavigation(tabState) {
  const invalidate = () => {
    tabState.lastSnapshot = null;
    tabState.lastSnapshotView = null;
    tabState.lastStructure = null;
  };
  tabState.page.on('framenavigated', invalidate);
  tabState.page.on('frameattached', invalidate);
  tabState.page.on('framedetached', invalidate);
}

export function staleSnapshot() {
  return Object.assign(new Error('Snapshot is stale. Request a fresh snapshot and use its refs and snapshotId.'), {
    statusCode: 409,
    code: 'stale_snapshot',
  });
}

export function snapshotOptions(query) {
  const { mode, scopeRef, maxChars, snapshotId } = query;
  if (mode !== undefined && !MODES.includes(mode)) invalidOptions('mode must be full, compact, or changed');
  if (scopeRef !== undefined && (typeof scopeRef !== 'string' || !/^e[1-9]\d*$/.test(scopeRef))) {
    invalidOptions('scopeRef must be an element ref such as e1');
  }
  if (maxChars !== undefined && (
    typeof maxChars !== 'string' || !/^\d+$/.test(maxChars) ||
    Number(maxChars) < 1 || Number(maxChars) > MAX_SNAPSHOT_CHARS
  )) {
    invalidOptions(`maxChars must be an integer from 1 to ${MAX_SNAPSHOT_CHARS}`);
  }
  if (snapshotId !== undefined && (typeof snapshotId !== 'string' || !/^[a-f0-9-]{36}$/.test(snapshotId))) {
    invalidOptions('snapshotId must be the identifier returned by a snapshot');
  }
  if ([mode, scopeRef, maxChars, snapshotId].some((value) => value !== undefined) && query.offset !== undefined &&
    (typeof query.offset !== 'string' || !/^\d+$/.test(query.offset) || !Number.isSafeInteger(Number(query.offset)))) {
    invalidOptions('offset must be a nonnegative integer');
  }
  const offset = Math.max(0, parseInt(query.offset, 10) || 0);
  return { mode, scopeRef, maxChars: maxChars === undefined ? undefined : Number(maxChars), snapshotId, offset };
}

function sameScopeRef(ref, baseline, capture) {
  const previous = baseline.refs.get(ref);
  const current = capture.refs.get(ref);
  if (!previous || !current || previous.frameName !== current.frameName) return false;
  if (isSameUniqueRef(ref, baseline.refs, capture.refs)) return true;

  // Equal ordinals can point to different duplicate controls after a reorder.
  // Check the original subtree, including details omitted by compact mode.
  return previous.role === current.role && previous.name === current.name && previous.nth === current.nth &&
    previous.frame === current.frame && previous.frameRevision === current.frameRevision &&
    previous.frameUrl === current.frameUrl &&
    projectSnapshot(baseline.source, 'full', ref) === projectSnapshot(capture.snapshot, 'full', ref);
}

function indentation(line) {
  return line.length - line.trimStart().length;
}

function scopedLines(lines, scopeRef) {
  if (!scopeRef) return lines;
  const start = lines.findIndex((line) => snapshotRef(line)?.[2] === scopeRef);
  if (start < 0) throw staleSnapshot();
  const depth = indentation(lines[start]);
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || indentation(lines[end]) > depth)) end++;
  return lines.slice(start, end);
}

const MAX_CONTEXT_LINE_CHARS = 80;
const MAX_ALERT_DIALOG_CHARS = 1024;
const ALERT_DIALOG = /^\s*-\s+'?alertdialog(?=[\s':]|$)/;

function siblingContext(lines, sibling, depth, ancestors, control) {
  if (!control?.name || sibling?.depth !== depth || (control.role !== 'button' && control.role !== 'link')) return;
  const parent = ancestors.at(-1);
  const item = parent && lines[parent.index].trimStart().match(/^- (article|listitem|group)(?: \[e\d+\])?:$/)?.[1];
  // Only within an item can a status or alert separate the short label from the control.
  const index = item && sibling.announcement ? sibling.index - 1 : sibling.index;
  const previous = lines[index];
  if (!previous || previous.length > MAX_CONTEXT_LINE_CHARS || indentation(previous) !== depth) return;
  const kind = previous.trimStart().match(/^- (text|paragraph): \S/)?.[1];
  if (!kind) return;

  const scope = item ? ancestors.at(-2) : parent;
  const key = `${scope?.index ?? 'root'}:${item ?? ''}:${kind}:${control.role}:${control.name}`;
  return { key, index };
}

function compactLines(lines, refs) {
  const keep = new Set();
  const ancestors = [];
  const contexts = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const depth = indentation(line);
    let sibling;
    while (ancestors.length && ancestors.at(-1).depth >= depth) sibling = ancestors.pop();
    const ref = snapshotRef(line)?.[2];
    const context = ref && siblingContext(lines, sibling, depth, ancestors, refs.get(ref));
    if (context) {
      const { key, index } = context;
      if (!contexts.has(key)) contexts.set(key, []);
      contexts.get(key).push(index);
    }
    const dialog = ancestors.at(-1)?.dialog;
    const content = dialog && !line.trimStart().startsWith('- /');
    if (content) dialog.remaining -= line.length + 1;
    const message = content && dialog.remaining >= 0 && !line.endsWith(':');
    if (ref || IMPORTANT_ROW.test(line) || message || ancestors.some((entry) => entry.announcement)) {
      for (const ancestor of ancestors) keep.add(ancestor.index);
      keep.add(i);
    }
    ancestors.push({
      depth, index: i, announcement: ANNOUNCEMENT.test(line),
      dialog: dialog ?? (ALERT_DIALOG.test(line) ? { remaining: MAX_ALERT_DIALOG_CHARS } : undefined),
    });
  }
  for (const indices of contexts.values()) {
    if (indices.every((index) => lines[index] === lines[indices[0]])) continue;
    for (const index of indices) keep.add(index);
  }
  return lines.filter((_, index) => keep.has(index));
}

function projectSnapshot(snapshot, mode, scopeRef, refs) {
  if (mode === 'full' && !scopeRef) return snapshot;
  const lines = scopedLines(snapshot.split('\n'), scopeRef);
  return (mode === 'compact' ? compactLines(lines, refs) : lines).join('\n');
}

function changedLines(previous, current) {
  if (previous === current) return { text: '', snapshotKind: 'unchanged' };
  const before = previous ? previous.split('\n') : [];
  const after = current ? current.split('\n') : [];
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  const removed = before.slice(start, beforeEnd).map((line) => {
    const match = snapshotRef(line);
    return `- ${match ? match[1] + line.slice(match[0].length) : line}`;
  });
  const added = after.slice(start, afterEnd).map((line) => `+ ${line}`);
  const delta = [...removed, ...added].join('\n');
  return delta.length < current.length
    ? { text: delta, snapshotKind: 'delta' }
    : { text: current, snapshotKind: 'full' };
}

export function createSnapshotView(capture, options, baseline) {
  const { url, snapshot, refs, structure, page, revision } = capture;
  const mode = options.mode || 'full';
  const matchingBase = Boolean(baseline && baseline.page === page && baseline.revision === revision &&
    baseline.url === url && baseline.legacy === Boolean(options.legacy));
  if (options.snapshotId && (mode !== 'changed' || !matchingBase || baseline.id !== options.snapshotId)) {
    throw staleSnapshot();
  }
  const scopedBase = mode === 'changed' && options.snapshotId ? baseline : null;
  const scopeRef = options.scopeRef ?? scopedBase?.scopeRef;
  const projectionMode = mode === 'changed' ? scopedBase?.projectionMode ?? 'full' : mode;
  if (scopedBase && scopeRef !== scopedBase.scopeRef) throw staleSnapshot();
  if (snapshot === null) {
    return { id: null, url, text: '', snapshotKind: 'full', refs, captureStatus: 'unavailable' };
  }
  if (scopeRef && (!matchingBase || !sameScopeRef(scopeRef, baseline, capture))) {
    throw staleSnapshot();
  }

  const projection = projectSnapshot(snapshot, projectionMode, scopeRef, refs);
  const view = scopedBase ? changedLines(scopedBase.projection, projection) : { text: projection, snapshotKind: 'full' };
  return {
    ...view,
    id: randomUUID(),
    captureStatus: 'available',
    source: snapshot,
    projection,
    projectionMode,
    mode,
    scopeRef,
    maxChars: options.maxChars ?? scopedBase?.maxChars,
    structure: !scopeRef && projectionMode === 'full' && mode !== 'changed' ? structure : undefined,
    refs,
    url,
    page,
    revision,
    legacy: Boolean(options.legacy),
  };
}

export function cachedSnapshotView(view, options, current) {
  const versioned = options.snapshotId !== undefined;
  const samePage = view?.id && view.page === current.page && view.revision === current.revision &&
    view.url === current.url;
  const matchesView = samePage && view.refs === current.refs && current.hasCurrentSnapshot &&
    view.legacy === Boolean(options.legacy);
  if (versioned && matchesView && options.snapshotId === view.id &&
    (options.mode === undefined || options.mode === view.mode) &&
    (options.scopeRef === undefined || options.scopeRef === view.scopeRef) &&
    (options.maxChars === undefined || options.maxChars === view.maxChars)) return view;
  if (versioned || options.mode !== undefined || options.scopeRef || options.maxChars !== undefined) throw staleSnapshot();
  // After navigation an offset-only legacy read starts again on the current page.
  if (!current.hasCurrentSnapshot || !samePage) return null;
  if (!matchesView || view.mode !== 'full' || view.scopeRef || view.maxChars !== undefined) throw staleSnapshot();
  return view;
}

export function snapshotViewResponse(view, offset, requestSnapshotId) {
  const window = windowSnapshot(view.text, offset, view.maxChars);
  return {
    url: view.url,
    snapshot: window.text,
    // Versioned readers have the original summary. Keep it for offset-only clients.
    structure: offset > 0 && requestSnapshotId ? undefined : view.structure,
    refsCount: view.refs.size,
    snapshotId: view.id,
    snapshotKind: view.snapshotKind,
    captureStatus: view.captureStatus,
    truncated: window.truncated,
    totalChars: window.totalChars,
    hasMore: window.hasMore ?? false,
    nextOffset: window.nextOffset ?? null,
  };
}
