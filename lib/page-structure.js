const MAX_FORMS = 20;
const MAX_FIELDS_PER_FORM = 50;
const MAX_TABLES = 10;
const MAX_ROWS_PER_TABLE = 50;
const MAX_ROWS_PER_TABLE_READ = 200;
const MAX_CELLS_PER_ROW = 20;
const MAX_OPTIONS_PER_SELECT = 50;
const MAX_TEXT_LENGTH = 300;
const SENSITIVE_FIELD_PATTERN = /(pass(?:word)?|secret|token|api[_-]?key|auth|credential|card|cvv)/i;

const FIELD_ROLES = {
  checkbox: 'checkbox',
  radio: 'radio',
  number: 'spinbutton',
  range: 'slider',
  search: 'searchbox',
};

function inspectDocument(limits) {
  const sensitiveFieldPattern = new RegExp(limits.sensitiveFieldPattern, 'i');
  const text = (value) => {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim();
    const end = limits.maxTextLength;
    return normalized.slice(0, normalized.codePointAt(end - 1) > 0xffff ? end - 1 : end);
  };
  const isSensitive = (element) => {
    const autocomplete = element.getAttribute('autocomplete') || '';
    return element.type?.toLowerCase() === 'password'
      || /(?:^|\s)(?:cc-\S+|one-time-code|transaction-amount)(?:\s|$)/i.test(autocomplete)
      || sensitiveFieldPattern.test(`${element.id || ''} ${element.getAttribute('name') || ''} ${autocomplete}`);
  };
  const labelFor = (element, labelText = (label) => text(label.textContent)) => {
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const labels = labelledBy.trim().split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map(labelText)
        .filter(Boolean);
      if (labels.length) return text(labels.join(' '));
    }
    const aria = text(element.getAttribute('aria-label'));
    if (aria) return aria;
    const labels = text(Array.from(element.labels || [], (label) => label.textContent).join(' '));
    if (labels) return labels;
    let content = '';
    if (element.localName === 'button') content = text(element.innerText);
    if (element.type === 'submit' && element.localName === 'input') {
      content = text(element.getAttribute('value')) || 'Submit';
    }
    if (element.type === 'image') content = text(element.getAttribute('alt'));
    return content || text(element.getAttribute('title') || element.getAttribute('placeholder')
      || element.getAttribute('name') || element.id);
  };

  // Both snapshot previews and row pages run this same code in the document.
  // Keep nested tables and control contents out of a parent cell or ARIA label.
  const excluded = 'table, input, select, textarea';
  const tableText = (element) => {
    if (element.matches(excluded)) return '';
    if (!element.firstElementChild || !element.querySelector(excluded)) return text(element.textContent);
    let value = '';
    for (let node = element.firstChild; node;) {
      if (node.nodeType === 3) value += node.nodeValue;
      if (node.firstChild && !node.matches(excluded)) {
        node = node.firstChild;
        continue;
      }
      while (node !== element && !node.nextSibling) node = node.parentNode;
      node = node === element ? null : node.nextSibling;
    }
    return text(value);
  };
  const span = (cell, name) => {
    const raw = cell.getAttribute(name)?.trim();
    return raw && /^\d+$/.test(raw) ? Number(raw) : 1;
  };
  const readTable = (table, tableId) => {
    const domRows = table.querySelectorAll(':scope > tbody > tr');
    const start = Math.min(limits.offset || 0, domRows.length);
    const end = Math.min(start + limits.maxRows, domRows.length);
    // Only the starting tbody can carry values into the requested window.
    // Ordinary pages jump straight to their first row.
    let first = start;
    const group = domRows[start]?.parentElement;
    if (first && group?.querySelector(':scope > tr > [rowspan]')) {
      while (first && domRows[first - 1].parentElement === group) first--;
    }

    const rows = [];
    const columns = [];
    for (let index = first; index < end; index++) {
      const row = domRows[index];
      if (row.parentElement !== domRows[index - 1]?.parentElement) columns.length = 0;
      let column = 0;
      for (let cell = row.firstElementChild; cell && column < limits.maxCells; cell = cell.nextElementSibling) {
        if (cell.localName !== 'td' && cell.localName !== 'th') continue;
        while (columns[column]?.until > index) column++;
        if (column >= limits.maxCells) break;
        const width = Math.min(Math.max(1, span(cell, 'colspan')), limits.maxCells - column);
        const height = span(cell, 'rowspan');
        const until = height === 0 ? end : index + Math.min(height, 65534);
        const value = until > start ? tableText(cell) : '';
        for (let slot = 0; slot < width; slot++, column++) {
          if (columns[column]?.until > index) continue;
          columns[column] = { until, value: slot ? '' : value };
        }
      }
      if (index < start) continue;
      // Preserve gaps before a surviving span, without padding later rows.
      while (columns.length && columns.at(-1).until <= index) columns.pop();
      rows.push(columns.map((entry) => entry.until > index ? entry.value : ''));
    }
    const headers = Array.prototype.slice.call(table.querySelectorAll(':scope > thead > tr > th'), 0, limits.maxCells)
      .map(tableText);
    return {
      tableId,
      label: labelFor(table, (label) => {
        // A referenced descendant can bypass the exclusions in tableText.
        // Accept ordinary labels and this table's own caption or header.
        const owner = label.closest(excluded);
        return owner && owner !== table ? '' : tableText(label);
      }) || undefined,
      id: table.id || undefined,
      headers,
      columns: headers,
      rowCount: domRows.length,
      rows,
      rowsTruncated: domRows.length > rows.length,
    };
  };

  const tableElements = limits.includeTables ? document.querySelectorAll('table') : [];
  const candidates = Array.prototype.slice.call(tableElements, 0, limits.maxTables).map((table, index) => {
    const id = table.id;
    const tableId = id && id !== '.' && id !== '..' && !/[\uD800-\uDFFF]/u.test(id) ? id : `table-${index + 1}`;
    return { table, tableId };
  });
  const tables = [];
  for (const { table, tableId } of candidates) {
    if (limits.tableId && limits.tableId !== tableId) continue;
    // Resolve collisions before filtering sensitive tables so a lookup can
    // never silently select another table with the same advertised identifier.
    if (candidates.some((other) => other.table !== table && other.tableId === tableId)) continue;
    if (Array.prototype.some.call(table.querySelectorAll('input, select, textarea'), isSensitive)) continue;
    tables.push(readTable(table, tableId));
  }
  if (limits.tableId) return tables[0] || null;

  const methodFor = (value) => {
    const method = value?.toLowerCase();
    return method === 'post' || method === 'dialog' ? method : 'get';
  };
  const selectorFor = (element) => {
    if (!limits.bindRefs) return undefined;
    const ancestors = [];
    for (let node = element; node.parentElement; node = node.parentElement) {
      const index = Array.prototype.indexOf.call(node.parentElement.children, node);
      ancestors.unshift(`:nth-child(${index + 1})`);
    }
    ancestors.unshift(':root');
    return ancestors.join(' > ');
  };
  const commonControl = (element) => ({
    label: labelFor(element),
    id: element.id || undefined,
    name: element.getAttribute('name') || undefined,
    disabled: element.matches(':disabled'),
  });
  const fieldFor = (element) => {
    const tag = element.localName;
    const type = tag === 'select' ? 'select' : element.type;
    const implicitRole = tag === 'select' ? (element.multiple || element.size > 1 ? 'listbox' : 'combobox')
      : (element.list ? 'combobox' : (limits.fieldRoles[type] || 'textbox'));
    const result = {
      ...commonControl(element),
      role: element.getAttribute('role')?.trim().split(/\s+/)[0] || implicitRole,
      tag,
      type,
      selector: selectorFor(element),
    };
    if (tag === 'select' && !isSensitive(element)) {
      result.options = Array.from(element.options).slice(0, limits.maxOptions)
        .map((option) => ({ label: text(option.label), value: option.value }));
      result.optionsTruncated = element.options.length > result.options.length;
    }
    return result;
  };

  const forms = Array.from(document.forms).slice(0, limits.maxForms).map((form) => ({
    label: labelFor(form) || undefined,
    id: form.id || undefined,
    name: form.getAttribute('name') || undefined,
    method: methodFor(form.getAttribute('method')),
    selector: selectorFor(form),
    fields: [],
    fieldsTruncated: false,
    submitControls: [],
    submitControlsTruncated: false,
  }));
  const byOwner = new Map(forms.map((form, index) => [document.forms[index], form]));
  // Unlike descendants and form.elements, the document scan also includes
  // out-of-tree controls and image submitters. The DOM property decides ownership.
  for (const element of document.querySelectorAll('input, select, textarea, button')) {
    const form = byOwner.get(element.form);
    if (!form) continue;
    if (element.localName === 'button' && element.parentElement?.localName === 'select') continue;
    const isSubmitter = element.type === 'submit' || element.type === 'image';
    if (isSubmitter) {
      if (form.submitControls.length === limits.maxFields) {
        form.submitControlsTruncated = true;
        continue;
      }
      const method = element.getAttribute('formmethod');
      form.submitControls.push({
        ...commonControl(element),
        method: method === null ? form.method : methodFor(method),
        refStatus: 'unresolved',
        selector: selectorFor(element),
      });
    } else if (element.localName !== 'button' && !['hidden', 'reset', 'button'].includes(element.type)) {
      if (form.fields.length === limits.maxFields) form.fieldsTruncated = true;
      else form.fields.push(fieldFor(element));
    }
  }

  const evidenceLimits = tables.map((table) => ({
    source: 'table',
    tableId: table.tableId,
    tableLabel: table.label,
    availableDimensions: table.headers,
    visibleRowCount: table.rowCount,
    rowsTruncated: table.rowsTruncated,
  }));
  return {
    forms,
    formsTruncated: document.forms.length > forms.length,
    tables,
    tablesTruncated: tableElements.length > limits.maxTables,
    evidenceLimits,
  };
}

const roleAndName = (role, name) => JSON.stringify([role, name.replace(/\s+/g, ' ').trim()]);

function groupBy(items, keyFor) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFor(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

async function attachDocumentRefs(scope, forms, refs) {
  if (!refs.length || !forms.length) return;
  const refGroups = groupBy(refs, ([, info]) => roleAndName(info.role, info.name));
  const controls = forms.flatMap((form) => [
    ...form.submitControls.map((control) => ({ form, control, role: 'button' })),
    ...form.fields.map((control) => ({ form, control, role: control.role })),
  ]);
  const controlGroups = groupBy(controls, ({ role, control }) => roleAndName(role, control.label));
  const candidates = [];
  for (const [key, matches] of controlGroups) {
    const matchingRefs = refGroups.get(key);
    if (matches.length !== 1 || matchingRefs?.length !== 1 || matchingRefs[0][1].nth !== 0) continue;
    const [{ form, control }] = matches;
    const [[ref, info]] = matchingRefs;
    const locator = scope.getByRole(info.role, { name: info.name, exact: true }).nth(info.nth)
      .and(scope.locator(control.selector));
    candidates.push({ form, control, ref, locator });
  }

  // Each branch intersects the same locator used by the action with the
  // observed control. Batch branches to avoid a round trip for every control.
  const batchSize = 30;
  const checks = [];
  for (let index = 0; index < candidates.length; index += batchSize) {
    const batch = candidates.slice(index, index + batchSize);
    const union = batch.slice(1).reduce((all, candidate) => all.or(candidate.locator), batch[0].locator);
    const targets = batch.map(({ form, control }) => ({
      formSelector: form.selector,
      formId: form.id || '',
      selector: control.selector,
      id: control.id || '',
      name: control.name || '',
      method: control.method,
      type: control.type,
    }));
    checks.push(union.evaluateAll((elements, targets) => {
      const methodFor = (value) => {
        const method = value?.toLowerCase();
        return method === 'post' || method === 'dialog' ? method : 'get';
      };
      return targets.map(({ formSelector, formId, selector, id, name, method, type }) => elements.some((element) => {
        if (!element.matches(selector) || !element.form?.matches(formSelector)) return false;
        if (element.form.id !== formId || element.id !== id || (element.getAttribute('name') || '') !== name) return false;
        if (method === undefined) return (element.localName === 'select' ? 'select' : element.type) === type;
        return ['submit', 'image'].includes(element.type)
          && methodFor(element.getAttribute('formmethod') ?? element.form.getAttribute('method')) === method;
      }));
    }, targets).then((matches) => {
      for (const [index, matched] of matches.entries()) {
        if (!matched) continue;
        const { control, ref } = batch[index];
        control.ref = ref;
        if (control.refStatus) control.refStatus = 'resolved';
      }
    }));
  }
  await Promise.allSettled(checks);
}

async function extractDocument(scope, refs, includeTables) {
  const structure = await scope.evaluate(inspectDocument, {
    maxForms: MAX_FORMS,
    maxFields: MAX_FIELDS_PER_FORM,
    maxTables: MAX_TABLES,
    maxRows: MAX_ROWS_PER_TABLE,
    maxCells: MAX_CELLS_PER_ROW,
    maxOptions: MAX_OPTIONS_PER_SELECT,
    maxTextLength: MAX_TEXT_LENGTH,
    sensitiveFieldPattern: SENSITIVE_FIELD_PATTERN.source,
    fieldRoles: FIELD_ROLES,
    includeTables,
    bindRefs: refs.length > 0,
  });
  try {
    await attachDocumentRefs(scope, structure.forms, refs);
  } catch {
    // Metadata remains available when the current controls cannot be resolved.
  }
  for (const form of structure.forms) {
    delete form.selector;
    for (const control of [...form.fields, ...form.submitControls]) delete control.selector;
  }
  return structure;
}

/** Return a bounded supplement to the accessibility snapshot. */
export async function extractPageStructure(page, { refs } = {}) {
  if (!page || page.isClosed()) return null;

  const documentRefs = new Map();
  for (const [ref, info] of refs || []) {
    // Unscoped legacy iframe refs must never be used on the main document.
    if (!info.frame && (info.frameUrl || info.frameName)) continue;
    const scope = info.frame || page;
    if (!documentRefs.has(scope)) documentRefs.set(scope, []);
    documentRefs.get(scope).push([ref, info]);
  }

  try {
    const scopes = [...documentRefs.keys()].filter((scope) => scope !== page);
    const [main, ...frames] = await Promise.allSettled([
      extractDocument(page, documentRefs.get(page) || [], true),
      ...scopes.map((scope) => extractDocument(scope, documentRefs.get(scope), false)),
    ]);
    if (main.status !== 'fulfilled') return null;
    const structure = main.value;
    for (const [index, frame] of frames.entries()) {
      if (frame.status !== 'fulfilled') {
        structure.formsTruncated = true;
        continue;
      }
      const capacity = MAX_FORMS - structure.forms.length;
      const scope = scopes[index];
      structure.forms.push(...frame.value.forms.slice(0, capacity).map((form) => ({
        ...form,
        frameUrl: scope.url(),
        frameName: scope.name() || undefined,
      })));
      structure.formsTruncated ||= frame.value.formsTruncated || frame.value.forms.length > capacity;
    }
    return structure;
  } catch {
    // Snapshot availability must not depend on optional DOM structure extraction.
    return null;
  }
}

/**
 * Read a row-paginated, read-only view of a single advertised table. The
 * tableId must come from a snapshot's structure (table.id or the positional
 * `table-N` fallback). Rowspan/colspan are expanded so every returned row
 * aligns cell-for-cell with the header fields. Tables containing credential,
 * secret, token, or api-key inputs are not treated as a data source.
 */
export async function extractTableRows(page, tableId, offset = 0, limit = MAX_ROWS_PER_TABLE_READ) {
  if (!page || page.isClosed() || typeof tableId !== 'string' || !tableId) return null;

  try {
    const requestedOffset = Number(offset);
    const start = Number.isInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
    const table = await page.evaluate(inspectDocument, {
      tableId,
      offset: start,
      includeTables: true,
      maxTables: MAX_TABLES,
      maxRows: Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_ROWS_PER_TABLE_READ) : MAX_ROWS_PER_TABLE_READ,
      maxCells: MAX_CELLS_PER_ROW,
      maxTextLength: MAX_TEXT_LENGTH,
      sensitiveFieldPattern: SENSITIVE_FIELD_PATTERN.source,
    });
    if (!table) return null;
    const { label, headers: fields, rowCount: totalRows, rows } = table;
    const actualOffset = Math.min(start, totalRows);
    const nextOffset = actualOffset + rows.length;
    return {
      tableId, label, fields, totalRows, offset: actualOffset, rows,
      pagination: {
        available: nextOffset < totalRows,
        unit: 'row',
        nextOffset: nextOffset < totalRows ? nextOffset : null,
      },
    };
  } catch {
    return null;
  }
}
