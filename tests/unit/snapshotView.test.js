import { describe, expect, test } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { getPageRevision } from '../../lib/ref-locator.js';
import { cachedSnapshotView, createSnapshotView, snapshotOptions, snapshotViewResponse, trackSnapshotNavigation } from '../../lib/snapshot-view.js';

const snapshot = [
  '- main:',
  '  - paragraph: Introductory text',
  '  - heading "Travel"',
  '  - link "Itinerary" [e1]:',
  '    - /url: /itinerary',
  '    - text: Route summary',
  '  - button "Download" [e2]',
  '  - status:',
  '    - text: Ready',
  '- footer: Page footer',
].join('\n');

function makeCapture(overrides = {}) {
  const page = overrides.page || new EventEmitter();
  return {
    page,
    revision: getPageRevision(page),
    url: 'https://example.test',
    snapshot,
    refs: new Map([
      ['e1', { role: 'link', name: 'Itinerary', nth: 0 }],
      ['e2', { role: 'button', name: 'Download', nth: 0 }],
    ]),
    structure: { tables: [] },
    ...overrides,
  };
}

function current(capture) {
  return { ...capture, hasCurrentSnapshot: capture.snapshot !== null };
}

describe('snapshot views', () => {
  test('full is the default, and compact removes unrelated text without altering refs', () => {
    const capture = makeCapture();
    const full = createSnapshotView(capture, {});
    expect(snapshotViewResponse(full, 0)).toMatchObject({
      snapshot, structure: capture.structure, captureStatus: 'available', snapshotKind: 'full', refsCount: 2,
    });

    const compact = createSnapshotView(capture, { mode: 'compact' });
    expect(compact.text).toBe([
      '- main:',
      '  - heading "Travel"',
      '  - link "Itinerary" [e1]:',
      '  - button "Download" [e2]',
      '  - status:',
      '    - text: Ready',
    ].join('\n'));
    expect(compact.refs).toBe(capture.refs);
    expect(compact.structure).toBeUndefined();
  });

  test('scope selects one subtree and does not change the full ref table', () => {
    const capture = makeCapture();
    const full = createSnapshotView(capture, {});
    const scoped = createSnapshotView(capture, { scopeRef: 'e1' }, full);
    expect(scoped.text).toBe('  - link "Itinerary" [e1]:\n    - /url: /itinerary\n    - text: Route summary');
    expect(scoped.refs).toBe(capture.refs);
    expect(scoped.structure).toBeUndefined();

    const changedRefs = new Map(capture.refs);
    changedRefs.set('e1', { role: 'link', name: 'Other', nth: 0 });
    expect(() => createSnapshotView({ ...capture, refs: changedRefs }, { scopeRef: 'e1' }, full))
      .toThrow(expect.objectContaining({ code: 'stale_snapshot', statusCode: 409 }));
  });

  test('small pages concatenate exactly, and a cursor is bound to the view and page', () => {
    const capture = makeCapture();
    const view = createSnapshotView(capture, { mode: 'compact', maxChars: 64 });
    const first = snapshotViewResponse(view, 0);
    expect(first.snapshot).toHaveLength(64);
    expect(first.nextOffset).toBe(64);

    const cursor = { snapshotId: first.snapshotId, offset: first.nextOffset };
    const second = snapshotViewResponse(cachedSnapshotView(view, cursor, current(capture)), cursor.offset);
    expect(second.hasMore).toBe(false);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(first.snapshot + second.snapshot).toBe(view.text);
    expect(() => cachedSnapshotView(view, { ...cursor, maxChars: 256 }, current(capture)))
      .toThrow(expect.objectContaining({ code: 'stale_snapshot' }));
    expect(() => cachedSnapshotView(view, { offset: first.nextOffset }, current(capture)))
      .toThrow(expect.objectContaining({ code: 'stale_snapshot' }));
    expect(() => cachedSnapshotView(view, cursor, current({ ...capture, refs: new Map(capture.refs) })))
      .toThrow(expect.objectContaining({ code: 'stale_snapshot' }));

    capture.page.emit('framenavigated', {});
    expect(() => cachedSnapshotView(view, cursor, current({ ...capture, revision: getPageRevision(capture.page) })))
      .toThrow(expect.objectContaining({ code: 'stale_snapshot' }));
  });

  test('changed view compares with the given projection and advances the baseline', () => {
    const capture = makeCapture();
    const full = createSnapshotView(capture, { mode: 'compact' });
    const updated = { ...capture, snapshot: snapshot.replace('Ready', 'Sent') };
    const changed = createSnapshotView(updated, { mode: 'changed', snapshotId: full.id }, full);
    expect(snapshotViewResponse(changed, 0)).toMatchObject({
      snapshot: '-     - text: Ready\n+     - text: Sent',
      snapshotKind: 'delta',
    });
    const unchanged = createSnapshotView(updated, { mode: 'changed', snapshotId: changed.id }, changed);
    expect(unchanged.snapshotKind).toBe('unchanged');
    expect(unchanged.text).toBe('');
    expect(() => createSnapshotView(updated, { mode: 'changed', snapshotId: full.id }, changed))
      .toThrow(expect.objectContaining({ code: 'stale_snapshot' }));
  });

  test('successful blank captures have a version, and unavailable captures do not', () => {
    const blank = createSnapshotView(makeCapture({ snapshot: '', refs: new Map() }), {});
    const failed = createSnapshotView(makeCapture({ snapshot: null, refs: new Map() }), {});
    expect(snapshotViewResponse(blank, 0)).toMatchObject({
      snapshot: '', snapshotId: expect.any(String), captureStatus: 'available', refsCount: 0,
    });
    expect(snapshotViewResponse(failed, 0)).toMatchObject({
      snapshot: '', snapshotId: null, captureStatus: 'unavailable', refsCount: 0,
    });
  });

  test('default pagination still accepts a legacy offset without an ID', () => {
    const capture = makeCapture({ snapshot: 'X'.repeat(85000) });
    const view = createSnapshotView(capture, {});
    const first = snapshotViewResponse(view, 0);
    expect(first.snapshot).toContain(`offset=${first.nextOffset}`);
    expect(cachedSnapshotView(view, { offset: first.nextOffset }, current(capture))).toBe(view);
    const refreshed = { ...current(capture), revision: capture.revision + 1, refs: new Map() };
    expect(cachedSnapshotView(view, { offset: first.nextOffset }, refreshed)).toBeNull();
    expect(() => cachedSnapshotView(view, { offset: first.nextOffset, snapshotId: view.id }, refreshed))
      .toThrow(/stale/);
    const invalidated = { ...current(capture), hasCurrentSnapshot: false };
    expect(cachedSnapshotView(view, { offset: first.nextOffset }, invalidated)).toBeNull();
    expect(() => cachedSnapshotView(view, { offset: first.nextOffset, snapshotId: view.id }, invalidated))
      .toThrow(/stale/);
  });

  test('new query options validate the cap and reject ambiguous repeated parameters', () => {
    expect(snapshotOptions({ maxChars: '28000', mode: 'compact' })).toMatchObject({ maxChars: 28000, mode: 'compact' });
    expect(() => snapshotOptions({ maxChars: '80001' })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => snapshotOptions({ mode: ['full', 'compact'] })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => snapshotOptions({ maxChars: '128', offset: '10str' })).toThrow(expect.objectContaining({ statusCode: 400 }));
  });
});

describe('snapshot identity across views', () => {
  test.each(['framenavigated', 'frameattached', 'framedetached'])('%s releases obsolete evidence without remapping action refs', (event) => {
    const capture = makeCapture({ snapshot: 'X'.repeat(85000) });
    const view = createSnapshotView(capture, {});
    const tab = {
      page: capture.page, refs: capture.refs, lastSnapshotView: view,
      lastSnapshot: capture.snapshot, lastStructure: capture.structure,
    };
    trackSnapshotNavigation(tab);
    const { nextOffset: offset, snapshotId } = snapshotViewResponse(view, 0);
    const frame = {};
    capture.page.emit(event, frame);
    expect(tab).toMatchObject({ lastSnapshotView: null, lastSnapshot: null, lastStructure: null });
    expect(tab.refs).toBe(capture.refs);
    // The original URL can return on a later history traversal.
    capture.page.emit('framenavigated', frame);
    const now = { ...current(capture), revision: getPageRevision(tab.page), hasCurrentSnapshot: false };
    expect(cachedSnapshotView(tab.lastSnapshotView, { offset }, now)).toBeNull();
    expect(() => cachedSnapshotView(tab.lastSnapshotView, { offset, snapshotId }, now))
      .toThrow(expect.objectContaining({ statusCode: 409, code: 'stale_snapshot' }));
  });

  test.each(['full', 'compact'])('duplicate scopes in %s retain their original subtree or expire', (mode) => {
    const link = { role: 'link', name: 'Open', nth: 0 };
    const capture = makeCapture({
      snapshot: '- link "Open" [e1]:\n  - /url: /a\n- link "Open" [e2]:\n  - /url: /b',
      refs: new Map([['e1', link], ['e2', { ...link, nth: 1 }]]),
    });
    const view = createSnapshotView(capture, { mode });
    const untouched = { ...capture, snapshot: capture.snapshot + '\n- status: Updated' };
    const scoped = createSnapshotView(untouched, { scopeRef: 'e2' }, view);
    expect(scoped.text).toBe('- link "Open" [e2]:\n  - /url: /b');

    const swapped = { ...capture, snapshot: '- link "Open" [e1]:\n  - /url: /b\n- link "Open" [e2]:\n  - /url: /a' };
    expect(() => createSnapshotView(swapped, { scopeRef: 'e1' }, view))
      .toThrow(expect.objectContaining({ statusCode: 409, code: 'stale_snapshot' }));
    expect(() => createSnapshotView(swapped, { mode: 'changed', snapshotId: scoped.id }, scoped))
      .toThrow(expect.objectContaining({ statusCode: 409, code: 'stale_snapshot' }));
  });

  test('a unique scoped update keeps the projection and cap across changed pages', () => {
    const capture = makeCapture();
    const scoped = createSnapshotView(capture, { scopeRef: 'e1', maxChars: 7 }, createSnapshotView(capture, {}));
    const update = { ...capture, snapshot: snapshot.replace('Route summary', 'Route details') };
    const delta = createSnapshotView(update, { mode: 'changed', snapshotId: scoped.id }, scoped);
    expect(delta.snapshotKind).toBe('delta');
    expect(delta.text).toBe('-     - text: Route summary\n+     - text: Route details');
    let text = '';
    let result = snapshotViewResponse(delta, 0);
    while (result.hasMore) {
      expect(result.snapshot.length).toBe(7);
      text += result.snapshot;
      expect(result.nextOffset).toBe(text.length);
      const cursor = { snapshotId: result.snapshotId, offset: result.nextOffset };
      result = snapshotViewResponse(cachedSnapshotView(delta, cursor, current(update)), cursor.offset);
    }
    expect(text + result.snapshot).toBe(delta.text);
    const next = { ...update, snapshot: update.snapshot.replace('Page footer', 'Other') };
    expect(createSnapshotView(next, { mode: 'changed', snapshotId: delta.id }, delta))
      .toMatchObject({ snapshotKind: 'unchanged', text: '', scopeRef: 'e1' });
  });

  test('changing ref placement expires the cursor and prevents a cross-format comparison', () => {
    const capture = makeCapture();
    const view = createSnapshotView(capture, {});
    const legacy = { legacy: true, snapshotId: view.id };
    expect(() => cachedSnapshotView(view, { ...legacy, offset: 1 }, current(capture))).toThrow(/stale/);
    expect(() => createSnapshotView(capture, { ...legacy, mode: 'changed' }, view)).toThrow(/stale/);
  });
});

describe('pagination metadata', () => {
  test.each([false, true])('send structure once on a versioned walk (legacy=%s)', (legacy) => {
    const capture = makeCapture({ snapshot: '🦊東京 Zürich 🍋'.repeat(3200) });
    const view = createSnapshotView(capture, { legacy, maxChars: 80 });
    const first = snapshotViewResponse(view, 0);
    expect(first.structure).toBe(capture.structure);
    let text = first.snapshot;
    let offset = first.nextOffset;
    let pages = 1;
    while (offset !== null) {
      const cursor = { offset, snapshotId: first.snapshotId, legacy };
      const cached = cachedSnapshotView(view, cursor, current(capture));
      const next = snapshotViewResponse(cached, offset, cursor.snapshotId);
      expect(next.structure).toBeUndefined();
      expect(next.snapshotId).toBe(first.snapshotId);
      expect(next.totalChars).toBe(capture.snapshot.length);
      expect(next.refsCount).toBe(capture.refs.size);
      expect(next.snapshot.isWellFormed()).toBe(true);
      expect(next.snapshot.length).toBeGreaterThan(0);
      text += next.snapshot;
      expect(next.nextOffset).toBe(text.length < capture.snapshot.length ? text.length : null);
      offset = next.nextOffset;
      pages++;
    }
    expect(text).toBe(capture.snapshot);
    expect(pages).toBeGreaterThan(500);
    expect(view.structure).toBe(capture.structure);
  });

  test('switching to offset-only continuation still returns the original structure', () => {
    const capture = makeCapture({ snapshot: 'X'.repeat(95000) });
    const view = createSnapshotView(capture, {});
    const { nextOffset: offset, snapshotId } = snapshotViewResponse(view, 0);
    const versioned = cachedSnapshotView(view, { offset, snapshotId }, current(capture));
    const page = snapshotViewResponse(versioned, offset, snapshotId);
    expect(page.structure).toBeUndefined();
    const plain = cachedSnapshotView(view, { offset }, current(capture));
    expect(snapshotViewResponse(plain, offset)).toEqual({ ...page, structure: capture.structure });
  });
});
