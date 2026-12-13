import { describe, expect, test } from '@jest/globals';
import { addSnapshotRefs } from '../../lib/aria-annotate.js';
import { createSnapshotView } from '../../lib/snapshot-view.js';

function capture(lines, legacy = false) {
  const refs = new Map();
  const snapshot = addSnapshotRefs(lines.join('\n'), refs, 500, { annotate: true, legacy });
  return { snapshot, refs };
}

function compact(lines, legacy = false) {
  return createSnapshotView(capture(lines, legacy), { mode: 'compact', legacy }).text;
}

describe('compact context for repeated controls', () => {
  test.each([
    ['list', (name) => ['    - listitem:', '      - text: ' + name, '      - button "Choose"']],
    ['article', (name) => ['  - article:', '    - paragraph: ' + name, '    - button "Choose"']],
    ['flat', (name) => ['  - paragraph: ' + name, '  - button "Choose"']],
  ])('keeps distinguishing %s rows in place and preserves refs', (layout, row) => {
    const page = capture([
      '- main:',
      '  - paragraph: Introduction',
      ...(layout === 'list' ? ['  - list:'] : []),
      ...Array.from({ length: 24 }, (_, i) => row('District ' + i)).flat(),
      '  - status: Refreshed',
    ]);
    const view = createSnapshotView(page, { mode: 'compact' });
    expect(view.text).toBe(page.snapshot.replace('  - paragraph: Introduction\n', ''));
    expect(view.refs).toBe(page.refs);
  });

  test.each([false, true])('matches link names in either ref format (legacy=%s)', (legacy) => {
    const text = compact([
      '- text: Intro',
      '- link "Help"',
      '- text: Montréal',
      '- link "Read more":',
      '  - /url: /a',
      '- text: 東京',
      '- link "Read more":',
      '  - /url: /b',
    ], legacy);
    expect(text.match(/- text: .+/g)).toEqual(['- text: Montréal', '- text: 東京']);
    expect(text).not.toContain('/url');
  });

  test('skips different roles, unnamed controls, and repeated boilerplate', () => {
    expect(compact([
      '- text: North', '- link "Go"',
      '- text: South', '- button "Go"',
      '- text: East', '- button',
      '- text: West', '- button',
      '- text: Available', '- button "Add"',
      '- text: Available', '- button "Add"',
    ])).not.toContain('text:');
  });

  test('keeps at most one short preceding sibling per control', () => {
    const boundary = '- text: '.padEnd(80, 'x');
    const text = compact([
      '- paragraph: Filler', '- text: Alpha', '- button "Buy"',
      boundary, '- button "Buy"',
      boundary + 'x', '- button "Buy"',
      '- text: Gamma', '- separator', '- button "Buy"',
      '- link "Help":', '  - text: Child', '- button "Buy"',
      '- text: Footer',
    ]);
    expect(text.match(/- (?:text|paragraph): .+/g)).toEqual(['- text: Alpha', boundary]);
    expect(text.match(/- button "Buy"/g)).toHaveLength(5);
  });

  test('does not infer a repeated pattern across separate sections or frames', () => {
    expect(compact([
      '- main:', '  - article:', '    - text: North', '    - button "Go"',
      '- navigation:', '  - article:', '    - text: South', '    - button "Go"',
      '- iframe "first":', '  - text: East', '  - button "Go"',
      '- iframe "second":', '  - text: West', '  - button "Go"',
      '- group "First":', '  - text: One', '  - button "Go"',
      '- group "Second":', '  - text: Two', '  - button "Go"',
    ])).not.toContain('text:');
  });

  test('reports a context change against the same compact projection', () => {
    const page = capture(['- text: Alpha', '- button "Go"', '- text: Beta', '- button "Go"']);
    const base = createSnapshotView(page, { mode: 'compact' });
    const updated = { ...page, snapshot: page.snapshot.replace('Beta', 'Gamma') };
    const changed = createSnapshotView(updated, { mode: 'changed', snapshotId: base.id }, base);
    expect(changed.snapshotKind).toBe('delta');
    expect(changed.text).toBe('- - text: Beta\n+ - text: Gamma');
  });

  test('counts duplicates only inside the selected subtree', () => {
    const page = capture([
      '- list:',
      '  - listitem:', '    - text: Alpha', '    - button "Buy"',
      '  - listitem:', '    - text: Beta', '    - button "Buy"',
    ]);
    const base = createSnapshotView(page, { mode: 'compact' });
    expect(base.text).toContain('Alpha');
    const scoped = createSnapshotView(page, { mode: 'compact', scopeRef: 'e1' }, base);
    expect(scoped.text).toBe('  - listitem [e1]:\n    - button "Buy" [e2]');
  });
});

describe('announcements in compact views', () => {
  test('keeps alert dialog messages and reports changes to them', () => {
    const page = capture([
      '- main:',
      '  - dialog "Help":',
      '    - paragraph: General introduction',
      '  - alertdialog "Confirm":',
      '    - paragraph:',
      '      - text: The move',
      '      - strong: cannot',
      '      - text: be undone.',
      '    - button "Continue"',
      '    - button "Cancel"',
      '  - paragraph: Footer',
    ]);
    const base = createSnapshotView(page, { mode: 'compact' });
    expect(base.text).toBe(page.snapshot.replace('    - paragraph: General introduction\n', '')
      .replace('\n  - paragraph: Footer', ''));
    const updated = { ...page, snapshot: page.snapshot.replace('cannot', 'can') };
    const changed = createSnapshotView(updated, { mode: 'changed', snapshotId: base.id }, base);
    expect(changed.snapshotKind).toBe('delta');
    expect(changed.text).toBe('-       - strong: cannot\n+       - strong: can');
  });

  test('keeps repeated item names across one inline or nested announcement', () => {
    const page = capture([
      '- main:',
      '  - article:',
      '    - paragraph: District A',
      '    - status: Ready',
      '    - button "Choose"',
      '  - article:',
      '    - paragraph: District B',
      '    - alert:',
      '      - paragraph: Sold out',
      '    - button "Choose" [disabled]',
      '  - article:',
      '    - paragraph: District C',
      '    - button "Choose"',
      '  - paragraph: Footer',
    ]);
    const base = createSnapshotView(page, { mode: 'compact' });
    expect(base.text).toBe(page.snapshot.replace('\n  - paragraph: Footer', ''));
    const updated = { ...page, snapshot: page.snapshot.replace('District B', 'District D') };
    const changed = createSnapshotView(updated, { mode: 'changed', snapshotId: base.id }, base);
    expect(changed.text).toBe('-     - paragraph: District B\n+     - paragraph: District D');
    const same = { ...updated, snapshot: updated.snapshot.replace('Footer', 'Other') };
    expect(createSnapshotView(same, { mode: 'changed', snapshotId: changed.id }, changed))
      .toMatchObject({ snapshotKind: 'unchanged', text: '' });
  });

  test('bounds nested dialog copy without cutting a row or hiding late alerts and actions', () => {
    const message = 'Changes both records' + ' Read these details'.repeat(25);
    const page = capture([
      '- \'alertdialog "Action: confirm"\':',
      '  - link "Details":',
      '    - /url: /' + 'q'.repeat(1200),
      '  - paragraph: ' + message,
      '  - group:',
      '    - paragraph: ' + 'x'.repeat(600),
      '    - paragraph: Further details',
      '  - status: Waiting',
      '  - alert: New warning',
      '  - button "Cancel"',
      '- paragraph: Unrelated copy',
      '- alertdialog "Review":',
      '  - paragraph: Separate message',
    ]);
    const view = createSnapshotView(page, { mode: 'compact' });
    expect(view.text).toContain(message);
    expect(view.text).not.toMatch(/\/url|group:|xxx|Further details|Unrelated copy/);
    expect(view.text).toContain('  - status: Waiting\n  - alert: New warning\n  - button "Cancel" [e2]');
    expect(view.text).toContain('Separate message');
  });

  test('never skips announcements across ungrouped text, distinct items, or multiple siblings', () => {
    const text = compact([
      '- main:',
      '  - paragraph: Intro', '  - alert: Important', '  - button "Go"',
      '  - paragraph: Aside', '  - status: Loaded', '  - button "Go"',
      '  - article:', '    - paragraph: Previous item',
      '  - article:', '    - status: Ready', '    - button "Go"',
      '  - article:', '    - paragraph: Extra A', '    - alert: Wait', '    - status: Ready', '    - button "Go"',
      '  - article:', '    - paragraph: Extra B', '    - status: Ready', '    - alert: Wait', '    - button "Go"',
    ]);
    expect(text).not.toContain('paragraph:');
    expect(text.match(/- (?:alert|status):/g)).toHaveLength(7);
    expect(text.match(/- button "Go"/g)).toHaveLength(5);
  });
});
