/**
 * Download capture and DOM image extraction for camofox-browser.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_DOWNLOAD_RECORDS_PER_TAB = 20;
const MAX_DOWNLOAD_INLINE_BYTES = 20 * 1024 * 1024;
const MAX_DOWNLOAD_ARTIFACT_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TTL_MS = 15 * 60 * 1000;
const DOWNLOAD_ROOT = path.join(os.tmpdir(), 'camofox-downloads');
// Keep the fetch-current-resource limit aligned with persisted download artifacts.
const MAX_FETCHED_RESOURCE_BYTES = MAX_DOWNLOAD_ARTIFACT_BYTES;

function sanitizeFilename(value) {
  return String(value || 'download.bin')
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_')
    .trim()
    .slice(0, 200) || 'download.bin';
}

function guessMimeTypeFromName(value) {
  const normalized = String(value || '').toLowerCase();
  if (normalized.endsWith('.png')) return 'image/png';
  if (normalized.endsWith('.jpg') || normalized.endsWith('.jpeg')) return 'image/jpeg';
  if (normalized.endsWith('.webp')) return 'image/webp';
  if (normalized.endsWith('.gif')) return 'image/gif';
  if (normalized.endsWith('.svg')) return 'image/svg+xml';
  if (normalized.endsWith('.pdf')) return 'application/pdf';
  if (normalized.endsWith('.json')) return 'application/json';
  if (normalized.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

function artifactPath(downloadId) {
  return path.join(DOWNLOAD_ROOT, `${downloadId}.bin`);
}

async function removeDownloadFileIfPresent(record) {
  if (record?.filePath) await fs.unlink(record.filePath).catch(() => {});
}

async function trimTabDownloads(tabState) {
  const excess = tabState.downloads.length - MAX_DOWNLOAD_RECORDS_PER_TAB;
  if (excess > 0) await Promise.all(tabState.downloads.splice(0, excess).map(removeDownloadFileIfPresent));
}

async function discardDownloads(tabState, records) {
  const discarded = [];
  tabState.downloads = (tabState.downloads || []).filter((record) => {
    if (!records.has(record)) return true;
    discarded.push(record);
    return false;
  });
  await Promise.all(discarded.map(removeDownloadFileIfPresent));
}

async function clearTabDownloads(tabState) {
  tabState.downloadCaptures ??= new AbortController();
  tabState.downloadCaptures.abort();
  const entries = tabState.downloads || [];
  tabState.downloads = [];
  await Promise.allSettled([
    ...entries.map(removeDownloadFileIfPresent),
    ...(tabState.downloadWrites || []),
  ]);
}

async function clearSessionDownloads(session) {
  if (!session || !session.tabGroups) return;
  const tasks = [];
  for (const group of session.tabGroups.values()) {
    for (const tabState of group.values()) tasks.push(clearTabDownloads(tabState));
  }
  await Promise.all(tasks);
}

async function cleanupExpiredDownloads(tabState, now = Date.now()) {
  if (!tabState?.downloads?.length) return;
  const expired = tabState.downloads.filter((record) => Date.parse(record.expiresAt) <= now);
  if (expired.length) await discardDownloads(tabState, new Set(expired));
}

function downloadEventOccurredSince(tabState, sequence) {
  return (tabState.downloadEventSequence || 0) > sequence;
}

async function clickWithDownloadGuard(tabState, click) {
  const downloadSequence = tabState.downloadEventSequence || 0;
  try {
    return await click();
  } catch (err) {
    if (downloadEventOccurredSince(tabState, downloadSequence)) return;
    throw err;
  }
}

async function decodeBlobInPage(page, url, maxBytes) {
  // Keep the browser-side operation fixed and pass only a serialized data object.
  return page.evaluate(async ({ url: blobUrl, maxBytes: limit }) => {
    const response = await fetch(blobUrl);
    const blob = await response.blob();
    if (blob.size > limit) throw new Error('download exceeds maximum artifact size');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength > limit) throw new Error('download exceeds maximum artifact size');
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { dataBase64: btoa(binary), mimeType: blob.type || 'application/octet-stream' };
  }, { url, maxBytes });
}

async function writeArtifact(downloadId, source, signal) {
  const filePath = artifactPath(downloadId);
  const stagingPath = path.join(DOWNLOAD_ROOT, `${downloadId}.staging`);
  let stagingFile;
  try {
    signal.throwIfAborted();
    await fs.mkdir(DOWNLOAD_ROOT, { recursive: true, mode: 0o700 });
    stagingFile = await fs.open(stagingPath, 'wx', 0o600);
    const sha256 = crypto.createHash('sha256');
    let bytes = 0;
    const measure = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_DOWNLOAD_ARTIFACT_BYTES) return callback(new Error('download exceeds maximum artifact size'));
        sha256.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(source, measure, stagingFile.createWriteStream(), { signal });
    signal.throwIfAborted();
    await fs.link(stagingPath, filePath);
    return { filePath, bytes, sha256: sha256.digest('hex') };
  } finally {
    source.destroy();
    if (stagingFile) {
      await stagingFile.close().catch(() => {});
      await fs.unlink(stagingPath).catch(() => {});
    }
  }
}

function recordDownload(tabState, metadata, artifact, failure = null) {
  const now = Date.now();
  const record = {
    ...metadata,
    bytes: artifact?.bytes ?? null,
    size: artifact?.bytes ?? null,
    sha256: artifact?.sha256 ?? null,
    filePath: artifact?.filePath ?? null,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + DOWNLOAD_TTL_MS).toISOString(),
    state: failure ? 'failed' : 'completed',
    failure,
  };
  tabState.downloads.push(record);
  return record;
}

async function persistArtifact(tabState, metadata, source) {
  tabState.downloadCaptures ??= new AbortController();
  tabState.downloadWrites ??= new Set();
  const { signal } = tabState.downloadCaptures;
  const write = (async () => {
    const artifact = await writeArtifact(metadata.id, source, signal);
    if (signal.aborted) {
      await removeDownloadFileIfPresent(artifact);
      signal.throwIfAborted();
    }
    const record = recordDownload(tabState, metadata, artifact);
    await trimTabDownloads(tabState);
    return record;
  })();
  tabState.downloadWrites.add(write);
  try {
    return await write;
  } finally {
    tabState.downloadWrites.delete(write);
  }
}

function attachDownloadListener(tabState, tabId, log, pluginEvents, userId) {
  if (tabState.downloadListenerAttached) return;
  tabState.downloadListenerAttached = true;
  tabState.downloadCaptures ??= new AbortController();
  const { signal } = tabState.downloadCaptures;

  // A browser download can spend most of its lifetime waiting for bytes
  // before an artifact write starts. Protect that interval from recycling,
  // but never make teardown wait for a browser RPC to return.
  tabState.activeDownloads = 0;
  signal.addEventListener('abort', () => { tabState.activeDownloads = 0; }, { once: true });
  tabState.page.on('download', async (download) => {
    if (signal.aborted) return;
    tabState.activeDownloads++;
    try {
      await capture(download);
    } finally {
      if (!signal.aborted) tabState.activeDownloads--;
    }
  });

  async function capture(download) {
    tabState.downloadEventSequence = (tabState.downloadEventSequence || 0) + 1;
    const downloadId = crypto.randomUUID();
    const suggestedFilename = sanitizeFilename(download.suggestedFilename?.() || `download-${downloadId}.bin`);
    const url = String(download.url?.() || '').trim();
    const owner = String(userId ?? '');
    if (pluginEvents) pluginEvents.emit('tab:download:start', { userId: userId ?? null, tabId, filename: suggestedFilename, url });

    let failure = null;
    let record = null;
    const metadata = {
      id: downloadId, downloadId, tabId, owner, url, filename: suggestedFilename,
      suggestedFilename, mimeType: guessMimeTypeFromName(suggestedFilename),
    };
    try {
      let raw;
      if (url.startsWith('blob:')) {
        const page = download.page?.() || tabState.page;
        const result = await decodeBlobInPage(page, url, MAX_DOWNLOAD_ARTIFACT_BYTES);
        metadata.mimeType = result.mimeType || metadata.mimeType;
        if (Buffer.byteLength(result.dataBase64, 'base64') > MAX_DOWNLOAD_ARTIFACT_BYTES) {
          throw new Error('download exceeds maximum artifact size');
        }
        raw = Buffer.from(result.dataBase64, 'base64');
      }
      failure = await download.failure();
      if (!failure && !signal.aborted) {
        const source = raw ? Readable.from([raw]) : await download.createReadStream();
        record = await persistArtifact(tabState, metadata, source);
      }
    } catch (err) {
      failure = String(err?.message || err || 'download_save_failed');
    }

    if (signal.aborted) return;
    if (url) tabState.visitedUrls.add(url);
    if (failure) {
      record = recordDownload(tabState, metadata, null, failure);
      await trimTabDownloads(tabState);
    } else if (pluginEvents) {
      pluginEvents.emit('tab:download:complete', { userId: userId ?? null, tabId, filename: suggestedFilename, path: record.filePath, size: record.bytes });
    }
    log('info', 'download captured', { tabId, downloadId, suggestedFilename, mimeType: record.mimeType, bytes: record.bytes, hasUrl: Boolean(url), failure });
  }
}

/**
 * Track the most recent main-frame navigation response for a tab so that a
 * resource the browser already received (for example a PDF rendered inline by
 * pdf.js after a JavaScript redirect or bot challenge) can be served without a
 * second fetch from Node. A Node-side refetch does not carry the browser's
 * TLS/JS fingerprint and is refused by some hosts (observed: PMC returns 403
 * HTML) even though the tab is displaying the PDF.
 */
function attachNavigationResponseTracker(tabState) {
  if (!tabState?.page?.on || tabState.navigationResponseTrackerAttached) return;
  tabState.navigationResponseTrackerAttached = true;
  tabState.lastMainFrameResponse = null;
  tabState.page.on('response', (response) => {
    try {
      const request = response.request();
      if (!request.isNavigationRequest()) return;
      const frame = typeof request.frame === 'function' ? request.frame() : null;
      const mainFrame = typeof tabState.page.mainFrame === 'function' ? tabState.page.mainFrame() : null;
      if (frame && mainFrame && frame !== mainFrame) return;
      tabState.lastMainFrameResponse = response;
    } catch {
      // request torn down; ignore
    }
  });
}

/**
 * Return { body, mimeType, headers, status } for the tab's current main-frame
 * response when it is a PDF the browser already holds and its URL matches the
 * requested one; null when unavailable, mismatched, or not a PDF.
 */
async function readInlinePdfResponse(tabState, url) {
  const response = tabState?.lastMainFrameResponse;
  if (!response) return null;
  try {
    if (String(response.url()) !== String(url)) return null;
    const headers = response.headers() || {};
    const mimeType = String(headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (mimeType !== 'application/pdf') return null;
    const declaredBytes = Number(headers['content-length']);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_FETCHED_RESOURCE_BYTES) {
      return { exceedsLimit: true };
    }
    const body = await response.body();
    if (!Buffer.isBuffer(body) || body.length === 0) return null;
    if (body.length > MAX_FETCHED_RESOURCE_BYTES) return { exceedsLimit: true };
    return { body, mimeType, headers, status: typeof response.status === 'function' ? response.status() : null };
  } catch {
    return null;
  }
}

async function captureFetchedResource(tabState, {
  url,
  mimeType,
  filename,
  body,
  userId,
  tabId = null,
}) {
  if (!Buffer.isBuffer(body)) throw new Error('Fetched resource body must be bytes');
  if (body.length > MAX_FETCHED_RESOURCE_BYTES) {
    throw new Error(`Fetched resource exceeds ${MAX_FETCHED_RESOURCE_BYTES} byte limit`);
  }

  const downloadId = crypto.randomUUID();
  const suggestedFilename = sanitizeFilename(filename || `resource-${downloadId}`);
  const record = await persistArtifact(tabState, {
    id: downloadId,
    downloadId,
    tabId,
    owner: String(userId ?? ''),
    url,
    filename: suggestedFilename,
    suggestedFilename,
    mimeType: mimeType || guessMimeTypeFromName(suggestedFilename),
  }, Readable.from([body]));

  return {
    id: record.id,
    downloadId: record.downloadId,
    tabId: record.tabId,
    url: record.url,
    filename: record.filename,
    suggestedFilename: record.suggestedFilename,
    mimeType: record.mimeType,
    bytes: record.bytes,
    size: record.size,
    sha256: record.sha256,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    state: record.state,
  };
}

async function inlineDownloadData(entry, item, remainingBytes) {
  if (entry.bytes > remainingBytes) {
    item.dataSkipped = 'max_bytes_exceeded';
    return 0;
  }
  try {
    const file = await fs.open(entry.filePath, 'r');
    try {
      const stats = await file.stat();
      if (!stats.isFile()) throw new Error('download is unavailable');
      const { size } = stats;
      if (size > remainingBytes) {
        item.dataSkipped = 'max_bytes_exceeded';
        return 0;
      }
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await file.read(data, offset, size - offset, offset);
        if (bytesRead === 0) throw new Error('download truncated while reading');
        offset += bytesRead;
      }
      item.dataBase64 = data.toString('base64');
      return size;
    } finally {
      await file.close();
    }
  } catch {
    item.readError = 'download_read_failed';
    return 0;
  }
}

async function getDownloadsList(tabState, { includeData = false, consume = false, maxBytes, downloadUrl } = {}) {
  await cleanupExpiredDownloads(tabState);
  let remainingBytes = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.min(Math.floor(maxBytes), MAX_DOWNLOAD_INLINE_BYTES)
    : MAX_DOWNLOAD_INLINE_BYTES;
  const downloads = [];
  const consumed = new Set();
  for (const entry of [...(tabState.downloads || [])]) {
    const item = {
      id: entry.id, downloadId: entry.downloadId || entry.id, url: entry.url,
      filename: entry.filename || entry.suggestedFilename, suggestedFilename: entry.suggestedFilename,
      state: entry.state || (entry.failure ? 'failed' : 'completed'), mimeType: entry.mimeType,
      bytes: entry.bytes, size: entry.size ?? entry.bytes, createdAt: entry.createdAt,
      sha256: entry.sha256 ?? null, failure: entry.failure,
      downloadUrl: downloadUrl ? downloadUrl(entry.id) : undefined,
    };
    if (!item.downloadUrl) delete item.downloadUrl;
    if (includeData && entry.filePath && !entry.failure) {
      remainingBytes -= await inlineDownloadData(entry, item, remainingBytes);
    }
    if (consume && (!includeData || item.state === 'failed' || item.dataBase64 !== undefined)) consumed.add(entry);
    downloads.push(item);
  }
  if (consumed.size) await discardDownloads(tabState, consumed);
  return downloads;
}

async function openDownloadContent(tabState, downloadId, owner) {
  await cleanupExpiredDownloads(tabState);
  const record = (tabState.downloads || []).find((entry) => entry.id === downloadId && entry.owner === String(owner ?? ''));
  if (!record || record.state !== 'completed' || !record.filePath) return null;
  if (path.basename(record.id) !== record.id || record.filePath !== artifactPath(record.id)) return null;
  let file;
  try {
    file = await fs.open(record.filePath, 'r');
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > MAX_DOWNLOAD_ARTIFACT_BYTES) {
      await file.close();
      return null;
    }
    return { record, file, size: stats.size };
  } catch {
    await file?.close().catch(() => {});
    return null;
  }
}

export {
  MAX_DOWNLOAD_INLINE_BYTES,
  MAX_DOWNLOAD_ARTIFACT_BYTES,
  MAX_FETCHED_RESOURCE_BYTES,
  DOWNLOAD_ROOT,
  sanitizeFilename,
  guessMimeTypeFromName,
  clearTabDownloads,
  clearSessionDownloads,
  cleanupExpiredDownloads,
  attachDownloadListener,
  attachNavigationResponseTracker,
  readInlinePdfResponse,
  clickWithDownloadGuard,
  captureFetchedResource,
  downloadEventOccurredSince,
  getDownloadsList,
  openDownloadContent,
};
