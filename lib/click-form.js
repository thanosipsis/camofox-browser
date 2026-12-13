import { withTimeout } from './inflight.js';

export function clickFormError(body) {
  const { expected_form_method: method, expected_form_id: id } = body;
  if (method === undefined && id === undefined) return null;
  if (!['none', 'get', 'post', 'dialog'].includes(method)) {
    return 'expected_form_method must be none, get, post or dialog.';
  }
  if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 512)) {
    return 'expected_form_id must be a non-empty string of at most 512 characters.';
  }
  if ((body.expected_role !== undefined && (typeof body.expected_role !== 'string' || !body.expected_role.trim()))
    || (body.expected_accessible_name !== undefined && typeof body.expected_accessible_name !== 'string')) {
    return 'Form preconditions require a valid role and accessible name when supplied.';
  }
  if (typeof body.ref !== 'string' || !body.ref.trim() || body.selector != null || body.coordinates != null
    || body.doubleClick || (body.activation !== undefined && body.activation !== 'pointer')) {
    return 'Form preconditions require a single pointer click by ref.';
  }
  return null;
}

// Executed in the target frame. Recheck the unique role/name match after
// scrolling, and require identity with the handle that will receive the click.
function matchesForm(elements, { target, method, id }) {
  if (elements.length !== 1 || elements[0] !== target || !target.isConnected
    || target.ownerDocument !== document || target.matches(':disabled')) return false;
  if (!(target instanceof HTMLButtonElement || target instanceof HTMLInputElement)
    || target.parentElement?.localName === 'select') return false;
  const { type, form } = target;
  if (!['button', 'submit', 'image'].includes(type)) return false;
  if (form !== null && !(form instanceof HTMLFormElement)) return false;

  // Named controls can shadow properties on their form, including method and id.
  const attribute = (name) => Element.prototype.getAttribute.call(form, name);
  if (id !== undefined && (!form || attribute('id') !== id
    || target.getRootNode().querySelectorAll('#' + CSS.escape(id)).length !== 1)) return false;
  if (type === 'button' || form === null) return method === 'none';

  // A present but empty/invalid override defaults to GET, even on a POST form.
  const raw = (target.getAttribute('formmethod') ?? attribute('method'))?.toLowerCase();
  const effective = raw === 'post' || raw === 'dialog' ? raw : 'get';
  return method === effective;
}

export async function matchesClickForm(locator, target, { formMethod, formId }, remainingBudget) {
  try {
    const scrollTimeout = Math.min(1000, remainingBudget());
    if (scrollTimeout <= 0) return false;
    await target.scrollIntoViewIfNeeded({ timeout: scrollTimeout });
    const left = Math.min(500, remainingBudget());
    if (left <= 0) return false;
    const matches = await withTimeout(locator.evaluateAll(matchesForm, {
      target, method: formMethod, id: formId,
    }), left, 'click form check');
    return matches === true && remainingBudget() > 0;
  } catch {
    // A detached node, lost context or unreadable form cannot satisfy a guard.
    return false;
  }
}
