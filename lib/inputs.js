import crypto from 'node:crypto';
import { getFrameRevision, refLocator } from './ref-locator.js';

const inputRoles = new Set(['textbox', 'searchbox', 'combobox']);
const MAX_INPUTS = 100;
const BATCH_SIZE = 4;

// This runs in the page. Inspect only requested ordinals, even when other
// controls share the same accessible name. Never return field values.
function readInputs(elements, ordinals) {
  return ordinals.map((nth) => {
    try {
      const element = elements[nth];
      if (!element) return null;
      const tag = element.tagName.toLowerCase();
      const nativeInput = element instanceof HTMLInputElement;
      const textarea = element instanceof HTMLTextAreaElement;
      const contentEditable = element.isContentEditable;
      const inputType = nativeInput ? element.type.toLowerCase()
        : textarea ? 'textarea'
          : contentEditable ? 'contenteditable'
            : null;
      if (!((nativeInput && ['text', 'search'].includes(inputType)) || textarea || contentEditable)) return null;

      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      const visible = rect.width > 0 && rect.height > 0
        && rect.bottom > 0 && rect.right > 0
        && rect.top < window.innerHeight && rect.left < window.innerWidth
        && style.visibility !== 'hidden' && style.display !== 'none';
      const enabled = !element.matches(':disabled,[aria-disabled="true"]');
      const readOnly = Boolean(element.readOnly || element.getAttribute('aria-readonly') === 'true');
      // A form= attribute overrides ancestry, even if it names no valid form.
      const form = nativeInput || textarea ? element.form : element.closest('form');
      const sensitiveSignals = { credentials: false, payment: false, oneTimeCode: false };
      let method = null;
      let target = null;
      if (form) {
        // Named controls can shadow the form's own properties.
        const native = (key) => Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, key).get.call(form);
        method = native('method').toLowerCase();
        const destination = native('target').toLowerCase();
        target = !destination || destination === '_self' ? 'self' : 'other';
        for (const control of native('elements')) {
          const type = (control.type || '').toLowerCase();
          const autocomplete = (control.getAttribute('autocomplete') || '').toLowerCase();
          const hint = `${control.name || ''} ${control.id || ''} ${control.getAttribute('aria-label') || ''}`.toLowerCase();
          sensitiveSignals.credentials ||= type === 'password' || /(?:^|\s)(?:username|current-password|new-password)(?:\s|$)/.test(autocomplete) || /password|passcode|username|login/.test(hint);
          sensitiveSignals.payment ||= /(?:^|\s)(?:cc-\S*|transaction-amount)(?:\s|$)/.test(autocomplete) || /card|credit|debit|cvv|cvc|iban/.test(hint);
          sensitiveSignals.oneTimeCode ||= /(?:^|\s)one-time-code(?:\s|$)/.test(autocomplete) || /\b(?:otp|one.?time|verification.?code)\b/.test(hint);
        }
      }
      // Keep a document-scoped opaque token for this exact Element object.
      // Accessibility names and DOM layout routinely change while a public
      // control remains the same element, so neither is an identity source.
      // A replacement node gets a new WeakMap entry; navigation creates a
      // new Document and therefore a new registry.
      const registryKey = Symbol.for('camofox-browser.input-identity-v1');
      let registry = document[registryKey];
      if (!registry || !(registry.elements instanceof WeakMap) || !(registry.inputListeners instanceof WeakSet)) {
        const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('-');
        registry = {
          nonce,
          next: 0,
          elements: new WeakMap(),
          inputListeners: new WeakSet(),
          pendingInput: null,
        };
        Object.defineProperty(document, registryKey, { value: registry });
      }
      let identityToken = registry.elements.get(element);
      // Grouped reads can encounter the focused field before the input
      // source. Transfer lineage only if the source was actually detached.
      const pending = registry.pendingInput;
      if (pending) {
        const source = pending.source.deref();
        if (source?.isConnected || document.activeElement === document.body) {
          registry.pendingInput = null;
        } else if (document.activeElement === element) {
          registry.pendingInput = null;
          if (!identityToken) {
            identityToken = pending.token;
            registry.elements.delete(source);
            registry.elements.set(element, identityToken);
          }
        }
      }
      if (!identityToken) {
        identityToken = `${registry.nonce}:${++registry.next}`;
        registry.elements.set(element, identityToken);
      }
      if (!registry.inputListeners.has(element)) {
        registry.inputListeners.add(element);
        element.addEventListener('input', () => {
          const token = registry.elements.get(element);
          if (token) registry.pendingInput = { source: new WeakRef(element), token };
        });
      }
      return {
        tag,
        identityToken,
        inputType,
        autocomplete: element.getAttribute('autocomplete') || null,
        state: { visible, enabled, readOnly, editable: visible && enabled && !readOnly },
        form: {
          present: Boolean(form),
          method,
          target,
          sensitiveSignals,
        },
      };
    } catch {
      // A detached or malformed control should not hide its siblings.
      return null;
    }
  });
}

async function inspectGroup(page, group) {
  const locator = refLocator(page, group[0].info, { strict: true });
  if (!locator) return;
  const results = await locator.evaluateAll(readInputs, group.map(({ info }) => info.nth)).catch(() => []);
  for (const [index, item] of group.entries()) item.input = results[index];
}

// Text-input discovery for the /actionables route. Emits a stable per-element
// targetId (hash of a document-scoped opaque identity token) so a caller can
// tell whether an input field is the same element across snapshots, plus
// bounded visibility/sensitivity metadata. Main-document only.
export async function inputsForRefs(page, refs, deadline) {
  const mainFrame = page.mainFrame();
  const revision = getFrameRevision(page, mainFrame);
  const candidates = [];
  for (const [ref, info] of refs) {
    if (info.frame || !inputRoles.has(info.role)) continue;
    if (info.frameRevision !== undefined && info.frameRevision !== revision) continue;
    candidates.push({ ref, info });
  }

  const inputs = [];
  for (let i = 0; i < candidates.length;) {
    if (inputs.length >= MAX_INPUTS || performance.now() >= deadline) return { inputs, inputsTruncated: true };
    const batch = candidates.slice(i, i + Math.min(BATCH_SIZE, MAX_INPUTS - inputs.length));
    i += batch.length;
    const groups = Map.groupBy(batch, ({ info }) => `${info.role}:${info.name}`);
    await Promise.all(Array.from(groups.values(), (group) => inspectGroup(page, group)));
    if (getFrameRevision(page, mainFrame) !== revision) return { inputs: [] };

    // Report in snapshot order, independent of lookup completion or grouping.
    for (const { ref, info, input } of batch) {
      if (!input?.state.visible || typeof input.identityToken !== 'string') continue;
      const { identityToken, ...metadata } = input;
      const targetId = crypto.createHash('sha256').update(identityToken).digest('base64url');
      inputs.push({ ref, targetId, label: info.name, role: info.role, ...metadata });
    }
  }
  return { inputs };
}
