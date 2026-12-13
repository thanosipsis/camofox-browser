import { readFileSync } from 'node:fs';
import { describe, expect, test } from '@jest/globals';

const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');

describe('bounding-box lookup timeouts', () => {
  test('all bounding-box lookups take an explicit timeout', () => {
    expect(source).not.toMatch(/\.boundingBox\(\s*\)/);
    expect(source).toMatch(/\.boundingBox\(\{\s*timeout:\s*bboxTimeout\s*\}\)/);
  });
});
