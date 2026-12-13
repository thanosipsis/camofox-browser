import { createHmac, randomBytes } from 'node:crypto';
import { classifyError } from './request-utils.js';

const identifierKey = randomBytes(32);
const identifiers = new Set([
  'userId', 'sessionId', 'sessionKey', 'listItemId', 'recycledFromGroup',
  'proxySession', 'tabId', 'recycledTabId', 'downloadId', 'machineId',
]);
const urls = new Set(['url', 'frameUrl', 'proxy', 'proxyServer']);
const labels = new Set([
  'action', 'display', 'engine', 'hostOS', 'interactiveMode', 'lang',
  'method', 'mode', 'nodeVersion', 'plugin', 'proxyMode', 'reason',
  'resultType', 'signal', 'source', 'via',
]);

export function diagnosticId(value) {
  if (!['string', 'number'].includes(typeof value) || value === '') return null;
  return createHmac('sha256', identifierKey).update(String(value)).digest('hex').slice(0, 16);
}

export function diagnosticError(error) {
  const message = typeof error === 'string' ? error : error?.message;
  if (message === 'aria_snapshot_timeout') return 'aria_snapshot_timeout';
  return classifyError({ message: typeof message === 'string' ? message : '', code: error?.code, name: error?.name });
}

export function diagnosticRequest(req) {
  return {
    reqId: req?.reqId,
    method: req?.method,
    route: typeof req?.route?.path === 'string' ? req.route.path : '[unmatched]',
  };
}

function originId(value) {
  try {
    const { origin } = new URL(value);
    return origin === 'null' ? null : diagnosticId(origin);
  } catch {
    return null;
  }
}

export function diagnosticFields(fields) {
  const safe = {};
  for (const [key, value] of Object.entries(fields)) {
    if (identifiers.has(key)) {
      safe[key] = diagnosticId(value);
    } else if (urls.has(key)) {
      if (typeof value === 'string') safe[`${key}OriginId`] = originId(value);
    } else if (key === 'error' || key === 'failure') {
      if (value) safe[key] = diagnosticError(value);
    } else if (key === 'reqId' && typeof value === 'string' && /^[a-f0-9]{8}$/.test(value)) {
      safe[key] = value;
    } else if (key === 'route' && typeof value === 'string' && /^(?:\/[\w:/.-]*|\[unmatched\])$/.test(value)) {
      safe[key] = value;
    } else if (labels.has(key) && typeof value === 'string' && /^[\w .:-]{1,96}$/.test(value)) {
      safe[key] = value;
    } else if (typeof value === 'boolean' || Number.isFinite(value)) {
      safe[key] = value;
    }
  }
  return safe;
}
