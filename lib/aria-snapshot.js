import { addSnapshotRefs } from './aria-annotate.js';
import { INTERACTIVE_ROLES } from './interactive-roles.js';
import { getFrameRevision } from './ref-locator.js';

// Iframe support: URL patterns to SKIP (tracking, analytics, pixels)
const IFRAME_SKIP_PATTERNS = [
  /web-pixel/i, /analytics/i, /tracking/i, /gtm/i, /facebook/i,
  /doubleclick/i, /google.*tag/i, /hotjar/i, /segment/i, /sentry/i,
  /recaptcha/i, /gstatic/i, /app-bridge/i, /extensions\.shopifycdn/i,
  // Bot-detection / anti-automation frames. These are short-lived and frequently
  // DETACH mid-ariaSnapshot, which hangs buildRefs until the handler timeout (30s)
  // and surfaces as a spurious 500 on the click/snapshot that triggered the rebuild.
  // e.g. LinkedIn injects PerimeterX (px-iframe-*/px-captcha) on authenticated
  // actions such as the connection-invite modal, so skipping these is required for
  // those write flows to work.
  /px-iframe/i, /px-captcha/i, /perimeterx/i, /\bcaptcha\b/i, /hcaptcha/i,
  /arkose/i, /funcaptcha/i, /datadome/i,
];
const MAX_IFRAMES_TO_PROCESS = 8;
const IFRAME_SNAPSHOT_TIMEOUT_MS = 3000;

const MAX_SNAPSHOT_NODES = 500;
const REFRESH_READY_TIMEOUT_MS = 2500;
const INTERACTIVE_FRAME_ROW = new RegExp(`^\\s*-\\s+(?:${INTERACTIVE_ROLES.join('|')})`, 'im');

export const emptyAriaCapture = () => ({ refs: new Map(), snapshot: null });

async function readAriaSnapshot(page, { deadline, settleMs, collectRefs, includeSnapshot, legacy, log }) {
  try {
    await page.waitForLoadState('domcontentloaded', {
      timeout: Math.min(REFRESH_READY_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
    });
    if (settleMs > 0 && Date.now() < deadline) await page.waitForTimeout(settleMs);
  } catch (err) {
    log('warn', 'page ready failed', { error: err.message });
  }

  let remaining = deadline - Date.now();
  if (remaining < 2000) return emptyAriaCapture();
  const mainFrame = page.mainFrame();
  const frameRevision = getFrameRevision(page, mainFrame);
  let mainYaml;
  try {
    mainYaml = await page.locator('body').ariaSnapshot({ timeout: Math.min(remaining - 1000, 5000) });
  } catch (err) {
    remaining = deadline - Date.now();
    if (!collectRefs || remaining < 2000) throw err;
    log('warn', 'ariaSnapshot failed, retrying');
    mainYaml = await page.locator('body').ariaSnapshot({ timeout: Math.min(remaining - 500, 5000) });
  }

  if (typeof mainYaml !== 'string') return emptyAriaCapture();
  if (!mainYaml.trim()) mainYaml = '';

  const refs = new Map();
  const mainSnapshot = collectRefs
    ? addSnapshotRefs(mainYaml, refs, MAX_SNAPSHOT_NODES, {
      frame: { frameRevision }, annotate: includeSnapshot, legacy,
    })
    : mainYaml;
  const parts = includeSnapshot && mainSnapshot ? [mainSnapshot] : [];

  let framesProcessed = 0;
  for (const frame of page.frames()) {
    remaining = deadline - Date.now();
    if (framesProcessed >= MAX_IFRAMES_TO_PROCESS || remaining <= 0) break;
    if (!includeSnapshot && (refs.size >= MAX_SNAPSHOT_NODES || remaining <= 2000)) break;
    if (frame === mainFrame) continue;

    const frameUrl = frame.url();
    const frameName = frame.name();
    if (IFRAME_SKIP_PATTERNS.some(p => p.test(frameUrl) || p.test(frameName))) continue;
    if (!frameUrl || frameUrl === 'about:blank' || frameUrl === 'about:srcdoc') continue;

    const childRevision = getFrameRevision(page, frame);
    let frameYaml;
    try {
      frameYaml = await frame.locator('body').ariaSnapshot({
        timeout: Math.min(IFRAME_SNAPSHOT_TIMEOUT_MS, remaining),
      });
    } catch (err) {
      log('debug', 'ariaSnapshot: iframe capture failed', { frameName, error: err.message?.slice(0, 80) });
      continue;
    }
    if (!frameYaml || frameYaml.trim().length < 10 || !INTERACTIVE_FRAME_ROW.test(frameYaml)) continue;
    if (frame.isDetached?.() || frame.url() !== frameUrl || getFrameRevision(page, frame) !== childRevision) continue;

    framesProcessed++;
    if (collectRefs) {
      frameYaml = addSnapshotRefs(frameYaml, refs, MAX_SNAPSHOT_NODES, {
        frame: { frame, frameUrl, frameRevision: childRevision },
        annotate: includeSnapshot,
        legacy,
      });
    }
    if (includeSnapshot) {
      let label = frameName || '';
      if (!label) {
        try { label = new URL(frameUrl).hostname; } catch { label = 'iframe'; }
      }
      label = label.replace(/card-fields-/, '').replace(/-[a-z0-9]{10,}$/, '');
      parts.push(`- iframe ${JSON.stringify(label)}:\n${frameYaml.split('\n').map(line => '  ' + line).join('\n')}`);
    }
  }

  if (Date.now() >= deadline || page.isClosed() || getFrameRevision(page, mainFrame) !== frameRevision) {
    return emptyAriaCapture();
  }
  return { refs, snapshot: includeSnapshot ? parts.join('\n') : null };
}

export async function captureAriaSnapshot(page, {
  timeoutMs,
  settleMs = 0,
  collectRefs = true,
  includeSnapshot = true,
  legacy = false,
  log,
}) {
  if (!page || page.isClosed()) return emptyAriaCapture();

  const deadline = Date.now() + timeoutMs;
  let timer;
  try {
    return await Promise.race([
      readAriaSnapshot(page, { deadline, settleMs, collectRefs, includeSnapshot, legacy, log }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('aria_snapshot_timeout')), timeoutMs);
      }),
    ]);
  } catch (err) {
    log('warn', 'ariaSnapshot capture failed', { error: err.message });
    return emptyAriaCapture();
  } finally {
    clearTimeout(timer);
  }
}
