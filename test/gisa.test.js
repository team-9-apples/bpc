// SCRUM-44 / SI-05: GISA is searched by FN. The FN comes from the request or,
// if none was entered, from the Firmenbuch check.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runChecks } from '../src/adapters/index.js';
import { createGisaAdapter, resolveFn } from '../src/adapters/gisa.js';

const env = { GISA_URL: 'https://gisa.test/GisaPublicV2.svc/xml', GISA_API_KEY: 'test-key' };
const firmenbuch = (result) => Promise.resolve(result);

test('an FN from the request is used as it is, without waiting for the Firmenbuch', async () => {
  const never = new Promise(() => {});
  assert.deepEqual(await resolveFn({ fn: 'FN 34853 f', firmenbuch: never }), { fn: '34853f', foundBy: 'INPUT' });
});

test('without an FN in the request, the FN the Firmenbuch check found is used', async () => {
  const fb = firmenbuch({ state: 'VALID', details: { fn: '34853f', name: 'PORR Bau GmbH' } });
  assert.deepEqual(await resolveFn({ fn: null, firmenbuch: fb }), { fn: '34853f', foundBy: 'FIRMENBUCH' });
});

test('a deleted company (Firmenbuch INVALID) is still searched in GISA by its FN', async () => {
  const fb = firmenbuch({ state: 'INVALID', details: { fn: '34853f', registration: { status: 'DELETED' } } });
  assert.equal((await resolveFn({ fn: null, firmenbuch: fb })).fn, '34853f');
});

test('no FN anywhere is NOT_FOUND with a reason, without calling GISA', async () => {
  const fb = firmenbuch({ state: 'NOT_FOUND', details: { reason: 'No active company named "X"' } });
  const result = await createGisaAdapter(env).check({ vat: 'ATU12345678', fn: null, firmenbuch: fb });
  assert.deepEqual(result, { state: 'NOT_FOUND', details: { reason: 'No Firmenbuch number to search GISA with' } });
});

test('when the Firmenbuch did not answer and no FN was entered, GISA throws (-> UNAVAILABLE)', async () => {
  const fb = firmenbuch({ state: 'UNAVAILABLE', details: { reason: 'offline' } });
  await assert.rejects(resolveFn({ fn: null, firmenbuch: fb }), /Firmenbuch check did not answer/);
});

test('missing configuration throws (-> UNAVAILABLE)', async () => {
  const query = { vat: 'ATU12345678', fn: '34853f', firmenbuch: firmenbuch(null) };
  await assert.rejects(createGisaAdapter({}).check(query), /GISA_URL is not configured/);
  await assert.rejects(createGisaAdapter({ GISA_URL: env.GISA_URL }).check(query), /GISA_API_KEY is not configured/);
});

test('runChecks hands the Firmenbuch result to GISA and calls the Firmenbuch only once', async () => {
  let firmenbuchCalls = 0;
  let gisaQuery;
  const adapters = [
    { source: 'VIES', check: async () => ({ state: 'VALID', details: { name: 'PORR Bau GmbH' } }) },
    {
      source: 'FIRMENBUCH',
      check: async () => {
        firmenbuchCalls += 1;
        return { state: 'VALID', details: { fn: '34853f' } };
      },
    },
    {
      source: 'GISA',
      check: async (query) => {
        gisaQuery = query;
        return { state: 'VALID', details: { fn: (await resolveFn(query)).fn } };
      },
    },
  ];
  const results = await runChecks(adapters, { vat: 'ATU14490102', fn: null });
  assert.equal(firmenbuchCalls, 1);
  assert.equal(results.find((row) => row.source === 'FIRMENBUCH').details.fn, '34853f');
  assert.equal(results.find((row) => row.source === 'GISA').details.fn, '34853f');
  assert.equal((await gisaQuery.firmenbuch).state, 'VALID');
});

test('for a partner outside Austria neither Firmenbuch nor GISA is called', async () => {
  let called = false;
  const adapters = ['FIRMENBUCH', 'GISA'].map((source) => ({
    source,
    check: async () => {
      called = true;
      return { state: 'VALID' };
    },
  }));
  const results = await runChecks(adapters, { vat: 'DE123456789', fn: null });
  assert.equal(called, false);
  assert.deepEqual(results.map((row) => row.state), ['NOT_APPLICABLE', 'NOT_APPLICABLE']);
});
