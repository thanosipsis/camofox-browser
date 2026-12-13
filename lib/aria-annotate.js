import { INTERACTIVE_ROLES } from './interactive-roles.js';

// Date pickers and calendars can contribute hundreds of irrelevant cells.
export const SKIP_PATTERNS = [
  /datepicker/i, /date.?picker/i, /calendar/i, /^date$/i,
];

export function normalizedAccessibleName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

// Playwright may single-quote the entire YAML key (role, label and flags).
// Inside that key the label is still JSON-encoded, except for /.../ labels.
const ROLE = `(?:${INTERACTIVE_ROLES.join('|')})`;
const LABEL = String.raw`(?:"(?:[^"\\]|\\.)*"|/[^/]*/)`;
const CONTROL = new RegExp(
  String.raw`^([ \t]*-[ \t]+)('?)(${ROLE})([ \t]+${LABEL})?(?:[ \t]+\[[a-z]+(?:=[^'\]\r\n]+)?\])*\2(?=:[ \t]|:$|$)`, 'i',
);

// Capture the text preceding an inserted ref for removal in changed views.
// In legacy snapshots the ref comes before the label.
export const SNAPSHOT_REF = new RegExp(
  String.raw`^([ \t]*-[ \t]+'?${ROLE}(?:[ \t]+${LABEL})?)[ \t]+\[(e\d+)\](?=[ \t':]|$)`, 'i',
);

function parseControl(line) {
  const match = CONTROL.exec(line);
  if (!match) return;
  const [, prefix, quote, role, raw = ''] = match;
  if (quote && !/^(?:[^']|'')*$/.test(raw)) return;
  const label = quote ? raw.trimStart().replaceAll("''", "'") : raw.trimStart();
  let name = label;
  if (label.startsWith('"')) {
    try { name = JSON.parse(label); } catch { return; }
  }
  const roleEnd = prefix.length + quote.length + role.length;
  return { role: role.toLowerCase(), name, roleEnd, labelEnd: roleEnd + raw.length };
}

export function hasInteractiveRow(yaml) {
  return yaml.split('\n').some(parseControl);
}

// Each invocation handles a single frame so nth matches Playwright's locator.
export function addSnapshotRefs(yaml, refs, maxNodes, { frame, annotate, legacy = false }) {
  const seenCounts = new Map();
  const lines = yaml.split('\n');
  for (let i = 0; i < lines.length && refs.size < maxNodes; i++) {
    const control = parseControl(lines[i]);
    if (!control) continue;
    const { role, name, roleEnd, labelEnd } = control;
    if (SKIP_PATTERNS.some(p => p.test(name))) continue;

    const key = `${role}:${name}`;
    const nth = seenCounts.get(key) || 0;
    seenCounts.set(key, nth + 1);

    const ref = `e${refs.size + 1}`;
    refs.set(ref, { role, name, nth, ...frame });
    if (annotate) {
      const at = legacy ? roleEnd : labelEnd;
      lines[i] = `${lines[i].slice(0, at)} [${ref}]${lines[i].slice(at)}`;
    }
  }
  return annotate ? lines.join('\n') : yaml;
}
