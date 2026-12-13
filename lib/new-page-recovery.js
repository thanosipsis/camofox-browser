import { acquirePageLease, releasePageLease, setLeasedPage } from './page-lease.js';

export async function createPageWithSessionRecovery({
  userId,
  session,
  trace = false,
  timeoutMs,
  withTimeout,
  isTimeoutError,
  isDeadContextError,
  currentSession,
  destroySession,
  getSession,
  reservePage = acquirePageLease,
  isSessionResponsive = session => probeSession(session, withTimeout, timeoutMs),
  log,
}) {
  const create = async (targetSession, label) => {
    const lease = await reservePage(targetSession);
    let pending;
    try {
      pending = targetSession.context.newPage();
      const page = setLeasedPage(lease, await withTimeout(pending, timeoutMs, label));
      return { session: targetSession, page, lease };
    } catch (error) {
      if (pending) {
        // The RPC can still create a page after its deadline. Keep its slot
        // occupied until the late page is closed or the RPC rejects.
        pending.then(async page => {
          setLeasedPage(lease, page);
          await page.close();
        }).catch(() => {}).finally(() => releasePageLease(targetSession, lease));
      } else {
        releasePageLease(targetSession, lease);
      }
      throw error;
    }
  };
  try {
    return await create(session, 'new page');
  } catch (err) {
    if (!isTimeoutError(err) && !isDeadContextError(err)) throw err;

    if (isTimeoutError(err) && await isSessionResponsive(session)) {
      log('warn', 'new page timed out but session is responsive; preserving user session', {
        userId,
        error: err.message,
      });
      throw Object.assign(err, {
        code: 'new_page_timeout',
        statusCode: 503,
      });
    }

    log('warn', 'new page failed, recreating user session', {
      userId,
      error: err.message,
    });

    // Another request may already have replaced this session. Never tear down
    // a newer healthy context while recovering the one that failed.
    if (currentSession() === session) {
      await destroySession(userId, { reason: 'new_page_unresponsive' });
    }

    return create(await getSession(userId, { trace }), 'new page retry');
  }
}

async function probeSession(session, withTimeout, timeoutMs) {
  try {
    const pages = session.context.pages().filter(page => !page.isClosed());
    if (pages.length === 0) return false;
    const probes = pages.map(page =>
      withTimeout(page.evaluate(() => true), Math.min(timeoutMs, 1000), 'session liveness probe')
        .then(() => true, () => false)
    );
    return await Promise.any(probes).catch(() => false);
  } catch {
    return false;
  }
}
