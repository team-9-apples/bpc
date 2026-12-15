// SCRUM-44 / SI-05: GISA is searched by FN. The FN comes from the request or,
// if none was entered, from the Firmenbuch check.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runChecks } from '../src/adapters/index.js';
import {
  buildDetailRequest,
  buildSearchRequest,
  createGisaAdapter,
  parseDetailResponse,
  parseSearchResponse,
  resolveFn,
} from '../src/adapters/gisa.js';

const env = { GISA_URL: 'https://gisa.test/GisaPublicV2.svc/soap', GISA_API_KEY: 'test-key' };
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

// --- The GISA query (SearchPersonJur by FN) ---

// Real answer for FN 34853f (PORR AG, 28 licences), saved on 30 Nov 2026. Public register data, no key.
const porr = readFileSync(new URL('./fixtures/gisa-search-porr.xml', import.meta.url), 'utf8');

const envelope = (result) =>
  '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
  '<SearchPersonJurResponse xmlns="http://gisa.wien.gv.at/public_svc/V2">' +
  `<SearchPersonJurResult>${result}</SearchPersonJurResult>` +
  '</SearchPersonJurResponse></s:Body></s:Envelope>';

const keyError = envelope(
  '<MeldungListe xmlns=""><Meldung><Code>300</Code><Beschreibung>API-Key nicht gefunden oder abgelaufen</Beschreibung>' +
    '<Meldungsart>Fehler</Meldungsart></Meldung></MeldungListe><Returncode xmlns="">ERROR</Returncode>',
);

// SCRUM-109: a GetGewerbeV2 answer with no persons at all.
const noPersons =
  '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
  '<GetGewerbeV2Response xmlns="http://gisa.wien.gv.at/public_svc/V2"><GetGewerbeV2Result>' +
  '<Returncode xmlns="">OK</Returncode><Gewerbe xmlns=""><GISAZahl>1</GISAZahl></Gewerbe>' +
  '</GetGewerbeV2Result></GetGewerbeV2Response></s:Body></s:Envelope>';

// A fake fetch that records every request. The search (SearchPersonJur) gets `xml`;
// each licence lookup (GetGewerbeV2) gets detail(gisaNumber), by default no persons.
function fakeFetch(xml, status = 200, detail = () => new Response(noPersons)) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (init.headers.SOAPAction.includes('GetGewerbeV2')) return detail(/<GISAZahl>(\d+)</.exec(init.body)?.[1]);
    return new Response(xml, { status });
  };
  return { fetch, calls };
}
const searches = (calls) => calls.filter((call) => call.init.headers.SOAPAction.includes('SearchPersonJur'));

const query = { vat: 'ATU14490102', fn: '34853f', firmenbuch: firmenbuch(null) };

test('the request searches by FN with the key, in the order the WSDL expects', () => {
  const xml = buildSearchRequest({ apiKey: 'a&b', fn: '34853f' });
  assert.match(xml, /<v2:SearchPersonJur xmlns:v2="http:\/\/gisa\.wien\.gv\.at\/public_svc\/V2"><v2:input>/);
  assert.match(xml, /<Apikey>a&amp;b<\/Apikey><Firmenbuchnummer>34853f<\/Firmenbuchnummer><SearchAuslVermittler>false/);
});

test('a company with business licences is VALID with the list of licences', async () => {
  const { fetch, calls } = fakeFetch(porr);
  const result = await createGisaAdapter(env, { fetch }).check(query);

  assert.equal(result.state, 'VALID');
  assert.equal(result.details.fn, '34853f');
  assert.equal(result.details.foundBy, 'INPUT');
  assert.equal(result.details.name, 'PORR AG');
  assert.equal(result.details.licenceCount, 28);
  assert.equal(result.details.licences.length, 28);
  assert.deepEqual(result.details.licences[0], {
    gisaNumber: '10403006',
    wording: 'Bauträger gem. § 128 Z 11 GewO 1973',
    site: '1100 Wien',
    persons: [],
  });

  assert.equal(searches(calls).length, 1);
  assert.equal(calls[0].url, env.GISA_URL);
  assert.equal(calls[0].init.headers.SOAPAction, '"http://gisa.wien.gv.at/public_svc/V2/IGisaPublic/SearchPersonJur"');
  assert.match(calls[0].init.body, /<Apikey>test-key<\/Apikey><Firmenbuchnummer>34853f</);
});

test('licence texts are decoded and double spaces are collapsed', () => {
  const wordings = parseSearchResponse(porr, '34853f').map((licence) => licence.wording);
  assert.ok(wordings.includes('Ingenieurbüros (Beratende Ingenieure) auf dem Fachgebiet Vermessungswesen'));
  assert.ok(wordings.every((wording) => !/&#x|\s{2}/.test(wording)));
});

test('GISA pads the FN with zeros (034853f), which still matches 34853f', () => {
  assert.equal(parseSearchResponse(porr, '34853f').length, 28);
});

test('licences of a company with another FN are ignored', () => {
  assert.equal(parseSearchResponse(porr, '12345a').length, 0);
});

test('per licence only GISA number, wording, site and the responsible persons are kept', async () => {
  const { fetch } = fakeFetch(porr);
  const { details } = await createGisaAdapter(env, { fetch }).check(query);
  for (const licence of details.licences) {
    assert.deepEqual(Object.keys(licence), ['gisaNumber', 'wording', 'site', 'persons']);
  }
});

test('no licences registered is NOT_FOUND with a reason', async () => {
  const { fetch } = fakeFetch(envelope('<GewerbeListe xmlns=""/>'));
  const result = await createGisaAdapter(env, { fetch }).check(query);
  assert.deepEqual(result, {
    state: 'NOT_FOUND',
    details: { fn: '34853f', foundBy: 'INPUT', reason: 'No business licence registered in GISA for FN 34853f' },
  });
});

test('the FN from the Firmenbuch check is used and reported as such', async () => {
  const { fetch, calls } = fakeFetch(porr);
  const fb = firmenbuch({ state: 'VALID', details: { fn: '34853f' } });
  const result = await createGisaAdapter(env, { fetch }).check({ vat: 'ATU14490102', fn: null, firmenbuch: fb });
  assert.equal(result.details.foundBy, 'FIRMENBUCH');
  assert.match(searches(calls)[0].init.body, /<Firmenbuchnummer>34853f</);
});

test('an unknown or expired key (GISA code 300) throws (-> UNAVAILABLE) without the key in the message', async () => {
  const { fetch } = fakeFetch(keyError);
  const error = await createGisaAdapter(env, { fetch }).check(query).catch((e) => e);
  assert.match(error.message, /300: API-Key nicht gefunden oder abgelaufen/);
  assert.doesNotMatch(error.message, /test-key/);
});

test('spaces around the key in the configuration are removed', async () => {
  const { fetch, calls } = fakeFetch(porr);
  await createGisaAdapter({ ...env, GISA_API_KEY: ' test-key\n' }, { fetch }).check(query);
  for (const call of calls) assert.match(call.init.body, /<Apikey>test-key<\/Apikey>/);
});

test('an HTTP error, a SOAP fault or an unknown answer throws (-> UNAVAILABLE)', async () => {
  const check = (xml, status) => createGisaAdapter(env, fakeFetch(xml, status)).check(query);
  await assert.rejects(check('Service Unavailable', 503), /GISA answered HTTP 503/);
  await assert.rejects(check('<s:Envelope><s:Body><s:Fault><faultstring>Bad</faultstring></s:Fault></s:Body></s:Envelope>', 500), /GISA service fault: Bad/);
  await assert.rejects(check('<html>maintenance</html>', 200), /no SearchPersonJurResult/);
});

test('runChecks reports a GISA error as UNAVAILABLE', async () => {
  const { fetch } = fakeFetch(keyError);
  const [result] = await runChecks([createGisaAdapter(env, { fetch })], query);
  assert.equal(result.source, 'GISA');
  assert.equal(result.state, 'UNAVAILABLE');
});

// --- SCRUM-109 / CR-13: responsible persons of each licence (GetGewerbeV2) ---

// Built from the GetGewerbeV2 types in the public WSDL (GisaPublicV2.svc?singleWsdl),
// with invented people. It has the fields we must NOT keep: birth date, person ID,
// the site's street, a past managing director (Historie) and a past tenant.
const detail = readFileSync(new URL('./fixtures/gisa-detail-persons.xml', import.meta.url), 'utf8');
const NOW = new Date('2026-12-10T12:00:00Z');

test('the licence lookup asks GetGewerbeV2 by GISA number, key first as the WSDL expects', () => {
  const xml = buildDetailRequest({ apiKey: 'a&b', gisaNumber: '10403006' });
  assert.match(xml, /<v2:GetGewerbeV2 xmlns:v2="http:\/\/gisa\.wien\.gv\.at\/public_svc\/V2"><v2:input>/);
  assert.match(xml, /<Apikey>a&amp;b<\/Apikey><GISAZahl>10403006<\/GISAZahl><\/v2:input>/);
});

test('GISA returns the responsible persons of a licence with name and role', () => {
  assert.deepEqual(parseDetailResponse(detail, { now: NOW }), [
    { name: 'DI Erika Musterfrau MSc', role: 'MANAGING_DIRECTOR' },
    { name: 'Max Mustermann', role: 'TENANT' },
    { name: 'Anna Beispiel', role: 'TENANT_MANAGING_DIRECTOR' },
  ]);
});

test('past managing directors and tenants whose lease has ended are left out', () => {
  const names = parseDetailResponse(detail, { now: NOW }).map((person) => person.name);
  assert.ok(!names.includes('Otto Altmann'), 'Historie');
  assert.ok(!names.includes('Vera Vormals'), 'ended tenant');
});

test('a managing director whose function ends in the future is still listed', () => {
  const later = detail.replace(
    '<RechtswirksamAb>2015-01-01T00:00:00</RechtswirksamAb><EndigungDatum i:nil="true"/>',
    '<RechtswirksamAb>2015-01-01T00:00:00</RechtswirksamAb><EndigungDatum>2027-06-30T00:00:00</EndigungDatum>',
  );
  assert.equal(parseDetailResponse(later, { now: NOW })[0].role, 'MANAGING_DIRECTOR');
});

test('a tenant that is a company is listed with its company name', () => {
  const company = detail.replace(
    /<Paechter><NatPerson>[\s\S]*?<\/NatPerson>/,
    '<Paechter><NatPerson i:nil="true"/><JurPerson><Firmenname>Pacht GmbH</Firmenname></JurPerson>',
  );
  assert.deepEqual(parseDetailResponse(company, { now: NOW })[1], { name: 'Pacht GmbH', role: 'TENANT' });
});

test('a GISA error in the licence lookup throws, like in the search', () => {
  const error = detail.replace('<Returncode xmlns="">OK</Returncode>', '<Returncode xmlns="">ERROR</Returncode>');
  assert.throws(() => parseDetailResponse(error), /GISA answered with an error/);
  assert.throws(() => parseDetailResponse('<html/>'), /no GetGewerbeV2Result/);
});

test('the check stores name and role per person and nothing else about them (CMP-01)', async () => {
  const { fetch, calls } = fakeFetch(porr, 200, () => new Response(detail));
  const result = await createGisaAdapter(env, { fetch, now: () => NOW }).check(query);

  assert.equal(result.state, 'VALID');
  assert.equal(calls.length, 1 + 28, 'one search and one lookup per licence');
  const lookups = calls.filter((call) => call.init.headers.SOAPAction === '"http://gisa.wien.gv.at/public_svc/V2/IGisaPublic/GetGewerbeV2"');
  assert.equal(lookups.length, 28);
  assert.match(lookups[0].init.body, /<GISAZahl>10403006<\/GISAZahl>/);

  for (const licence of result.details.licences) {
    for (const person of licence.persons) assert.deepEqual(Object.keys(person).sort(), ['name', 'role']);
  }
  // What goes into check_results.details: no birth date, person ID, street or past persons.
  const stored = JSON.stringify(result.details);
  for (const secret of ['1970', 'GebDatum', '4711', 'PersonID', 'Musterstraße', 'Altmann', 'Vormals']) {
    assert.ok(!stored.includes(secret), `${secret} must not be stored`);
  }
});

test('when the lookup of one licence fails, its persons are null and the licences stay VALID', async () => {
  const broken = new Set(['21554940', '21658969']);
  const answer = (gisaNumber) => {
    if (broken.has(gisaNumber)) return new Response('Service Unavailable', { status: 503 });
    return new Response(detail);
  };
  const { fetch } = fakeFetch(porr, 200, answer);
  const { state, details } = await createGisaAdapter(env, { fetch, now: () => NOW }).check(query);

  assert.equal(state, 'VALID');
  assert.equal(details.licences.length, 28);
  for (const licence of details.licences) {
    if (broken.has(licence.gisaNumber)) assert.equal(licence.persons, null, licence.gisaNumber);
    else assert.equal(licence.persons.length, 3, licence.gisaNumber);
  }
});

test('lookups that would pass the time limit are skipped, so the licence list is not lost', async () => {
  const slow = () => new Promise((resolve) => setTimeout(() => resolve(new Response(detail)), 50));
  const { fetch, calls } = fakeFetch(porr, 200, slow);
  const started = Date.now();
  const { state, details } = await createGisaAdapter(env, { fetch, personsDeadlineMs: 120 }).check(query);

  assert.equal(state, 'VALID');
  assert.equal(details.licences.length, 28);
  assert.ok(Date.now() - started < 1000);
  assert.ok(calls.length < 1 + 28, 'not every licence was looked up');
  assert.ok(details.licences.some((licence) => licence.persons === null));
});

test('at most 4 licence lookups run at the same time', async () => {
  let running = 0;
  let most = 0;
  const counted = async () => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return new Response(detail);
  };
  const { fetch } = fakeFetch(porr, 200, counted);
  await createGisaAdapter(env, { fetch }).check(query);
  assert.equal(most, 4);
});
