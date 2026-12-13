import { jest } from '@jest/globals';
import { EventEmitter, once } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { claimIdleTab } from '../../lib/tab-recycling.js';
import { releasePageLease, reservePageSlot } from '../../lib/page-lease.js';

// Exercise the actual stream pipeline without touching a shared downloads directory.
jest.unstable_mockModule('node:fs/promises', () => ({
  default: {
    mkdir: async () => {},
    open: async () => ({
      createWriteStream: () => new Writable({ write(_chunk, _encoding, done) { done(); } }),
      close: async () => {},
    }),
    link: async () => {},
    unlink: async () => {},
  },
}));
const { attachDownloadListener, clearSessionDownloads } = await import('../../lib/downloads.js');

function fixture() {
  const page = new EventEmitter();
  const tab = { page, visitedUrls: new Set(), downloads: [], toolCalls: 0 };
  const group = new Map([['source', tab]]);
  const session = { tabGroups: new Map([['main', group]]) };
  const events = new EventEmitter();
  attachDownloadListener(tab, 'source', () => {}, events, 'user');
  const [capture] = page.listeners('download');
  const reserve = () => reservePageSlot(session, {
    sessions: () => [session], perSessionLimit: 1, globalLimit: 1, assertOpen() {},
    recycle() {
      const claim = claimIdleTab(session, 'main', new Map());
      if (claim) releasePageLease(session, claim.lease);
    },
  });
  return { tab, capture, session, events, reserve };
}

test('a synchronous download event and overlapping captures hold the slot through the last failure', async () => {
  const { events, capture, reserve, tab } = fixture();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let reentrant;
  events.once('tab:download:start', () => { reentrant = reserve(); });
  const one = capture({ failure: () => first.promise });
  const two = capture({ failure: () => second.promise });
  await expect(reentrant).rejects.toMatchObject({ statusCode: 429 });
  first.resolve('cancelled');
  await one;
  await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
  second.reject(new Error('download timed out'));
  await two;
  expect(tab.downloads.map(record => record.failure)).toEqual(['cancelled', 'download timed out']);
  await expect(reserve()).resolves.toBeDefined();
});

test('a pending blob capture protects the tab and releases it after an error', async () => {
  const { tab, capture, reserve } = fixture();
  const decoding = Promise.withResolvers();
  tab.page.evaluate = () => decoding.promise;
  const saving = capture({ url: () => 'blob:example' });
  await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
  decoding.reject(new Error('page closed'));
  await saving;
  await expect(reserve()).resolves.toBeDefined();
});

test('teardown releases a pending stream request immediately and discards a late stream', async () => {
  const { tab, session, capture, reserve } = fixture();
  const pending = Promise.withResolvers();
  const saving = capture({ failure: async () => null, createReadStream: () => pending.promise });
  await Promise.resolve();
  await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
  await clearSessionDownloads(session);
  await expect(reserve()).resolves.toBeDefined();
  const stream = Readable.from(['late']);
  pending.resolve(stream);
  await saving;
  expect(stream.destroyed).toBe(true);
  expect(tab.downloads).toEqual([]);
});

test.each(['finish', 'abort'])('a stalled stream holds the slot until %s', async outcome => {
  const { tab, session, capture, reserve } = fixture();
  const stream = new PassThrough();
  const streaming = once(stream, 'resume');
  const saving = capture({ failure: async () => null, createReadStream: async () => stream });
  stream.write('partial');
  await streaming;
  await expect(reserve()).rejects.toMatchObject({ statusCode: 429 });
  if (outcome === 'abort') await clearSessionDownloads(session);
  else stream.end();
  await saving;
  expect(stream.destroyed).toBe(true);
  expect(tab.downloads).toHaveLength(outcome === 'abort' ? 0 : 1);
  await expect(reserve()).resolves.toBeDefined();
});
