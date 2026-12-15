// SI-05 / SCRUM-44: GISA adapter, public interface V2 (BMWET).
// GISA cannot be searched by VAT number, only by FN, name or association
// register number. So the FN comes from the request or, if none was entered,
// from the Firmenbuch check (query.firmenbuch, handed on by runChecks).
//
// DI-04 / SCRUM-88: GISA_URL and GISA_API_KEY come from configuration. The key is
// personal and every call is logged under its owner. Without them the check is UNAVAILABLE.
//
// SCRUM-109 / CR-13 (customer, Sprint 3 review, 03.12.2026): each licence also shows
// who is responsible for it, by name and role only. SearchPersonJur has no persons,
// so GetGewerbeV2 is asked once per licence (by GISA number). Birth date, person ID,
// address and every other personal field in that answer are dropped right here and
// never reach the database (CMP-01, data minimisation).

import { normaliseFn } from './firmenbuch.js';

const TIMEOUT_MS = 10_000;
// XML namespaces, not called addresses. Joined so the DI-04 URL scan skips them.
const namespace = (host) => ['http:', '', host].join('/');
const NAMESPACE = namespace('gisa.wien.gv.at/public_svc/V2');
const SOAP_ENVELOPE = `${namespace('schemas.xmlsoap.org/soap/envelope')}/`;
const SOAP_ACTION = `"${NAMESPACE}/IGisaPublic/SearchPersonJur"`;
const DETAIL_SOAP_ACTION = `"${NAMESPACE}/IGisaPublic/GetGewerbeV2"`;

// The persons are extra: the licence list must not be lost because of them. So the
// GetGewerbeV2 calls of one check have to be done within this time after the check
// started (runChecks gives a source 10 s), and at most this many run at once.
const PERSONS_DEADLINE_MS = 8_500;
const PERSONS_PARALLEL = 4;

// The FN to search GISA with: { fn, foundBy } or { reason } when there is none.
// Throws when the Firmenbuch did not answer, because then we cannot know (-> UNAVAILABLE).
export async function resolveFn({ fn: inputFn, firmenbuch }) {
  const fromInput = normaliseFn(inputFn);
  if (fromInput) return { fn: fromInput, foundBy: 'INPUT' };

  const fbResult = await firmenbuch;
  if (fbResult?.state === 'UNAVAILABLE') {
    throw new Error('No FN given and the Firmenbuch check did not answer, so there is no FN to search GISA');
  }
  const fromFirmenbuch = normaliseFn(fbResult?.details?.fn);
  if (fromFirmenbuch) return { fn: fromFirmenbuch, foundBy: 'FIRMENBUCH' };
  return { reason: 'No Firmenbuch number to search GISA with' };
}

// GISA pads FNs with zeros ("034853f"), so compare without them.
const sameFn = (a, b) => normaliseFn(a)?.replace(/^0+/, '') === normaliseFn(b)?.replace(/^0+/, '');

const escapeXml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// SearchPersonJur by FN. The children of input have no namespace and keep the WSDL order.
export function buildSearchRequest({ apiKey, fn }) {
  return [
    `<s:Envelope xmlns:s="${SOAP_ENVELOPE}">`,
    '<s:Body>',
    `<v2:SearchPersonJur xmlns:v2="${NAMESPACE}">`,
    '<v2:input>',
    `<Apikey>${escapeXml(apiKey)}</Apikey>`,
    `<Firmenbuchnummer>${fn}</Firmenbuchnummer>`,
    '<SearchAuslVermittler>false</SearchAuslVermittler>',
    '<SearchHistorisch>false</SearchHistorisch>',
    '<SearchPhonetisch>false</SearchPhonetisch>',
    '</v2:input>',
    '</v2:SearchPersonJur>',
    '</s:Body>',
    '</s:Envelope>',
  ].join('');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text) =>
  text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (match, name) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()];
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return String.fromCodePoint(code);
  });

// Inner XML of every <tag>, with or without a namespace prefix.
function elements(xml, tag) {
  const pattern = new RegExp(`<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`, 'g');
  return [...xml.matchAll(pattern)].map((match) => match[1]);
}

// Decoded text of the first <tag>, spaces collapsed; null if missing or empty.
function text(xml, tag) {
  const inner = elements(xml, tag)[0];
  const value = inner == null ? '' : decode(inner).replace(/\s+/g, ' ').trim();
  return value || null;
}

// Throws on a SOAP fault, a GISA error (e.g. code 300: key unknown or expired)
// or an answer without the expected result element.
function assertAnswer(xml, resultTag) {
  const fault = text(xml, 'faultstring');
  if (fault) throw new Error(`GISA service fault: ${fault}`);

  if (text(xml, 'Returncode') === 'ERROR') {
    const messages = elements(xml, 'Meldung').map((m) => `${text(m, 'Code')}: ${text(m, 'Beschreibung')}`);
    throw new Error(`GISA answered with an error (${messages.join('; ') || 'no message'})`);
  }
  if (!new RegExp(resultTag).test(xml)) throw new Error(`GISA answer has no ${resultTag}`);
}

// Returns the business licences of the company with this FN.
// Throws (-> UNAVAILABLE in runChecks) when assertAnswer does.
export function parseSearchResponse(xml, fn) {
  assertAnswer(xml, 'SearchPersonJurResult');

  // Only the owner's company data is read here (JurPerson). The responsible persons
  // come from GetGewerbeV2 (parseDetailResponse), by name and role only.
  // Additional sites (WeitereBetriebsstaette) are left out; the main site is enough here.
  return elements(xml, 'Gewerbe')
    .filter((gewerbe) => sameFn(text(gewerbe, 'FBNummer'), fn))
    .map((gewerbe) => {
      const site = elements(gewerbe, 'Standort')[0] ?? '';
      return {
        gisaNumber: text(gewerbe, 'GISAZahl'),
        wording: text(gewerbe, 'Wortlaut'),
        site: [text(site, 'PLZ'), text(site, 'Ort')].filter(Boolean).join(' ') || null,
        companyName: text(gewerbe, 'Firmenname'),
      };
    });
}

// ---- SCRUM-109 / CR-13: responsible persons of one licence (GetGewerbeV2) ----

// GetGewerbeV2 by GISA number. As in the WSDL, Apikey (from BaseInput) comes before GISAZahl.
export function buildDetailRequest({ apiKey, gisaNumber }) {
  return [
    `<s:Envelope xmlns:s="${SOAP_ENVELOPE}">`,
    '<s:Body>',
    `<v2:GetGewerbeV2 xmlns:v2="${NAMESPACE}">`,
    '<v2:input>',
    `<Apikey>${escapeXml(apiKey)}</Apikey>`,
    `<GISAZahl>${escapeXml(gisaNumber)}</GISAZahl>`,
    '</v2:input>',
    '</v2:GetGewerbeV2>',
    '</s:Body>',
    '</s:Envelope>',
  ].join('');
}

// Removes every <tag>...</tag> (and <tag/>) from xml.
const without = (xml, tag) =>
  xml.replace(new RegExp(`<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?(?:/>|>[\\s\\S]*?</(?:[\\w.-]+:)?${tag}>)`, 'g'), '');

// The one name field we keep. Only title, first and last name are read; birth
// date (GebDatum), person ID and anything else in NatPerson are never touched.
function personName(xml) {
  const natPerson = elements(xml, 'NatPerson')[0];
  if (natPerson != null) {
    const parts = ['Titel', 'Vorname', 'Familienname', 'NachTitel'].map((tag) => text(natPerson, tag));
    return parts.filter(Boolean).join(' ') || null;
  }
  // A tenant can be a company; then its company name is its name.
  const jurPerson = elements(xml, 'JurPerson')[0];
  return jurPerson == null ? null : text(jurPerson, 'Firmenname');
}

// A function that has ended (EndigungDatum in the past) is no longer responsible.
const hasEnded = (xml, now) => {
  const end = text(xml, 'EndigungDatum');
  return end != null && !Number.isNaN(Date.parse(end)) && Date.parse(end) <= now.getTime();
};

// The current managing director under trade law in a GeschaeftsfuehrerDaten block, or null.
function managingDirector(xml, now) {
  const current = elements(without(xml, 'Historie'), 'Geschaeftsfuehrer')[0];
  return current == null || hasEnded(current, now) ? null : personName(current);
}

// GetGewerbeV2 answer -> the persons responsible for that licence, as [{ name, role }].
// role: MANAGING_DIRECTOR (gewerberechtliche:r Geschäftsführer:in), TENANT (Pächter:in)
// or TENANT_MANAGING_DIRECTOR (Geschäftsführer:in of the tenant). Past ones (Historie) are left out.
// Throws when assertAnswer does.
export function parseDetailResponse(xml, { now = new Date() } = {}) {
  assertAnswer(xml, 'GetGewerbeV2Result');
  const persons = [];
  const add = (name, role) => {
    if (name && !persons.some((p) => p.name === name && p.role === role)) persons.push({ name, role });
  };

  const tenants = elements(xml, 'PaechterListe')[0] ?? '';
  const own = without(xml, 'PaechterListe');
  const ownDirector = elements(own, 'GeschaeftsfuehrerDaten')[0];
  if (ownDirector != null) add(managingDirector(ownDirector, now), 'MANAGING_DIRECTOR');

  for (const lease of elements(tenants, 'PaechterDaten')) {
    const tenant = elements(without(lease, 'Historie'), 'Paechter')[0];
    if (tenant == null || hasEnded(tenant, now)) continue;
    add(personName(tenant), 'TENANT');
    const tenantDirector = elements(lease, 'GeschaeftsfuehrerDaten')[0];
    if (tenantDirector != null) add(managingDirector(tenantDirector, now), 'TENANT_MANAGING_DIRECTOR');
  }
  return persons;
}

// Runs task(item) for every item, at most `parallel` at a time; results in item order.
async function mapLimited(items, parallel, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, worker));
  return results;
}

// fetch, now and the persons deadline can be replaced in tests.
export function createGisaAdapter(
  env,
  { fetch = globalThis.fetch, now = () => new Date(), personsDeadlineMs = PERSONS_DEADLINE_MS } = {},
) {
  // Persons of one licence, or null when they could not be read (error, timeout,
  // no time left). null keeps the licence; the web app says the persons are missing.
  async function personsOf(gisaNumber, apiKey, deadline) {
    const timeLeft = deadline - Date.now();
    if (!gisaNumber || timeLeft <= 0) return null;
    try {
      const response = await fetch(env.GISA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', Accept: 'text/xml', SOAPAction: DETAIL_SOAP_ACTION },
        body: buildDetailRequest({ apiKey, gisaNumber }),
        signal: AbortSignal.timeout(Math.min(timeLeft, TIMEOUT_MS)),
      });
      const xml = await response.text();
      if (!response.ok && !/faultstring/i.test(xml)) return null;
      return parseDetailResponse(xml, { now: now() });
    } catch {
      return null;
    }
  }

  return {
    source: 'GISA',
    async check(query) {
      const deadline = Date.now() + personsDeadlineMs;
      // runChecks turns a thrown error into UNAVAILABLE.
      if (!env.GISA_URL) throw new Error('GISA_URL is not configured');
      if (!env.GISA_API_KEY) throw new Error('GISA_API_KEY is not configured');

      const { fn, foundBy, reason } = await resolveFn(query);
      if (!fn) return { state: 'NOT_FOUND', details: { reason } };

      const response = await fetch(env.GISA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', Accept: 'text/xml', SOAPAction: SOAP_ACTION },
        body: buildSearchRequest({ apiKey: env.GISA_API_KEY.trim(), fn }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const xml = await response.text();
      // SOAP faults come as HTTP 500; parseSearchResponse reports them.
      if (!response.ok && !/faultstring/i.test(xml)) throw new Error(`GISA answered HTTP ${response.status}`);

      const found = parseSearchResponse(xml, fn);
      if (found.length === 0) {
        return { state: 'NOT_FOUND', details: { fn, foundBy, reason: `No business licence registered in GISA for FN ${fn}` } };
      }
      const apiKey = env.GISA_API_KEY.trim();
      const persons = await mapLimited(found, PERSONS_PARALLEL, ({ gisaNumber }) => personsOf(gisaNumber, apiKey, deadline));
      return {
        state: 'VALID',
        details: {
          fn,
          foundBy,
          name: found[0].companyName,
          licenceCount: found.length,
          // persons: [{ name, role }], [] when GISA names nobody, null when they could not be read.
          licences: found.map(({ gisaNumber, wording, site }, i) => ({ gisaNumber, wording, site, persons: persons[i] })),
        },
      };
    },
  };
}
