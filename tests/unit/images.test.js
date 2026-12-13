import { expect, jest, test } from '@jest/globals';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { extractPageImages } from '../../lib/images.js';

class MockFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(bytes => {
      this.result = 'data:' + blob.type + ';base64,' + Buffer.from(bytes).toString('base64');
      this.onload();
    });
  }
}

function images(sources, fetch, options) {
  const nodes = sources.map(src => ({ src, alt: ' Example ', naturalWidth: 12, naturalHeight: 8 }));
  const document = { querySelectorAll: () => nodes };
  const evaluate = (fn, args) => runInNewContext('(' + fn + ')(args)', {
    args, document, fetch, Response, Blob, AbortController, FileReader: MockFileReader,
  });
  return extractPageImages({ evaluate }, options);
}

const src = 'https://example.test/image';
const other = 'https://example.test/other';

test('cancels at the first oversized chunk, omits unknown bytes, and continues in order', async () => {
  const events = [];
  let chunks = 0;
  const body = new ReadableStream({
    pull(controller) {
      events.push('read');
      controller.enqueue(new Uint8Array(3));
      if (++chunks === 10) controller.close();
    },
    cancel() {
      events.push('cancel');
      return Promise.reject(new Error('cleanup failed'));
    },
  }, { highWaterMark: 0 });
  const fetch = jest.fn(async url => {
    events.push(url);
    return url === src ? new Response(body, { headers: { 'Content-Type': 'image/png' } })
      : new Response(null, { status: 404 });
  });
  const [first, second] = await images([src, src, other], fetch, { includeData: true, maxBytes: 5 });
  expect(events).toEqual([src, 'read', 'read', 'cancel', other]);
  expect(body.locked).toBe(false);
  expect(fetch.mock.calls[0][1].credentials).toBe('include');
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(false);
  expect(first).toEqual({
    src, alt: 'Example', width: 12, height: 8, mimeType: 'image/png', dataSkipped: 'max_bytes_exceeded',
  });
  expect(second).toMatchObject({ src: other, fetchError: 'http_404' });
});

test('counts decoded gzip bytes even when the compressed length fits', async () => {
  const compressed = gzipSync('a'.repeat(65536));
  const body = new Response(compressed).body.pipeThrough(new DecompressionStream('gzip'));
  const response = new Response(body, {
    headers: { 'Content-Encoding': 'gzip', 'Content-Length': String(compressed.byteLength), 'Content-Type': 'image/svg+xml' },
  });
  const [row] = await images([src], async () => response, { includeData: true, maxBytes: compressed.byteLength });
  expect(row).toMatchObject({ dataSkipped: 'max_bytes_exceeded', mimeType: 'image/svg+xml' });
  expect(row).not.toHaveProperty('bytes');
  expect(row).not.toHaveProperty('dataUrl');
});

test('exactly fitting chunks preserve the Fetch MIME type and original bytes', async () => {
  const headers = { 'Content-Type': 'IMAGE/SVG+XML; charset=UTF-8', 'Content-Length': '900' };
  const expectedType = (await new Response(null, { headers }).blob()).type;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(0, 1));
      controller.enqueue(Uint8Array.of(2, 254, 255));
      controller.close();
    },
  });
  const [row] = await images([src], async () => new Response(body, { headers }), { includeData: true, maxBytes: 5 });
  expect(row).toMatchObject({ bytes: 5, mimeType: expectedType, dataUrl: 'data:' + expectedType + ';base64,AAEC/v8=' });
});

test('empty responses preserve their MIME and a bodyless fallback still checks the blob size', async () => {
  const empty = new Response(null, { status: 204, headers: { 'Content-Type': 'image/gif' } });
  const fallback = { ok: true, body: null, blob: async () => new Blob(['oversized']) };
  const [first, second] = await images([src, other], async url => url === src ? empty : fallback,
    { includeData: true, maxBytes: 1 });
  expect(first).toMatchObject({ mimeType: 'image/gif', dataUrl: 'data:image/gif;base64,', bytes: 0 });
  expect(second.dataSkipped).toBe('max_bytes_exceeded');
  expect(second).not.toHaveProperty('dataUrl');
});

test('a failed stream reports a fetch error without exposing partial data', async () => {
  const body = new ReadableStream({ pull() { throw new Error('read failed'); } });
  const [row] = await images([src], async () => new Response(body), { includeData: true });
  expect(row.fetchError).toBe('read failed');
  expect(row).not.toHaveProperty('bytes');
  expect(row).not.toHaveProperty('dataUrl');
});

test('metadata-only reads and data URLs never request another resource', async () => {
  const fetch = jest.fn();
  expect(await images([src, other], fetch, { limit: 1 })).toEqual([
    { src, alt: 'Example', width: 12, height: 8 },
  ]);
  const data = 'data:image/png;base64,AQID';
  const [row] = await images([data], fetch, { includeData: true, maxBytes: 1 });
  expect(row).toMatchObject({ src: data, bytes: 3, mimeType: 'image/png', dataSkipped: 'max_bytes_exceeded' });
  expect(fetch).not.toHaveBeenCalled();
});
