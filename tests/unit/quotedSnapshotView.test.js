import { expect, test } from '@jest/globals';
import { addSnapshotRefs } from '../../lib/aria-annotate.js';
import { createSnapshotView } from '../../lib/snapshot-view.js';

test.each([false, true])('quoted controls survive compaction, scoping and changes (legacy=%s)', (legacy) => {
  const refs = new Map();
  const snapshot = addSnapshotRefs([
    '- main:',
    `  - 'heading "Step: 1" [level=2]'`,
    `  - text: 'button "Fake: Quote" [e2]'`,
    `  - 'button "Writer''s [e2] #2"'`,
    `  - 'link "Open: Draft"':`,
    '    - /url: /draft',
    `  - 'status "Status: loading"':`,
    '    - text: Ready',
    `  - button /Help/`,
  ].join('\n'), refs, 500, { annotate: true, legacy });
  const capture = { snapshot, refs };
  const compact = createSnapshotView(capture, { mode: 'compact', legacy });
  expect(compact.text).toBe(snapshot.split('\n').filter(line => !/Fake|\/url/.test(line)).join('\n'));
  const scoped = createSnapshotView(capture, { scopeRef: 'e2', legacy }, compact);
  expect(scoped.text).toBe(snapshot.split('\n').slice(4, 6).join('\n'));

  const updated = { ...capture, snapshot: snapshot.replace('Open: Draft', 'View: Draft') };
  const changed = createSnapshotView(updated, { mode: 'changed', snapshotId: compact.id, legacy }, compact);
  expect(changed.text).toBe(`-   - 'link "Open: Draft"':\n+ ${updated.snapshot.split('\n')[4]}`);
});

test.each([false, true])('literal paths keep real refs separate from labels and values (legacy=%s)', (legacy) => {
  const refs = new Map();
  const yaml = [
    '- link /:',
    '  - /url: /',
    '- link /docs/api/ [disabled]',
    '- button /open/ [e4] /again/: /value/ [e5]',
    `- 'link /Kim''s: /docs/ [e1] /': /other/ [e6]`,
    '- button "Open: /docs/"',
  ].join('\n');
  const snapshot = addSnapshotRefs(yaml, refs, 500, { annotate: true, legacy });
  expect([...refs.values()].map(row => row.name)).toEqual([
    '/', '/docs/api/', '/open/ [e4] /again/', "/Kim's: /docs/ [e1] /", 'Open: /docs/',
  ]);
  const capture = { snapshot, refs };
  const compact = createSnapshotView(capture, { mode: 'compact', legacy });
  expect(compact.text).toBe(snapshot.replace('  - /url: /\n', ''));
  for (const [index, ref] of [...refs.keys()].entries()) {
    const scoped = createSnapshotView(capture, { scopeRef: ref, legacy }, compact);
    expect(scoped.text.split('\n')[0]).toBe(compact.text.split('\n')[index]);
  }
  const updated = { ...capture, snapshot: snapshot.replace('/again/', '/now/') };
  const changed = createSnapshotView(updated, { mode: 'changed', snapshotId: compact.id, legacy }, compact);
  expect(changed.text.split('\n')[0]).toBe('- - button /open/ [e4] /again/: /value/ [e5]');
});

test('a path label outside the ref budget cannot manufacture a ref', () => {
  const refs = new Map();
  const snapshot = addSnapshotRefs('- link /docs/ [e1] /next/', refs, 0, { annotate: true });
  expect(createSnapshotView({ snapshot, refs }, { mode: 'compact' }).text).toBe('');
});
