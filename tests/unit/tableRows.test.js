import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { extractPageStructure, extractTableRows } from '../../lib/page-structure.js';

function fixture(html) {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  document.forms = document.querySelectorAll('form');
  return {
    document,
    isClosed: () => false,
    evaluate: async (fn, args) => runInNewContext(`(${fn})(args)`, { document, args }),
  };
}

test('an ordinary late page reads only the requested cells and preserves default limits', async () => {
  const page = fixture('<table><tbody>' + Array.from({ length: 510 }, (_, i) =>
    `<tr><td>${i}</td><td>Item ${i}</td></tr>`).join('') + '</tbody></table>');
  const { tables: [preview] } = await extractPageStructure(page);
  expect(preview).toMatchObject({ tableId: 'table-1', rowCount: 510, rowsTruncated: true });
  expect(preview.rows).toHaveLength(50);
  const first = await extractTableRows(page, 'table-1');
  expect(first.rows).toHaveLength(200);
  expect(first.rows.slice(0, 50)).toEqual(preview.rows);
  expect(first.pagination).toEqual({ available: true, unit: 'row', nextOffset: 200 });
  expect(await extractTableRows(page, 'table-1', 0, 1000)).toEqual(first);

  const reads = [];
  for (const cell of page.document.querySelectorAll('td')) {
    const value = cell.textContent;
    Object.defineProperty(cell, 'textContent', { get() { reads.push(value); return value; } });
  }
  const result = await extractTableRows(page, 'table-1', 501, 2);
  expect(result).toMatchObject({
    totalRows: 510, offset: 501, rows: [['501', 'Item 501'], ['502', 'Item 502']],
    pagination: { available: true, nextOffset: 503 },
  });
  expect(await extractTableRows(page, 'table-1', 900, 2)).toMatchObject({
    totalRows: 510, offset: 510, rows: [], pagination: { available: false, nextOffset: null },
  });
  expect(reads).toEqual(['501', 'Item 501', '502', 'Item 502']);
});

test('grouped headers stay in document order independently of body columns', async () => {
  const page = fixture(`
    <table id="sales">
      <thead>
        <tr><th rowspan="2">City</th><th colspan="2">Items</th></tr>
        <tr><th>Q1</th><th>Q2</th></tr>
      </thead>
      <tbody><tr><td>Oslo</td><td>11</td><td>16</td></tr></tbody>
    </table>`);
  const { tables: [preview] } = await extractPageStructure(page);
  const fields = ['City', 'Items', 'Q1', 'Q2'];
  const rows = [['Oslo', '11', '16']];
  expect(preview).toMatchObject({ headers: fields, columns: fields, rows });
  expect(await extractTableRows(page, 'sales')).toMatchObject({ fields, rows });
});

test('arbitrary pages preserve row groups, zero spans, gaps and colspan placeholders', async () => {
  const page = fixture(`
    <table id="products">
      <thead><tr><th>Area</th><th>Item</th><th>Count</th></tr></thead>
      <tbody>
        <tr><th rowspan="0">East</th><td>A</td><td>1</td></tr>
        <tr><td colspan="2">B</td></tr>
      </tbody>
      <tbody>
        <tr><td>South</td><td>C</td><td rowspan="8">3</td></tr>
        <tr><td>West</td></tr><tr></tr>
      </tbody>
      <tbody><tr><td>North</td><td>D</td><td>4</td></tr></tbody>
    </table>`);
  const expected = [
    ['East', 'A', '1'], ['East', 'B', ''], ['South', 'C', '3'],
    ['West', '', '3'], ['', '', '3'], ['North', 'D', '4'],
  ];
  const { tables: [preview] } = await extractPageStructure(page);
  expect(preview.rows).toEqual(expected);
  for (const limit of [1, 2, 4, 20]) {
    const rows = [];
    let offset = 0;
    do {
      const result = await extractTableRows(page, 'products', offset, limit);
      expect(result.fields).toEqual(['Area', 'Item', 'Count']);
      expect(result.rows).toEqual(expected.slice(offset, offset + limit));
      rows.push(...result.rows);
      offset = result.pagination.nextOffset;
      expect(offset).toBe(rows.length < expected.length ? rows.length : null);
    } while (offset !== null);
    expect(rows).toEqual(expected);
  }
});

test('bounds malformed and oversized spans, wide headers and supplementary text', async () => {
  const long = 'x'.repeat(299);
  const page = fixture(`<table id="wide">
    <thead><tr>${'<th>Field</th>'.repeat(24)}</tr></thead>
    <tbody>
      <tr><td rowspan="invalid" colspan="-2">${long}🦊</td><td rowspan="1.5" colspan="0">A</td></tr>
      <tr><td colspan="9999999999999999999999999" rowspan="9999999999">B</td><td>Extra</td></tr>
      <tr><td>Extra</td></tr>
    </tbody>
  </table>`);
  const result = await extractTableRows(page, 'wide');
  expect(result.fields).toHaveLength(20);
  expect(result.rows[0]).toEqual([long, 'A']);
  expect(result.rows[1]).toEqual(['B', ...Array(19).fill('')]);
  expect(result.rows[2]).toEqual(result.rows[1]);
});

test('nested tables keep their own headers, rows, cell text and labels', async () => {
  const page = fixture(`
    <span id="label">Catalog <textarea name="secret">marker</textarea></span>
    <table id="outer" aria-labelledby="label"><thead><tr><th>Parent</th></tr></thead>
    <tbody><tr><td><b>Before</b><table id="inner">
      <thead><tr><th>Detail</th></tr></thead><tbody><tr><td>Inside</td></tr></tbody>
    </table> after</td></tr></tbody></table>`);
  const preview = await extractPageStructure(page);
  expect(preview.tables).toMatchObject([
    { tableId: 'outer', label: 'Catalog', headers: ['Parent'], rows: [['Before after']], rowCount: 1 },
    { tableId: 'inner', headers: ['Detail'], rows: [['Inside']], rowCount: 1 },
  ]);
  for (const table of preview.tables) {
    expect(await extractTableRows(page, table.tableId)).toMatchObject({
      rows: table.rows, fields: table.headers, totalRows: table.rowCount, label: table.label,
    });
  }
  expect(JSON.stringify(preview)).not.toContain('marker');
});

test.each([
  '<input type="password">', '<input name="api_key">', '<input id="credential">',
  '<textarea name="secret">marker</textarea>', '<select autocomplete="section-a billing cc-exp-year"><option>marker</option></select>',
])('sensitive table omitted without renumbering later tables (%s)', async (control) => {
  const page = fixture(`<table id="private"><tbody><tr><td>marker${control}</td></tr></tbody></table>
    <table><tbody><tr><td>Public</td></tr></tbody></table>`);
  const preview = await extractPageStructure(page);
  expect(preview.tables.map(({ tableId }) => tableId)).toEqual(['table-2']);
  expect(JSON.stringify(preview)).not.toMatch(/private|marker/);
  expect(await extractTableRows(page, 'private')).toBeNull();
  expect((await extractTableRows(page, 'table-2')).rows).toEqual([['Public']]);
});

test('explicit and generated IDs cannot shadow other tables or exceed the advertised scan', async () => {
  const ids = ['', 'table-1', 'dup', 'dup', 'table-6', '', '.', '..', 'Ü/?#', 'end', 'ignored'];
  const page = fixture(ids.map((id, i) => `<table id="${id}"><tbody><tr><td>${i}</td></tr></tbody></table>`).join(''));
  const preview = await extractPageStructure(page);
  expect(preview.tablesTruncated).toBe(true);
  expect(preview.tables.map(({ tableId }) => tableId)).toEqual(['table-7', 'table-8', 'Ü/?#', 'end']);
  expect(preview.evidenceLimits.map(({ tableId }) => tableId)).toEqual(['table-7', 'table-8', 'Ü/?#', 'end']);
  for (const id of ['table-1', 'dup', 'table-6', '.', '..', 'ignored']) {
    expect(await extractTableRows(page, id)).toBeNull();
  }
  for (const table of preview.tables) {
    expect((await extractTableRows(page, table.tableId)).rows).toEqual(table.rows);
  }
});

test('table labels cannot import text from controls or other tables', async () => {
  const page = fixture(`
    <select name="secret"><option id="choice">OPTION-MARKER</option></select>
    <table><tbody><tr><td id="blocked">BLOCKED-MARKER</td><td><input type="password"></td></tr></tbody></table>
    <p id="plain">Approved</p>
    <table id="public" aria-labelledby="blocked plain choice caption nested">
      <caption id="caption">Overview</caption>
      <tbody><tr><td>Data<table><tbody><tr><td id="nested">Nested content</td></tr></tbody></table></td></tr></tbody>
    </table>`);
  const preview = await extractPageStructure(page);
  const live = await extractTableRows(page, 'public');
  expect(live.label).toBe('Approved Overview');
  expect(preview.tables[0].label).toBe(live.label);
  expect(preview.evidenceLimits[0].tableLabel).toBe(live.label);
  expect(JSON.stringify([preview, live])).not.toContain('MARKER');
});
