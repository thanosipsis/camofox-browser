import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import {
  sanitizeFilename,
  guessMimeTypeFromName,
  clearTabDownloads,
  clearSessionDownloads,
  attachDownloadListener,
  clickWithDownloadGuard,
  downloadEventOccurredSince,
  captureFetchedResource,
  getDownloadsList,
  openDownloadContent,
  cleanupExpiredDownloads,
  MAX_DOWNLOAD_ARTIFACT_BYTES,
  MAX_DOWNLOAD_INLINE_BYTES,
  DOWNLOAD_ROOT,
} from '../../lib/downloads.js';

import fs from 'node:fs/promises';
import os from 'os';
import path from 'path';

describe('lib/downloads', () => {
  describe('sanitizeFilename', () => {
    test('passes through normal filenames', () => {
      expect(sanitizeFilename('hello.txt')).toBe('hello.txt');
      expect(sanitizeFilename('photo.png')).toBe('photo.png');
    });

    test('replaces dangerous characters', () => {
      expect(sanitizeFilename('file/name:bad?.txt')).toBe('file_name_bad_.txt');
      expect(sanitizeFilename('a\\b<c>d|e"f')).toBe('a_b_c_d_e_f');
    });

    test('strips null bytes and control chars', () => {
      expect(sanitizeFilename('file\x00name\x01.txt')).toBe('file_name_.txt');
    });

    test('truncates to 200 chars', () => {
      const long = 'a'.repeat(250) + '.txt';
      expect(sanitizeFilename(long).length).toBe(200);
    });

    test('defaults to download.bin for empty/null', () => {
      expect(sanitizeFilename(null)).toBe('download.bin');
      expect(sanitizeFilename(undefined)).toBe('download.bin');
      expect(sanitizeFilename('')).toBe('download.bin');
    });
  });

  describe('guessMimeTypeFromName', () => {
    test('detects common image types', () => {
      expect(guessMimeTypeFromName('photo.png')).toBe('image/png');
      expect(guessMimeTypeFromName('photo.jpg')).toBe('image/jpeg');
      expect(guessMimeTypeFromName('photo.jpeg')).toBe('image/jpeg');
      expect(guessMimeTypeFromName('anim.gif')).toBe('image/gif');
      expect(guessMimeTypeFromName('pic.webp')).toBe('image/webp');
      expect(guessMimeTypeFromName('icon.svg')).toBe('image/svg+xml');
    });

    test('case insensitive', () => {
      expect(guessMimeTypeFromName('PHOTO.PNG')).toBe('image/png');
      expect(guessMimeTypeFromName('Photo.JPG')).toBe('image/jpeg');
    });

    test('falls back to octet-stream', () => {
      expect(guessMimeTypeFromName('data.bin')).toBe('application/octet-stream');
      expect(guessMimeTypeFromName('archive.zip')).toBe('application/octet-stream');
      expect(guessMimeTypeFromName(null)).toBe('application/octet-stream');
    });
  });

  describe('clearTabDownloads', () => {
    test('clears array and deletes temp files', async () => {
      const tmpFile = path.join(os.tmpdir(), `camofox-test-${Date.now()}.tmp`);
      await fs.writeFile(tmpFile, 'test');

      const tabState = {
        downloads: [
          { id: '1', filePath: tmpFile },
          { id: '2', filePath: null },
        ],
      };

      await clearTabDownloads(tabState);
      expect(tabState.downloads).toEqual([]);

      // file should be deleted
      await expect(fs.stat(tmpFile)).rejects.toThrow();
    });

    test('handles empty downloads gracefully', async () => {
      const tabState = { downloads: [] };
      await clearTabDownloads(tabState);
      expect(tabState.downloads).toEqual([]);
    });
  });

  describe('clearSessionDownloads', () => {
    test('clears downloads across all tab groups', async () => {
      const tab1 = { downloads: [{ id: '1', filePath: null }] };
      const tab2 = { downloads: [{ id: '2', filePath: null }] };
      const group = new Map([['t1', tab1], ['t2', tab2]]);
      const session = { tabGroups: new Map([['g1', group]]) };

      await clearSessionDownloads(session);
      expect(tab1.downloads).toEqual([]);
      expect(tab2.downloads).toEqual([]);
    });

    test('handles null/missing session gracefully', async () => {
      await clearSessionDownloads(null);
      await clearSessionDownloads({});
      await clearSessionDownloads({ tabGroups: null });
    });
  });

  describe('download events', () => {
    test('records the event before a slow save finishes', async () => {
      let handler;
      let releaseSave;
      const savePending = new Promise((resolve) => { releaseSave = resolve; });
      const tabState = {
        downloads: [],
        downloadEventSequence: 0,
        visitedUrls: new Set(),
        page: { on: (_event, callback) => { handler = callback; } },
      };
      const log = () => {};
      const download = {
        suggestedFilename: () => 'slow.txt',
        url: () => 'https://example.com/slow.txt',
        createReadStream: async () => {
          await savePending;
          return Readable.from(['done']);
        },
        failure: async () => null,
      };

      attachDownloadListener(tabState, 'tab-1', log);
      const save = handler(download);

      expect(tabState.downloadEventSequence).toBe(1);
      expect(downloadEventOccurredSince(tabState, 0)).toBe(true);
      expect(tabState.downloads).toEqual([]);

      releaseSave();
      await save;
      await clearTabDownloads(tabState);
    });
  });

  describe('download failure cleanup', () => {
    function captureDownload() {
      let capture;
      const tabState = {
        downloads: [],
        visitedUrls: new Set(),
        page: { on: (_event, callback) => { capture = callback; } },
      };
      attachDownloadListener(tabState, 'tab-1', () => {});
      return { tabState, capture };
    }

    test('does not open a stream when Playwright reports a failed download', async () => {
      const { tabState, capture } = captureDownload();
      let opened = false;
      await capture({
        suggestedFilename: () => 'failed.txt',
        createReadStream: async () => { opened = true; },
        failure: async () => 'download canceled',
      });

      expect(opened).toBe(false);
      expect(tabState.downloads[0]).toMatchObject({
        state: 'failed',
        failure: 'download canceled',
        filePath: null,
      });
    });

    test.each(['stream failure', 'oversize'])('removes staging file after %s', async (reason) => {
      const { tabState, capture } = captureDownload();
      const chunk = Buffer.alloc(1024 * 1024);
      const source = Readable.from((async function* () {
        yield chunk;
        if (reason === 'stream failure') throw new Error(reason);
        for (let index = 0; index < 50; index++) yield chunk;
      })());
      await capture({ failure: async () => null, createReadStream: async () => source });

      const [record] = tabState.downloads;
      expect(record).toMatchObject({
        state: 'failed',
        failure: reason === 'oversize' ? 'download exceeds maximum artifact size' : reason,
        filePath: null,
      });
      await expect(fs.stat(path.join(DOWNLOAD_ROOT, `${record.id}.staging`))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.join(DOWNLOAD_ROOT, `${record.id}.bin`))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    test('cancels active staging writes when the tab is disposed', async () => {
      const { tabState, capture } = captureDownload();
      const source = new PassThrough();
      const streaming = once(source, 'resume');
      const saving = capture({ failure: async () => null, createReadStream: async () => source });
      source.write('partial');
      await streaming;
      const before = await fs.readdir(DOWNLOAD_ROOT);
      const staging = before.filter((name) => name.endsWith('.staging'));
      expect(staging).toHaveLength(1);

      await clearTabDownloads(tabState);
      await saving;
      expect(source.destroyed).toBe(true);
      expect(tabState.downloads).toEqual([]);
      await expect(fs.stat(path.join(DOWNLOAD_ROOT, staging[0]))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    test('does not publish a download that becomes available after disposal', async () => {
      const { tabState, capture } = captureDownload();
      let release;
      const pending = new Promise((resolve) => { release = resolve; });
      const source = Readable.from(['late bytes']);
      const saving = capture({ failure: async () => null, createReadStream: () => pending });
      await Promise.resolve();
      await clearTabDownloads(tabState);
      release(source);
      await saving;
      expect(source.destroyed).toBe(true);
      expect(tabState.downloads).toEqual([]);
    });
  });

  describe('click fallback guard', () => {
    test('does not reject after a click emits a download event', async () => {
      const tabState = { downloadEventSequence: 0 };
      let calls = 0;
      const click = async () => {
        calls += 1;
        tabState.downloadEventSequence += 1;
        throw new Error('locator.click: Timeout 3000ms exceeded');
      };

      await expect(clickWithDownloadGuard(tabState, click)).resolves.toBeUndefined();
      expect(calls).toBe(1);
    });

    test('preserves click errors when no download event is emitted', async () => {
      const error = new Error('locator.click: Timeout 3000ms exceeded');

      await expect(clickWithDownloadGuard({ downloadEventSequence: 0 }, async () => {
        throw error;
      })).rejects.toBe(error);
    });
  });

  describe('getDownloadsList', () => {
    test('returns metadata without data by default', async () => {
      const tabState = {
        downloads: [{
          id: 'abc',
          url: 'https://example.com/file.png',
          suggestedFilename: 'file.png',
          mimeType: 'image/png',
          bytes: 1024,
          createdAt: '2026-01-01T00:00:00.000Z',
          filePath: '/tmp/nonexistent',
          failure: null,
        }],
      };

      const result = await getDownloadsList(tabState);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('abc');
      expect(result[0].suggestedFilename).toBe('file.png');
      expect(result[0].dataBase64).toBeUndefined();
      // filePath must not leak to response
      expect(result[0].filePath).toBeUndefined();
    });

    test('includes base64 data when includeData is true', async () => {
      const tmpFile = path.join(os.tmpdir(), `camofox-test-dl-${Date.now()}.tmp`);
      await fs.writeFile(tmpFile, 'hello world');

      const tabState = {
        downloads: [{
          id: 'x1',
          url: '',
          suggestedFilename: 'hello.txt',
          mimeType: 'application/octet-stream',
          bytes: 11,
          createdAt: '2026-01-01T00:00:00.000Z',
          filePath: tmpFile,
          failure: null,
        }],
      };

      const result = await getDownloadsList(tabState, { includeData: true });
      expect(result[0].dataBase64).toBe(Buffer.from('hello world').toString('base64'));

      await fs.unlink(tmpFile).catch(() => {});
    });

    test('skips data when bytes exceed maxBytes', async () => {
      const tabState = {
        downloads: [{
          id: 'big',
          url: '',
          suggestedFilename: 'big.bin',
          mimeType: 'application/octet-stream',
          bytes: 5000,
          createdAt: '2026-01-01T00:00:00.000Z',
          filePath: '/tmp/whatever',
          failure: null,
        }],
      };

      const result = await getDownloadsList(tabState, { includeData: true, maxBytes: 1000 });
      expect(result[0].dataSkipped).toBe('max_bytes_exceeded');
      expect(result[0].dataBase64).toBeUndefined();
    });

    test('applies one budget and retains skipped files when consuming inline data', async () => {
      const tabState = { downloads: [] };
      for (const text of ['first', 'second', 'x']) {
        await captureFetchedResource(tabState, { body: Buffer.from(text), userId: 'alice' });
      }
      const result = await getDownloadsList(tabState, {
        includeData: true,
        maxBytes: 6,
        consume: true,
        downloadUrl: (id) => `/downloads/${id}/content`,
      });
      expect(result.map((item) => item.dataBase64)).toEqual(['Zmlyc3Q=', undefined, 'eA==']);
      expect(result[1]).toMatchObject({ dataSkipped: 'max_bytes_exceeded', downloadUrl: `/downloads/${result[1].id}/content` });
      expect(tabState.downloads.map((item) => item.id)).toEqual([result[1].id]);
      const fallback = await openDownloadContent(tabState, result[1].id, 'alice');
      await fallback.file.close();
      await clearTabDownloads(tabState);
    });

    test('checks actual size against the server cap before reading', async () => {
      const tmpFile = path.join(os.tmpdir(), `camofox-test-sparse-${Date.now()}.bin`);
      await fs.writeFile(tmpFile, '');
      await fs.truncate(tmpFile, MAX_DOWNLOAD_INLINE_BYTES + 1);
      const tabState = { downloads: [{ id: 'sparse', bytes: 0, filePath: tmpFile }] };
      const [item] = await getDownloadsList(tabState, {
        includeData: true, consume: true, maxBytes: MAX_DOWNLOAD_ARTIFACT_BYTES,
      });
      expect(item.dataSkipped).toBe('max_bytes_exceeded');
      expect(item.dataBase64).toBeUndefined();
      expect(tabState.downloads).toHaveLength(1);
      await clearTabDownloads(tabState);
    });

    test('does not consume a file that could not be read', async () => {
      const tabState = { downloads: [{ id: 'missing', bytes: 5, filePath: '/tmp/camofox-test-missing' }] };
      const [item] = await getDownloadsList(tabState, { includeData: true, consume: true });
      expect(item.readError).toBe('download_read_failed');
      expect(tabState.downloads).toHaveLength(1);
    });

    test('reports readError when file is missing', async () => {
      const tabState = {
        downloads: [{
          id: 'gone',
          url: '',
          suggestedFilename: 'gone.txt',
          mimeType: 'application/octet-stream',
          bytes: 10,
          createdAt: '2026-01-01T00:00:00.000Z',
          filePath: '/tmp/camofox-definitely-does-not-exist-xyz',
          failure: null,
        }],
      };

      const result = await getDownloadsList(tabState, { includeData: true });
      expect(result[0].readError).toBeDefined();
    });
    test('returns fetch metadata and enforces owner for content', async () => {
      const downloadId = `content-${Date.now()}`;
      const tmpFile = path.join(DOWNLOAD_ROOT, `${downloadId}.bin`);
      await fs.mkdir(DOWNLOAD_ROOT, { recursive: true });
      await fs.writeFile(tmpFile, Buffer.from('raw bytes'));
      const tabState = { downloads: [{ id: downloadId, owner: 'alice', state: 'completed', filePath: tmpFile, createdAt: new Date().toISOString() }] };
      await expect(openDownloadContent(tabState, downloadId, 'bob')).resolves.toBeNull();
      const result = await openDownloadContent(tabState, downloadId, 'alice');
      expect(result.size).toBe(9);
      const parts = [];
      for await (const part of result.file.createReadStream()) parts.push(part);
      expect(Buffer.concat(parts).toString()).toBe('raw bytes');
      await fs.unlink(tmpFile);
    });

    test('persists fetched resources as owned artifacts', async () => {
      const tabState = { downloads: [] };
      const download = await captureFetchedResource(tabState, {
        url: 'https://example.com/report.pdf',
        mimeType: 'application/pdf',
        filename: 'report.pdf',
        body: Buffer.from('%PDF-test'),
        userId: 'alice',
        tabId: 'tab-1',
      });

      expect(download.tabId).toBe('tab-1');
      expect(download.state).toBe('completed');
      await expect(openDownloadContent(tabState, download.id, 'bob')).resolves.toBeNull();
      const result = await openDownloadContent(tabState, download.id, 'alice');
      const parts = [];
      for await (const part of result.file.createReadStream()) parts.push(part);
      expect(Buffer.concat(parts).toString()).toBe('%PDF-test');
      await clearTabDownloads(tabState);
    });

    test('removes expired artifacts', async () => {
      const tmpFile = path.join(os.tmpdir(), `camofox-test-expired-${Date.now()}.bin`);
      await fs.writeFile(tmpFile, 'expired');
      const tabState = { downloads: [{ id: 'expired', filePath: tmpFile, expiresAt: new Date(Date.now() - 1).toISOString() }] };
      await cleanupExpiredDownloads(tabState);
      expect(tabState.downloads).toEqual([]);
      await expect(fs.stat(tmpFile)).rejects.toThrow();
    });

    test('publishes the bounded artifact size', () => {
      expect(MAX_DOWNLOAD_ARTIFACT_BYTES).toBe(50 * 1024 * 1024);
    });
  });
});
