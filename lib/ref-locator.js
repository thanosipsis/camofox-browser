const navigationRevisions = new WeakMap();

function revisionsFor(page) {
  let revisions = navigationRevisions.get(page);
  if (!revisions) {
    revisions = { page: 0, frames: new WeakMap() };
    navigationRevisions.set(page, revisions);
    page.on?.('framenavigated', (frame) => {
      revisions.page++;
      revisions.frames.set(frame, (revisions.frames.get(frame) ?? 0) + 1);
    });
    page.on?.('frameattached', () => { revisions.page++; });
    page.on?.('framedetached', () => { revisions.page++; });
  }
  return revisions;
}

export function getPageRevision(page) {
  return revisionsFor(page).page;
}

export function getFrameRevision(page, frame) {
  return revisionsFor(page).frames.get(frame) ?? 0;
}

export function isCurrentRef(page, info) {
  if (!info) return false;
  const { frame, frameRevision, frameUrl } = info;
  if (frame && (frame.isDetached() || frame.page() !== page || frame.url() !== frameUrl)) return false;
  return frameRevision === undefined || getFrameRevision(page, frame ?? page.mainFrame()) === frameRevision;
}

export function refLocator(page, info, { strict = false } = {}) {
  if (!isCurrentRef(page, info)) return null;
  const { role, name, nth, frame } = info;
  const locator = (frame ?? page).getByRole(role, { name, exact: true });
  return strict ? locator : locator.nth(nth);
}

export function isSameUniqueRef(ref, previousRefs, currentRefs) {
  const previous = previousRefs.get(ref);
  const current = currentRefs.get(ref);
  if (!previous || !current || previous.role !== current.role || previous.name !== current.name
    || previous.nth !== 0 || current.nth !== 0
    || previous.frame !== current.frame || previous.frameUrl !== current.frameUrl
    || previous.frameRevision !== current.frameRevision) return false;

  const name = current.name.replace(/\s+/g, ' ').trim();
  const matches = (info) => info.frame === current.frame && info.role === current.role
    && info.name.replace(/\s+/g, ' ').trim() === name;
  return [previousRefs, currentRefs].every((refs) => {
    for (const [candidateRef, info] of refs) {
      if (candidateRef !== ref && matches(info)) return false;
    }
    return true;
  });
}
