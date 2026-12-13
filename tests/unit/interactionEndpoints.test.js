import crypto from 'crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { launchServer } from '../../lib/launcher.js';
import { loadConfig } from '../../lib/config.js';

// Endpoint-level contract for the low-level interaction routes.
//
// Every case here is rejected before any tab lookup, so the tests exercise the
// real Express wiring (auth, body parsing, validators, status codes) without
// launching a browser. The point is that bad client input surfaces as 400 --
// an unvalidated `new RegExp(urlPattern)` or a NaN delta used to reach the
// handler and come back as a 500.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_API_KEY = 'test-interaction-key-' + crypto.randomUUID();

let serverProcess = null;
let baseUrl = null;

async function waitForServer(port, maxRetries = 30) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Server failed to start on port ${port}`);
}

async function post(routePath, body, { auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TEST_API_KEY}`;
  const res = await fetch(`${baseUrl}${routePath}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  return { status: res.status, data };
}

const TAB = 'no-such-tab';
const UNKNOWN_USER = 'unknown-user-' + crypto.randomUUID();

beforeAll(async () => {
  const cfg = loadConfig();
  // Ask the OS for a free loopback port. A random service port may already
  // belong to another process, including on a different interface.
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  serverProcess = launchServer({
    pluginDir: path.join(__dirname, '../..'),
    port,
    env: { ...cfg.serverEnv, CAMOFOX_BIND_HOST: '127.0.0.1', CAMOFOX_API_KEY: TEST_API_KEY, DEBUG_RESPONSES: 'false' },
    log: { info: () => {}, error: () => {} },
  });
  baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(port);
}, 120000);

afterAll(async () => {
  if (!serverProcess) return;
  const proc = serverProcess;
  await new Promise((resolve) => {
    const killTimer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* already gone */ } resolve(); }, 5000);
    proc.on('close', () => { clearTimeout(killTimer); resolve(); });
    proc.kill('SIGTERM');
  });
  serverProcess = null;
}, 30000);

describe('POST /tabs/:tabId/wait', () => {
  test.each([
    [{ selector: '  ' }, /selector/i],
    [{ state: 'visible' }, /state/i],
    [{ selector: 'main', state: 'moving' }, /state/i],
    [{ timeout: 0 }, /timeout/i],
    [{ timeout: 60001 }, /timeout/i],
  ])('rejects invalid wait options %p before looking up the tab', async (body, expected) => {
    const { status, data } = await post(`/tabs/${TAB}/wait`, { userId: UNKNOWN_USER, ...body });
    expect(status).toBe(400);
    expect(data.error).toMatch(expected);
  });

  test('returns 404 for an unknown tab with valid options', async () => {
    const { status } = await post(`/tabs/${TAB}/wait`, { userId: UNKNOWN_USER, selector: 'main', state: 'attached' });
    expect(status).toBe(404);
  });
});

describe('POST /tabs/:tabId/navigate', () => {
  test('rejects a non-boolean deferRefs before looking up the tab', async () => {
    const { status, data } = await post(`/tabs/${TAB}/navigate`, {
      userId: UNKNOWN_USER, url: 'https://example.test/', deferRefs: 'true',
    });
    expect(status).toBe(400);
    expect(data.error).toMatch(/deferRefs/i);
  });
});

describe('POST /tabs/:tabId/mouse-wheel', () => {
  test('requires userId', async () => {
    const { status, data } = await post(`/tabs/${TAB}/mouse-wheel`, { deltaY: 500 });
    expect(status).toBe(400);
    expect(data.error).toMatch(/userId required/i);
  });

  test.each([
    ['both deltas zero', { deltaX: 0, deltaY: 0 }, /non-zero/i],
    ['no deltas at all', {}, /non-zero/i],
    ['non-numeric deltaY', { deltaY: '500' }, /finite number/i],
    ['NaN deltaY', { deltaY: null, deltaX: 'NaN' }, /finite number/i],
    ['delta out of range', { deltaY: 1e9 }, /out of range/i],
    ['x without y', { deltaY: 100, x: 10 }, /provided together/i],
    ['negative coordinate', { deltaY: 100, x: -5, y: 10 }, /out of range/i],
    ['non-string ref', { deltaY: 100, ref: 7 }, /non-empty string/i],
  ])('rejects %s with 400', async (_label, body, expected) => {
    const { status, data } = await post(`/tabs/${TAB}/mouse-wheel`, { userId: UNKNOWN_USER, ...body });
    expect(status).toBe(400);
    expect(data.error).toMatch(expected);
  });

  test('returns 404 for an unknown tab once input is valid', async () => {
    const { status } = await post(`/tabs/${TAB}/mouse-wheel`, { userId: UNKNOWN_USER, deltaY: 500 });
    expect(status).toBe(404);
  });
});

describe('POST /tabs/:tabId/init-script', () => {
  test('requires a bearer token', async () => {
    const { status } = await post(`/tabs/${TAB}/init-script`, { userId: UNKNOWN_USER, script: 'void 0' }, { auth: false });
    expect(status).toBe(403);
  });

  test('requires userId', async () => {
    const { status, data } = await post(`/tabs/${TAB}/init-script`, { script: 'void 0' });
    expect(status).toBe(400);
    expect(data.error).toMatch(/userId required/i);
  });

  test.each([
    ['a missing script', {}],
    ['an empty script', { script: '   ' }],
    ['a non-string script', { script: { toString: 1 } }],
  ])('rejects %s with 400', async (_label, body) => {
    const { status, data } = await post(`/tabs/${TAB}/init-script`, { userId: UNKNOWN_USER, ...body });
    expect(status).toBe(400);
    expect(data.error).toMatch(/script/i);
  });

  test('returns 404 for an unknown tab once input is valid', async () => {
    const { status } = await post(`/tabs/${TAB}/init-script`, { userId: UNKNOWN_USER, script: 'window.__x = 1;' });
    expect(status).toBe(404);
  });
});

describe('POST /tabs/:tabId/click snapshot preconditions', () => {
  const snapshotId = crypto.randomUUID();

  test.each([
    { ref: 'e1', expected_snapshot_id: 'bad-id' },
    { selector: 'button', expected_snapshot_id: snapshotId },
    { ref: 'e1', coordinates: { x: 10, y: 20 }, expected_snapshot_id: snapshotId },
  ])('rejects an invalid snapshot binding before tab lookup %j', async params => {
    const { status, data } = await post(`/tabs/${TAB}/click`, { userId: UNKNOWN_USER, ...params });
    expect(status).toBe(400);
    expect(data.error).toMatch(/expected_snapshot_id/);
  });
});

test.each([
  { expected_snapshot_id: crypto.randomUUID() },
  { expected_form_method: 'post' },
  { expected_form_id: 'cart' },
  { expected_accessible_name: 'Checkout' },
  { expected_role: 'button' },
  { activation: 'keyboard' },
  { expectedVisible: '#receipt' },
])('legacy clicks refuse unsupported preconditions %j', async guards => {
  const { status, data } = await post('/act', {
    userId: UNKNOWN_USER, targetId: TAB, kind: 'click', ref: 'e1', ...guards,
  });
  expect(status).toBe(400);
  expect(data.error).toContain('/tabs/:tabId/click');
});
