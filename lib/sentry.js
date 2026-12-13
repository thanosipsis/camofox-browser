import { diagnosticError, diagnosticFields, diagnosticRequest } from './diagnostics.js';

// Optional Sentry integration. This module must be safe when @sentry/node is
// not installed or SENTRY_DSN is unset; error reporting should never prevent the
// browser server from starting.

let sentry = null;
let initPromise = null;
let enabled = false;

function eventDetails(context) {
  const { method, route, reqId } = diagnosticFields(context);
  const type = ['uncaughtException', 'unhandledRejection'].includes(context.type) ? context.type : undefined;
  return { method, route, reqId, type };
}

export function initSentry(config = {}) {
  const dsn = config.sentryDsn || config.SENTRY_DSN || process.env.SENTRY_DSN || '';
  if (!dsn) return;

  enabled = true;
  initPromise = import('@sentry/node')
    .then((mod) => {
      sentry = mod;
      sentry.init({
        dsn,
        environment: config.nodeEnv || process.env.NODE_ENV || 'development',
        release: config.version ? `camofox-browser@${config.version}` : undefined,
        defaultIntegrations: false,
        sendDefaultPii: false,
        beforeSend: ({ event_id, timestamp, environment, release, level, exception, fingerprint, extra }) => ({
          event_id, timestamp, environment, release, level, exception, fingerprint, extra: eventDetails(extra || {}),
        }),
      });
    })
    .catch(() => {
      enabled = false;
      sentry = null;
    });
}

export function captureException(error, context = {}) {
  if (!enabled || !error) return;
  if (!sentry) {
    initPromise?.then(() => captureException(error, context)).catch(() => {});
    return;
  }

  try {
    const category = diagnosticError(error);
    const extra = eventDetails(context);
    sentry.captureEvent({
      level: 'error',
      exception: { values: [{ type: 'CamofoxError', value: category }] },
      fingerprint: [extra.type || extra.route || 'server', category],
      extra,
    });
  } catch {}
}

export function setupExpressErrorHandler(app) {
  if (!app) return;
  app.use((err, req, res, next) => {
    captureException(err, diagnosticRequest(req));
    next(err);
  });
}

export async function flush(timeoutMs = 2000) {
  if (!enabled) return false;
  try {
    if (initPromise) await initPromise;
    if (!sentry?.flush) return false;
    return await sentry.flush(timeoutMs);
  } catch {
    return false;
  }
}
