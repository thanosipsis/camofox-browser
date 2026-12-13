import { INTERACTIVE_ROLES } from './interactive-roles.js';

// Date pickers and calendars can contribute hundreds of irrelevant cells.
export const SKIP_PATTERNS = [
  /datepicker/i, /date.?picker/i, /calendar/i, /^date$/i,
];

export function normalizedAccessibleName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

// Each invocation handles a single frame so nth matches Playwright's locator.
export function addSnapshotRefs(yaml, refs, maxNodes, { frame, annotate, legacy = false }) {
  const seenCounts = new Map();
  const lines = yaml.split('\n');
  for (let i = 0; i < lines.length && refs.size < maxNodes; i++) {
    const match = lines[i].match(/^(\s*-\s+)(\w+)(\s+"(?:[^"\\]|\\.)*")?(.*)$/);
    if (!match) continue;
    const [, prefix, role, nameMatch = '', suffix] = match;
    const normalizedRole = role.toLowerCase();
    if (!INTERACTIVE_ROLES.includes(normalizedRole)) continue;
    // Playwright JSON-quotes the label. Keep its spelling in the row and use
    // the decoded name for exact role lookup and duplicate counting.
    if (!nameMatch && /^\s+"/.test(suffix)) continue;
    let name;
    try { name = nameMatch ? JSON.parse(nameMatch) : ''; } catch { continue; }
    if (SKIP_PATTERNS.some(p => p.test(name))) continue;

    const key = `${normalizedRole}:${name}`;
    const nth = seenCounts.get(key) || 0;
    seenCounts.set(key, nth + 1);

    const ref = `e${refs.size + 1}`;
    refs.set(ref, { role: normalizedRole, name, nth, ...frame });
    if (annotate) {
      lines[i] = legacy
        ? `${prefix}${role} [${ref}]${nameMatch}${suffix}`
        : `${prefix}${role}${nameMatch} [${ref}]${suffix}`;
    }
  }
  return annotate ? lines.join('\n') : yaml;
}
