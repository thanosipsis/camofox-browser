import { expect, test } from '@jest/globals';
import { tableRowOptions } from '../../lib/request-utils.js';
import { TOOL_BY_NAME, buildRequest } from '../../lib/mcp-tool-contracts.mjs';

const request = args => buildRequest('camofox_table_rows', {
  tabId: 't1', tableId: 'table-1', ...args,
}, { userId: 'u' });

test('HTTP defaults to the first row and leaves the row budget to the extractor', () => {
  expect(tableRowOptions({})).toEqual({ offset: 0 });
  expect(tableRowOptions({ offset: '0012', limit: '002' })).toEqual({ offset: 12, limit: 2 });
  expect(tableRowOptions({ offset: '9007199254740991', limit: '501' }))
    .toEqual({ offset: Number.MAX_SAFE_INTEGER, limit: 501 });
});

test.each(['-1', '1.5', '3rows', '1e2', '+2', '0xff', '', ' 2', '2 ', '9007199254740992', ['1', '2']])(
  'HTTP rejects malformed, repeated and unsafe row counts (%#)', value => {
    expect(tableRowOptions({ offset: value })).toEqual({ error: 'offset must be a non-negative integer' });
    expect(tableRowOptions({ limit: value })).toEqual({ error: 'limit must be a positive integer' });
  }
);

test('zero is valid only as an offset', () => {
  expect(tableRowOptions({ offset: '0', limit: '00' })).toEqual({ error: 'limit must be a positive integer' });
  expect(() => request({ offset: 0, limit: 0 })).toThrow('limit must be a positive integer');
});

test('MCP advertises integer pages and forwards safe values for the HTTP row cap', () => {
  const { properties } = TOOL_BY_NAME.camofox_table_rows.inputSchema;
  expect(properties.offset).toMatchObject({ type: 'integer', minimum: 0, default: 0 });
  expect(properties.limit).toMatchObject({ type: 'integer', minimum: 1, default: 200 });
  expect(request({ offset: 0, limit: 501 }).path)
    .toBe('/tabs/t1/tables/table-1/rows?userId=u&offset=0&limit=501');
});

test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '', '2', [1], false])(
  'MCP rejects invalid counts before URL coercion (%#)', value => {
    expect(() => request({ offset: value })).toThrow('offset must be a non-negative integer');
    expect(() => request({ limit: value })).toThrow('limit must be a positive integer');
  }
);
