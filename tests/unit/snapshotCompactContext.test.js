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
