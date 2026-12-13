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
