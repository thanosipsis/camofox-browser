import { snapshotRowKey } from '../lib/aria-annotate.js';
import { INTERACTIVE_ROLES } from '../lib/interactive-roles.js';

const MAX_TARGETS = 16;
const MAX_SNAPSHOT_CHARS = 32_000;
const MAX_WAIT_MS = 5_000;
const STATES = ['attached', 'detached', 'visible', 'hidden'];
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ROW = /^([a-z][a-z0-9-]*)(?: ("(?:[^"\\]|\\.)*"|\/(?:[^\r\n]*\/)?))?((?: \[[^\]\r\n]+\])*)(?::(?: .*)?)?$/;

function webOrigin(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch {
    return null;
  }
  return null;
}

function key(role, name) {
  return JSON.stringify([role, name]);
}

function resolveRows(snapshot, targets) {
  const byKey = new Map(targets.map(({ role, name }) => [key(role, name), []]));
  const roles = new Set(targets.map(({ role }) => role));
  const ancestors = [];
  const refs = new Set();
  for (const line of snapshot.snapshot.split('\n')) {
    if (!line.trim()) continue;
    const row = /^( *)- (.+)$/.exec(snapshotRowKey(line));
    if (!row) throw new Error('Unexpected snapshot row');
    const depth = row[1].length;
    const entry = /^'((?:[^']|'')+)'(?=:\s|:$|$)/.exec(row[2])?.[1]?.replaceAll("''", "'") ?? row[2];
    const node = ROW.exec(entry);
    while (ancestors.length && ancestors.at(-1).depth >= depth) ancestors.pop();
    if (!node) {
      if (/^\/[a-z-]+:/.test(entry)) continue;
      throw new Error('Unrecognized row in snapshot');
    }
    const [, role, quoted, flags] = node;
    const ref = / \[(e[1-9]\d*)\]/.exec(flags)?.[1];
    if (ref && refs.has(ref)) throw new Error('Duplicate snapshot reference');
    if (ref) refs.add(ref);

    const disabled = flags.includes(' [disabled]') || flags.includes(' [disabled=true]') || ancestors.at(-1)?.disabled;
    const inFrame = role === 'iframe' || ancestors.at(-1)?.inFrame;
    ancestors.push({ depth, disabled, inFrame });
    if (!roles.has(role) || !quoted) continue;
    const name = quoted.startsWith('/') ? quoted : JSON.parse(quoted);
    byKey.get(key(role, name))?.push({ role, name, disabled, inFrame, ref });
  }
  if (refs.size !== snapshot.refsCount) throw new Error('Incomplete snapshot references');
  return targets.map(({ role, name }) => {
    const matches = byKey.get(key(role, name));
    if (matches.length !== 1) throw new Error('A target is missing or ambiguous');
    const [match] = matches;
    if (!match.ref || match.disabled || match.inFrame) throw new Error('A target is unavailable or outside the main document');
    return { role: match.role, name: match.name };
  });
}

export async function resolveTargetPlan({ request, userId, tabId, origin, targets, wait }) {
  if (typeof request !== 'function' || ![userId, tabId].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('A request transport, userId and tabId are required');
  }
  if (!origin || webOrigin(origin) !== origin) throw new Error('An exact HTTP(S) origin is required');
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > MAX_TARGETS) throw new Error('Provide 1 to 16 targets');
  const plan = Array.from(targets, target => {
    if (!INTERACTIVE_ROLES.includes(target?.role) || typeof target.name !== 'string' || !target.name.trim() || target.name.length > 256) {
      throw new Error('Each target needs a supported role and a nonempty name of at most 256 characters');
    }
    return { role: target.role, name: target.name };
  });
  if (new Set(plan.map(({ role, name }) => key(role, name))).size !== plan.length) throw new Error('Duplicate planned target');

  const tabPath = `/tabs/${encodeURIComponent(tabId)}`;
  if (wait !== undefined) {
    const { selector, state = 'visible', timeout = MAX_WAIT_MS } = wait ?? {};
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 512 ||
        !STATES.includes(state) || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_WAIT_MS) {
      throw new Error('Invalid targeted wait');
    }
    const result = await request({
      method: 'POST', path: `${tabPath}/wait`, body: { userId, selector, state, timeout, dismissConsent: false },
    });
    if (result?.ok !== true || result.ready !== true) throw new Error('Targeted wait did not succeed');
  }

  // Without a baseline, changed returns full text and skips unused DOM structure.
  const params = new URLSearchParams({ userId, mode: 'changed', maxChars: MAX_SNAPSHOT_CHARS });
  const snapshot = await request({ method: 'GET', path: `${tabPath}/snapshot?${params}` });
  if (webOrigin(snapshot?.url) !== origin) throw new Error('Snapshot origin does not match the plan');
  if (snapshot.captureStatus !== 'available' || snapshot.snapshotKind !== 'full' ||
      typeof snapshot.snapshotId !== 'string' || !UUID.test(snapshot.snapshotId) ||
      snapshot.truncated !== false || snapshot.hasMore !== false || snapshot.nextOffset !== null ||
      typeof snapshot.snapshot !== 'string' || !snapshot.snapshot.trim() ||
      snapshot.snapshot.length !== snapshot.totalChars || snapshot.snapshot.length > MAX_SNAPSHOT_CHARS ||
      !Number.isInteger(snapshot.refsCount) || snapshot.refsCount < 1) {
    throw new Error('The plan requires a complete fresh snapshot');
  }
  return { snapshotId: snapshot.snapshotId, targets: resolveRows(snapshot, plan) };
}
