import { getFrameRevision, refLocator } from './ref-locator.js';

const actionableRoles = new Set(['link', 'button', 'combobox']);
const candidateSelector = 'a, button, [role="link"], [role="button"], [role="combobox"]';
const roleAndName = (role, name) => `${role}:${name.replace(/\s+/g, ' ').trim()}`;

function readCandidates(nodes, includeLabel) {
  return nodes.map((element) => {
    const tag = element.tagName.toLowerCase();
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    const visible = rect.width > 0 && rect.height > 0
      && rect.bottom > 0 && rect.right > 0
      && rect.top < window.innerHeight && rect.left < window.innerWidth
      && style.visibility !== 'hidden' && style.display !== 'none';
    if (!visible && !includeLabel) return null;

    const anchor = element instanceof HTMLAnchorElement ? element : null;
    const metadata = {
      tag,
      href: anchor?.href || '',
      disabled: element.matches(':disabled,[aria-disabled="true"]'),
      inForm: Boolean('form' in element ? element.form : element.closest('form')),
      download: Boolean(anchor?.hasAttribute('download')),
      visible,
    };
    if (!includeLabel) return metadata;

    const explicitRole = element.getAttribute('role')?.toLowerCase();
    const role = explicitRole === 'link' || explicitRole === 'button' || explicitRole === 'combobox'
      ? explicitRole
      : tag === 'a' ? 'link' : tag === 'button' ? 'button' : '';
    if (!role) return null;
    // Only Playwright can reliably resolve the referenced label (including
    // hidden text and nested images). Never pair a guessed label with a URL.
    if (element.getAttribute('aria-labelledby')?.trim()) return { role, needsLookup: true };
    const label = element.getAttribute('aria-label') || element.innerText
      || element.getAttribute('title') || element.querySelector('img[alt]')?.getAttribute('alt')
      || element.textContent || '';
    return { ...metadata, role, label };
  });
}

export async function actionablesForRefs(page, refs, limit, deadline) {
  const mainFrame = page.mainFrame();
  const revision = getFrameRevision(page, mainFrame);
  const refsByRoleAndName = new Map();
  for (const [ref, info] of refs) {
    if (info.frame || !actionableRoles.has(info.role)) continue;
    if (info.frameRevision !== undefined && info.frameRevision !== revision) continue;
    const key = roleAndName(info.role, info.name);
    const group = refsByRoleAndName.get(key) || [];
    group.push({ ref, info });
    refsByRoleAndName.set(key, group);
  }
  if (refsByRoleAndName.size === 0) return [];

  // Retain offscreen matches until after pairing. Filtering first shifts the
  // correspondence between a visible duplicate and its original AX ordinal.
  const elements = await page.locator(candidateSelector).evaluateAll(readCandidates, true).catch(() => []);
  const candidateCounts = new Map();
  const lookupRoles = new Set();
  for (const element of elements) {
    if (!element) continue;
    if (element.needsLookup) {
      lookupRoles.add(element.role);
      continue;
    }
    const key = roleAndName(element.role, element.label);
    candidateCounts.set(key, (candidateCounts.get(key) ?? 0) + 1);
  }

  const actionables = [];
  const resolvedKeys = new Set();
  for (const element of elements) {
    if (actionables.length >= limit) break;
    if (!element?.visible) continue;
    const { role, label, ...metadata } = element;
    const key = roleAndName(role, label);
    const group = refsByRoleAndName.get(key);
    if (group?.length !== 1 || candidateCounts.get(key) !== 1) continue;
    const [{ ref, info }] = group;
    actionables.push({ ref, label: info.name, role, ...metadata });
    resolvedKeys.add(key);
  }

  const recoverUnmatched = actionables.length < 8;
  for (const [key, group] of refsByRoleAndName) {
    if (actionables.length >= limit || performance.now() >= deadline) break;
    if (resolvedKeys.has(key)) continue;
    if (!recoverUnmatched && !lookupRoles.has(group[0].info.role)
      && group.length < 2 && (candidateCounts.get(key) ?? 0) < 2) continue;
    // Query the complete, exact ARIA match set once per duplicate name.
    // Invisible nodes stay in the array as null so nth still identifies the
    // same element that a follow-up ref interaction resolves.
    const locator = refLocator(page, group[0].info, { strict: true });
    const matches = await locator?.evaluateAll(readCandidates, false).catch(() => []);
    for (const { ref, info } of group) {
      if (actionables.length >= limit) break;
      const metadata = matches?.[info.nth];
      if (metadata) actionables.push({ ref, label: info.name, role: info.role, ...metadata });
    }
  }
  return getFrameRevision(page, mainFrame) === revision ? actionables : [];
}
