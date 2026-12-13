import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

test('live table reads honor the row limit, pagination and advertised IDs', async () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();
  const client = createClient(serverUrl);
  try {
    const { tabId } = await client.createTab(testSiteUrl + '/table-paging');
    const { structure } = await client.getSnapshot(tabId);
    expect(structure.tables.map(table => table.tableId)).toEqual(['table-2']);
    const read = (query, tableId = 'table-2') => client.request('GET',
      `/tabs/${tabId}/tables/${encodeURIComponent(tableId)}/rows?userId=${client.userId}&${query}`);

    const first = await read('limit=2');
    expect(first).toMatchObject({
      offset: 0, totalRows: 203, rows: [['Item 0'], ['Item 1']],
      pagination: { unit: 'row', available: true, nextOffset: 2 },
    });
    const middle = await read(`offset=${first.pagination.nextOffset}&limit=301`);
    expect(middle.rows).toHaveLength(200);
    expect(middle.rows[0]).toEqual(['Item 2']);
    expect(middle.pagination.nextOffset).toBe(202);
    expect(await read(`offset=${middle.pagination.nextOffset}`)).toMatchObject({
      offset: 202, rows: [['Item 202']], pagination: { available: false, nextOffset: null },
    });
    expect((await read('')).rows).toHaveLength(200);

    for (const query of ['offset=1x', 'offset=1&offset=2', 'limit=0', 'limit=2.5', 'limit=1&limit=2']) {
      await expect(read(query)).rejects.toMatchObject({ status: 400 });
    }
    for (const id of ['private', 'duplicate', 'missing']) {
      await expect(read('', id)).rejects.toMatchObject({ status: 404 });
    }
  } finally {
    await client.cleanup();
  }
});
