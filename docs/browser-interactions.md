# Browser interactions

## Read only what the next step needs

After an ordinary URL navigation, set `deferRefs: true` if your next call is a snapshot. This clears the old refs and skips the intermediate ref build. Omit it when you need refs immediately. For a known page state, POST to `/tabs/:id/wait` with a selector, an optional state (visible, hidden, attached or detached) and an integer timeout in milliseconds from 1 through 60000. The first match determines readiness. Check `ready` even on HTTP 200. Consent handling requires an explicit boolean opt-in.

A default snapshot still returns the accessibility tree. MCP now requests text by default. Set `includeScreenshot: true` for a PNG. Annotations also request a screenshot. Use these query options on GET `/tabs/:id/snapshot` or the corresponding tool arguments.

| Option | When to use it |
| --- | --- |
| `mode=compact` | Keep controls and essential context. |
| `scopeRef=e3` | Inspect one subtree using a ref from the preceding capture. |
| `maxChars=4000` | Page through contiguous text. Accepted range is 1–80000. |
| `offset=4000&snapshotId=…` | Use the prior response's nextOffset and snapshotId together to continue the frozen text. Keep any form and table `structure` from page one. Versioned continuations omit it. |
| `mode=changed` without a cursor | Get fresh full text and refs without collecting form or table metadata. Use the returned `snapshotId` for pagination. |
| `mode=changed&snapshotId=…` | Compare with the last capture. Check snapshotKind for full, delta or unchanged. |

Repeated buttons and links can be hard to tell apart. In compact mode, the server keeps short, differing text immediately before repeated controls in the same collection. Nearby text is a clue only. A guarded click still refuses ambiguous targets. Use a full snapshot when a description is long or separated from the control.

Offsets and totalChars count UTF-16 code units. Use the exact nextOffset returned by the server. A page can end one unit early to avoid splitting a character. A one-unit cap returns a whole two-unit character when needed. When scoping to a repeated label, a change to the referenced subtree can invalidate the scope.

Only the latest view is retained per tab. A stale cursor returns HTTP 409. Start a fresh snapshot and discard the previous cursor and refs. Older offset-only clients retain default full pagination. A new screenshot shows the live page even on a text continuation. Check `captureStatus` to distinguish unavailable data from an empty page. A projection retains the full interaction ref table. Compact, scoped and change views omit structure.

On actionables, set `includeInputs=false` if only controls are needed. If you request input details, the browser inspects small groups of exact matches. If the shared deadline or 100-input cap leaves eligible input refs uninspected, the response includes `inputsTruncated: true`. Its absence does not guarantee a complete list. Stale, missing or invisible controls can still be skipped. Sensitivity hints follow the native form owner, including controls outside the form. Absence of a hint does not establish that a field is safe to fill. The [read-only target plan](../examples/read-only-target-plan.md) resolves several exact targets in one observation.

Playwright can wrap a YAML key such as `'button "Open: Draft" [e1]'` in single quotes. A literal apostrophe inside that key appears twice. Read refs inside the key and use the decoded name for click preconditions. For a compact view, the first 1,024 characters of an alert dialog can include complete message rows. A long warning can fall outside that limit. Read a fresh full view before any consequential action.

Screenshot annotations are best effort. Match boxes by `refId`, since unavailable elements and lookups that exceed the remaining time can leave gaps. Coordinates are in CSS pixels relative to the main viewport. A screenshot and its annotations are separate observations of a live page. Recheck any target that moves or becomes ambiguous.

## Read a table in pages

Copy `structure.tables[].tableId` from the first page of a full snapshot. If the HTML ID is absent, `.`, `..` or malformed Unicode, the server assigns a positional ID such as `table-1`. Positions start at 1 in document order and include omitted tables. Call `camofox_table_rows` or GET `/tabs/:tabId/tables/:tableId/rows?userId=demo&offset=0&limit=25`. URL-encode the table ID as one path segment.

The server scans the first 10 tables in the main document. A preview shows up to 50 body rows. Row paging reads direct `tbody` rows and expands spans. Both views keep at most 20 columns, 20 header labels and 300 UTF-16 code units per cell or label. Paging cannot recover truncated columns or values. Header labels in `fields` follow document order. A grouped header can have a different number of labels than a body row, so check the header layout before pairing labels with cells. Nested table text and form control values are excluded from cell text.

The zero-based `offset` defaults to 0. The positive `limit` defaults to 200 and larger requests return at most 200 rows. Both arguments must be safe integers. In HTTP queries, provide each argument at most once using decimal digits only. Use `pagination.nextOffset` for the next page and stop when it is `null`. Every request reads the live page. Inserting or removing a table can change which table a positional ID identifies. If the page changes, refresh the snapshot and recheck the table before continuing.

Structured previews and row queries omit tables with detected sensitive controls or conflicting table IDs. This filtering does not cover accessibility text or screenshots. An unavailable table or ambiguous ID returns HTTP 404.

## Dispatch once and verify

The server drops actions still waiting for a user slot or tab lock when it detects an HTTP disconnect. A navigation also checks its deadline and tab identity before starting. If the previous action releases the tab at the queue deadline, the expired request returns HTTP 503 with `concurrency_timeout` and sends no input. Later requests can still use the tab. Once an action starts, it may finish after the connection closes. Verify the outcome before deciding what to do next.

Use an observed ref with `expected_role` and `expected_accessible_name` for guarded clicks. When a click reaches the handler timeout, cleanup prevents pending target checks from starting a click. Input already sent may still take effect. A semantic mismatch means no click occurred. Inspect the returned snapshot. A unique popup can add `activeTabId` and `activeTabUrl`. Validate that URL independently before switching tabs. Confirm the intended effect after any action. Never replay a click or typing operation automatically on an unknown outcome, a timeout or a transport failure. Check `retryable`, `observationIncomplete`, `tabKept` and the current page first. Keyboard typing accepts 0–1000 ms of delay per character within a maximum nominal 10-second input budget.

The deprecated `/act` route rejects click preconditions and keyboard activation with HTTP 400. When sharing a tab, send the `snapshotId` from the observation that supplied the ref as `expected_snapshot_id` on `/tabs/:id/click` or `camofox_click`. Use a single ref without a selector or coordinates. The guard checks the latest view, document and ref table, then verifies a unique live role and name even if you omit the explicit role and name. A fresh capture by another caller supersedes the ID. HTTP 409 with `stale_snapshot` means no input was sent. Take a new snapshot and reassess the target. A same-document update can still replace a control with an identical-looking one or change what it does.

For a single pointer click by ref, add `expected_form_method` to check a native button or button-like input. Use `"none"` for a plain button or an unowned submit control. Use `"get"`, `"post"` or `"dialog"` for an owned submit or image control. The check uses the live form owner, including an external `form` association, and the control's `formmethod` override. Add `expected_form_id` to detect a switch between forms with the same method when the owner has a unique ID. For example, send `{"userId":"demo","ref":"e3","expected_form_method":"post","expected_form_id":"report"}` to `/tabs/:id/click`.

The form guard requires a unique, unchanged role and accessible name even when used alone. An unsupported target or uncertain check returns `semantic_target_mismatch` without dispatch. Inspect the form again before acting. This is a freshness check on the pinned node just before Playwright starts its click. It cannot verify the destination, prevent mutations during actionability waits or input, or predict what a page handler will do.

Pointer clicks are the default. Operators can enable experimental keyboard activation for reversible controls by setting `CAMOFOX_KEYBOARD_ORIGINS` to comma-separated exact HTTP(S) origins, including non-default ports. Leave this unset for general browsing. The client must request `activation: "keyboard"`, supply both guards and a button ref, and specify a CSS selector in `expectedVisible` that becomes visible only on success. Only unique, visible native buttons of type button outside forms in the main document qualify. An ineligible control returns HTTP 422. A missing effect after Enter returns HTTP 409 with `click_outcome_unknown`. There is no automatic pointer fallback. Never enable this path for consequential actions.

## Observing a click

Set `includeSnapshot: true` on `POST /tabs/:id/click` or `camofox_click` to request the first text snapshot after an ordinary ref or selector click. The default is false. The server waits for page readiness and captures text and refs together while it still holds the tab lock. The returned `postActionSnapshot` has the same fields as a normal snapshot. Its `snapshotId` can guard the next ref click or fetch more pages.

Check the expected result before acting again. Later page changes can still occur. The snapshot can be absent for a popup, closed tab, coordinate click, Google results page or interrupted observation. In that case inspect `activeTabId` if present, otherwise the original tab. Never repeat a click solely because the view is missing.

## Pointer timing

Bundled Camoufox `152.0.4-beta.30` can add a noticeable delay to the first native click as the pointer travels to its target. To disable simulated pointer movement, set `CAMOFOX_HUMANIZE=0` or `CAMOFOX_HUMANIZE=false` in the server environment and restart the entire server process. The setting applies to every session. Requests cannot override it. Unset the variable and restart to restore the default. All other values keep simulation enabled.

Clicks still use native pointer input and the same target checks. A more direct pointer path can skip intermediate hover events, changing which menus or tooltips appear. Check hover-dependent interactions before relying on the faster setting.

## After a click

By default, Camoufox animates pointer movement before a click. The server checks page readiness after the click, before refreshing element refs. Changing `CAMOFOX_HUMANIZE` leaves this check unchanged.

For ordinary ref and selector clicks on `POST /tabs/:id/click` and clicks on `POST /act`, an [adaptive wait](../lib/click-readiness.js) replaces the old fixed 500 ms pause. It gives the page 80 ms to start updating and checks every 40 ms for usable content. It can wait up to 1.1 seconds in total while the page is loading, visibly busy or empty. A short remaining request budget can reduce or skip the wait. The tab endpoint handles coordinate clicks and Google search results separately.

The page can still show old content during a background update. Before repeating an action such as saving a form, check for the expected result. If a confirmation appears only after a successful save, use `POST /tabs/:id/wait` with its selector and check `ready`. If the wait expires, inspect a fresh snapshot before deciding whether to retry.

## Resource and privacy limits

Snapshot, actionable control and table row reads share the per-user limit. When several reads are waiting on the same tab lock, a new read on an idle tab can use available capacity. This optimization is disabled when the proxy can rotate sessions. The total request bound and queue deadlines stay the same. Wait for each action to finish before sending a dependent action.

For GET `/tabs/:tabId/images` or `camofox_images`, `includeData=true` applies `maxBytes` to each image separately (default 20 MiB). For fetched images, the reader requests cancellation when a decoded chunk puts the response over the cap. The image retains its source and metadata with `dataSkipped: "max_bytes_exceeded"`. It omits `dataUrl` and `bytes` because the final size is unknown. Browser buffering can exceed the cap. Existing `data:` sources still appear in `src` and use an estimated byte count.

Tab creation can return HTTP 429 under capacity pressure. Close unused tabs before retrying. Inline download listings share a 20 MiB raw-byte budget. Retrieve omitted data from downloadUrl before closing the tab. Browser download capture is bounded at 50 MiB per file.

Use request IDs, route templates, status and duration to troubleshoot. Diagnostic identifiers rotate when the server restarts. Traces can include page data and screenshots. Request them only when needed. Archive retention runs at startup and every five minutes. Treat raw accessibility text, URLs, downloads, screenshots and traces as sensitive even though structured form fields omit populated values and selection state.
