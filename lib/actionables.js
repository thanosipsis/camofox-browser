import { getFrameRevision, refLocator } from './ref-locator.js';

const actionableRoles = new Set(['link', 'button', 'combobox']);
const candidateSelector = 'a, button, [role="link"], [role="button"], [role="combobox"]';
const roleAndName = (role, name) => `${role}:${name.replace(/\s+/g, ' ').trim()}`;

function readCandidates(nodes, includeLabel) {
  return nodes.map((element) => {
    // A visually rendered, aria-hidden twin has no ref and cannot supply
    // the URL of a control whose accessible name requires an exact lookup.
    if (includeLabel && element.closest('[aria-hidden="true" i]')) return null;
    const tag = element.tagName.toLowerCase();
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    if (!rect.width || !rect.height || style.visibility === 'hidden' || style.display === 'none') return null;
    const visible = rect.bottom > 0 && rect.right > 0
      && rect.top < window.innerHeight && rect.left < window.innerWidth;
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
  const ordered = [];
  for (const [ref, info] of refs) {
    if (info.frame || !actionableRoles.has(info.role)) continue;
    if (info.frameRevision !== undefined && info.frameRevision !== revision) continue;
    const key = roleAndName(info.role, info.name);
    const group = refsByRoleAndName.get(key) || { refs: 0, candidates: 0 };
    group.refs++;
    refsByRoleAndName.set(key, group);
    ordered.push({ ref, info, group });
  }
  if (refsByRoleAndName.size === 0) return [];

  // Retain offscreen matches until after pairing. Filtering first shifts the
  // correspondence between a visible duplicate and its original AX ordinal.
  const elements = await page.locator(candidateSelector).evaluateAll(readCandidates, true).catch(() => []);
  const lookupRoles = new Set();
  for (const element of elements) {
    if (!element) continue;
    if (element.needsLookup) {
      lookupRoles.add(element.role);
      continue;
    }
    const { role, label, ...metadata } = element;
    const group = refsByRoleAndName.get(roleAndName(role, label));
    if (!group) continue;
    group.candidates++;
    group.metadata = metadata;
  }

  // Apply the limit in snapshot order so later bulk results cannot crowd
  // out an earlier control that needs an exact accessible-name lookup.
  const actionables = [];
  const recoverUnmatched = ordered.filter(({ group }) =>
    group.refs === 1 && group.candidates === 1 && group.metadata.visible).length < 8;
  for (const { ref, info, group } of ordered) {
    if (actionables.length >= limit) break;
    let metadata;
    if (group.refs === 1 && group.candidates === 1) {
      metadata = group.metadata;
    } else {
      if (!recoverUnmatched && !lookupRoles.has(info.role) && group.refs === 1 && !group.candidates) continue;
      // One exact query per group. Retain nulls so offscreen duplicates
      // occupy the same ordinals as in a follow-up ref interaction.
      if (!group.matches) {
        if (performance.now() >= deadline) continue;
        const locator = refLocator(page, info, { strict: true });
        group.matches = await locator?.evaluateAll(readCandidates, false).catch(() => []) ?? [];
      }
      metadata = group.matches[info.nth];
    }
    if (metadata?.visible) actionables.push({ ref, label: info.name, role: info.role, ...metadata });
  }
  return getFrameRevision(page, mainFrame) === revision ? actionables : [];
}
