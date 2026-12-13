# Replay a read-only target plan

Use `resolveTargetPlan` to look up several exact accessible names and roles in one fresh CamoFox snapshot. Keep the plan to replay later on a fresh observation of the same origin. The result carries the new `snapshotId` and matched role/name descriptors. Each name was supplied in the plan. The helper requests `mode=changed` without a baseline to read the complete text and refs while skipping form and table inspection. Use a default snapshot if you also need form ownership or table IDs. The function returns no element refs, field values, or snapshot text.

```js
import { resolveTargetPlan } from './read-only-target-plan.mjs';

// Use a CamoFox server you can already access and a tab you already own.
const request = async ({ method, path, body }) => {
  const response = await fetch(new URL(path, 'http://127.0.0.1:9377'), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) throw new Error(`CamoFox returned HTTP ${response.status}`);
  return response.json();
};
const plan = {
  request,
  userId: 'example-user',
  tabId: 'your-existing-tab-id',
  origin: 'https://example.org',
  // Use the exact roles and accessible names on your page.
  targets: [
    { role: 'link', name: 'Documentation' },
    { role: 'button', name: 'Search' },
  ],
  wait: { selector: 'main', state: 'visible', timeout: 1500 },
};

const observation = await resolveTargetPlan(plan);
// Later, call resolveTargetPlan(plan) again for fresh descriptors and ID.
```

Omit `wait` to issue only the snapshot request. The optional wait checks a selector state without dismissing consent. It runs before the capture, and the capture URL must match the exact configured origin. The plan permits 16 targets, a snapshot of up to 32,000 characters, and a wait of up to five seconds. Use literal names and unscoped snapshots. Ambiguity, a disabled target, unsupported snapshot rows, an incomplete capture, or a changed origin fails the whole batch. Frame targets are rejected because the snapshot does not attest to their origin. A result describes a single observation. Resolve a fresh plan after a page change.
