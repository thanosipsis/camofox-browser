import { describe, test, expect } from '@jest/globals';
import {
  SKIP_PATTERNS,
  normalizedAccessibleName,
  addSnapshotRefs,
} from '../../lib/aria-annotate.js';

describe('normalizedAccessibleName', () => {
  test('collapses whitespace, trims, lowercases', () => {
    expect(normalizedAccessibleName('  Sign   In  ')).toBe('sign in');
  });
  test('handles null/undefined', () => {
    expect(normalizedAccessibleName(undefined)).toBe('');
    expect(normalizedAccessibleName(null)).toBe('');
  });
});

describe('addSnapshotRefs', () => {
  test('leaves non-interactive rows and calendar controls alone', () => {
    const yaml = '- paragraph "hello"\n- button "Calendar"';
    const refs = new Map();
    expect(addSnapshotRefs(yaml, refs, 500, { annotate: true })).toBe(yaml);
    expect(refs.size).toBe(0);
    expect(SKIP_PATTERNS.some(pattern => pattern.test('Calendar'))).toBe(true);
  });

  test('annotates repeated controls in order and stops assigning refs at the cap', () => {
    const yaml = '- link "Open"\n- link "Open"\n- button "Continue"';
    const refs = new Map();
    expect(addSnapshotRefs(yaml, refs, 2, { annotate: true })).toBe(
      '- link "Open" [e1]\n- link "Open" [e2]\n- button "Continue"'
    );
    expect([...refs]).toEqual([
      ['e1', { role: 'link', name: 'Open', nth: 0 }],
      ['e2', { role: 'link', name: 'Open', nth: 1 }],
    ]);
  });

  test('preserves the legacy placement for refs', () => {
    const refs = new Map();
    expect(addSnapshotRefs('- link "Open"', refs, 500, { annotate: true, legacy: true }))
      .toBe('- link [e1] "Open"');
  });
});

test('quoted and escaped names keep the ref outside the label and decode for exact lookup', () => {
  const name = 'Read "A" [e10] \\ Notes';
  const label = JSON.stringify(name);
  const yaml = '- link ' + label + ':\n- link ' + label + ' [disabled]';
  for (const legacy of [false, true]) {
    const refs = new Map();
    const annotated = addSnapshotRefs(yaml, refs, 500, { annotate: true, legacy });
    expect(annotated).toBe(legacy
      ? '- link [e1] ' + label + ':\n- link [e2] ' + label + ' [disabled]'
      : '- link ' + label + ' [e1]:\n- link ' + label + ' [e2] [disabled]');
    expect([...refs.values()]).toEqual([{ role: 'link', name, nth: 0 }, { role: 'link', name, nth: 1 }]);
  }
});

test.each([false, true])('keeps refs inside YAML keys and counts decoded names (legacy=%s)', (legacy) => {
  const refs = new Map();
  const yaml = [
    `  - 'button "Writer''s #2" [disabled]':`,
    `  - 'button "Writer''s #2"': More`,
    `  - 'link "Buy {blue}"'`,
    String.raw`  - 'button "Mila''s: \"Draft\" \\ Notes"'`,
    `  - 'textbox "Text: [e2]"': "A: value"`,
    `  - button "Writer''s"`,
    `  - button /Help/`,
  ].join('\n');
  const result = addSnapshotRefs(yaml, refs, 500, { annotate: true, legacy });
  expect(result).toBe(legacy ? [
    `  - 'button [e1] "Writer''s #2" [disabled]':`,
    `  - 'button [e2] "Writer''s #2"': More`,
    `  - 'link [e3] "Buy {blue}"'`,
    String.raw`  - 'button [e4] "Mila''s: \"Draft\" \\ Notes"'`,
    `  - 'textbox [e5] "Text: [e2]"': "A: value"`,
    `  - button [e6] "Writer''s"`,
    `  - button [e7] /Help/`,
  ].join('\n') : [
    `  - 'button "Writer''s #2" [e1] [disabled]':`,
    `  - 'button "Writer''s #2" [e2]': More`,
    `  - 'link "Buy {blue}" [e3]'`,
    String.raw`  - 'button "Mila''s: \"Draft\" \\ Notes" [e4]'`,
    `  - 'textbox "Text: [e2]" [e5]': "A: value"`,
    `  - button "Writer''s" [e6]`,
    `  - button /Help/ [e7]`,
  ].join('\n'));
  expect([...refs.values()].map(({ name, nth }) => [name, nth])).toEqual([
    ["Writer's #2", 0], ["Writer's #2", 1], ['Buy {blue}', 0],
    [`Mila's: "Draft" \\ Notes`, 0], ['Text: [e2]', 0], ["Writer''s", 0], ['/Help/', 0],
  ]);
  const silent = new Map();
  expect(addSnapshotRefs(yaml, silent, 500, { annotate: false })).toBe(yaml);
  expect(silent).toEqual(refs);
});

test('skips text, non-roles, malformed keys and calendar controls', () => {
  const yaml = [
    `- text: 'button "Book: flight"'`, `- 'button "Book: flight"`, `- 'button "Writer's #2"'`,
    `- 'button text: Book: flight'`, `- 'button-like "More"'`, `- 'button "Other"' trailing`,
    String.raw`- 'link "Bad: \q"'`, `- 'button "Calendar: Today"'`, `- buttonish "Not a button"`,
  ].join('\n');
  const refs = new Map();
  expect(addSnapshotRefs(yaml, refs, 500, { annotate: true })).toBe(yaml);
  expect(refs.size).toBe(0);
});
