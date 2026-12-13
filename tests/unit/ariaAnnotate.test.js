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
