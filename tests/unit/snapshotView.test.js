import { describe, expect, test } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { getPageRevision } from '../../lib/ref-locator.js';
import { cachedSnapshotView, createSnapshotView, snapshotOptions, snapshotViewResponse } from '../../lib/snapshot-view.js';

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
