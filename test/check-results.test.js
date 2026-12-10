// SCRUM-109 (FR-CHK-04, FR-CHK-07, CR-13): the check results are shown in plain
// words, one block per source, never as JSON. public/app-shell.js runs here
// against a very small fake DOM (no browser needed).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
  }
  append(...nodes) {
    this.childNodes.push(...nodes.map((node) => (node instanceof FakeElement ? node : String(node))));
  }
  replaceChildren(...nodes) {
    this.childNodes = [];
    this.append(...nodes);
  }
  addEventListener() {}
  set textContent(value) {
    this.childNodes = [String(value)];
  }
  get textContent() {
    return this.childNodes.map((node) => (typeof node === 'string' ? node : node.textContent)).join('');
  }
  // Every element below this one with the given tag name.
  all(tag) {
    const found = [];
    for (const node of this.childNodes) {
      if (typeof node === 'string') continue;
      if (node.tagName === tag.toUpperCase()) found.push(node);
      found.push(...node.all(tag));
    }
    return found;
  }
}

// Loads i18n.js and app-shell.js like a browser in the given language would.
function loadShell(language = 'en') {
  const window = {};
  const document = { documentElement: {}, title: '', createElement: (tag) => new FakeElement(tag), getElementById: () => null };
  const context = { window, document, navigator: { language }, location: { pathname: '/app/request.html' } };
  vm.createContext(context);
  vm.runInContext(read('public/i18n.js'), context);
  vm.runInContext(read('public/app-shell.js'), context);
  return window.appShell;
}

const at = '2026-12-10T11:05:00.000Z';
const CHECKS = [
  { source: 'VIES', state: 'UNAVAILABLE', details: { reason: 'No answer within 10000 ms' }, queriedAt: at },
  { source: 'BMF', state: 'VALID', details: { list: { fetchedAt: '2026-12-10T04:00:00.000Z', publishedAt: null } }, queriedAt: at },
  { source: 'HFU', state: 'NOT_FOUND', details: { uid: 'ATU14490102', name: null, stichtag: '2026-12-10', reason: 'not on the HFU list' }, queriedAt: at },
  {
    source: 'FIRMENBUCH',
    state: 'VALID',
    details: {
      registration: { status: 'REGISTERED' },
      fn: '34853f',
      name: 'Muster Bau AG',
      address: 'Musterstraße 1, 1100 Wien',
      legalForm: 'Aktiengesellschaft',
      managers: [{ name: 'Erika Musterfrau', role: 'VORSTAND', code: 'VS' }],
      owners: [{ name: 'Holding GmbH', role: 'GESELLSCHAFTER', code: 'GS' }],
      dataAge: { queriedAt: '2026-12-10T12:05:00+01:00', stichtag: '2026-12-10', lastRegisterEntry: '2026-11-02' },
      foundBy: 'FN',
    },
    queriedAt: at,
  },
  {
    source: 'GISA',
    state: 'VALID',
    details: {
      fn: '34853f',
      foundBy: 'INPUT',
      name: 'Muster Bau AG',
      licenceCount: 3,
      licences: [
        {
          gisaNumber: '10403006',
          wording: 'Baumeister',
          site: '1100 Wien',
          persons: [
            { name: 'DI Erika Musterfrau MSc', role: 'MANAGING_DIRECTOR' },
            { name: 'Max Mustermann', role: 'TENANT' },
          ],
        },
        { gisaNumber: '21554940', wording: 'Elektrotechniker', site: '7111 Parndorf', persons: null },
        { gisaNumber: '21658969', wording: 'Maler', site: '1100 Wien', persons: [] },
      ],
    },
    queriedAt: at,
  },
];

const blockOf = (view, source) => view.all('section').find((block) => block.all('h3')[0].textContent.includes(source));

test('one block per source, with the result as a word and the time of the query', () => {
  const view = loadShell('en').checkResults(CHECKS);
  const blocks = view.all('section');
  assert.equal(blocks.length, 5);
  assert.deepEqual(blocks.map((b) => b.all('h3')[0].textContent), [
    'EU VAT number (VIES)',
    'Fake company list (BMF)',
    'Liability-free list (HFU)',
    'Company register (Firmenbuch)',
    'Business licences (GISA)',
  ]);
  assert.deepEqual(blocks.map((b) => b.all('strong')[0].textContent), ['Source unavailable', 'Valid', 'Not found', 'Valid', 'Valid']);
  for (const block of blocks) assert.match(block.textContent, /queried on 10 Dec 2026, \d{2}:05/);
});

test('nothing is shown as JSON', () => {
  const text = loadShell('en').checkResults(CHECKS).textContent;
  assert.doesNotMatch(text, /[{}[\]"]|\[object Object\]|null|undefined/);
});

test('UNAVAILABLE and NOT_FOUND show their reason as a sentence', () => {
  const view = loadShell('en').checkResults(CHECKS);
  assert.match(blockOf(view, 'VIES').textContent, /The source could not be checked\. Reason: No answer within 10000 ms\./);
  assert.match(blockOf(view, 'HFU').textContent, /The source has no entry for this partner\. Reason: Not on the HFU list\./);
});

test('Firmenbuch shows name, address, legal form, status, managers, owners and data age as lists', () => {
  const block = blockOf(loadShell('en').checkResults(CHECKS), 'Firmenbuch');
  const text = block.textContent;
  for (const part of ['Muster Bau AG', 'Musterstraße 1, 1100 Wien', 'Aktiengesellschaft', 'Registered', 'Data age', 'Last register entry']) {
    assert.ok(text.includes(part), part);
  }
  const items = block.all('li').map((li) => li.textContent);
  assert.deepEqual(items, ['Erika Musterfrau – VORSTAND', 'Holding GmbH – GESELLSCHAFTER']);
});

test('GISA shows each licence with wording, GISA number, site and its responsible persons by name and role', () => {
  const block = blockOf(loadShell('en').checkResults(CHECKS), 'GISA');
  const licences = block.all('ul')[0].childNodes;
  assert.equal(licences.length, 3);
  assert.match(licences[0].textContent, /^BaumeisterGISA number 10403006 · 1100 Wien/);
  assert.deepEqual(licences[0].all('li').map((li) => li.textContent), [
    'DI Erika Musterfrau MSc – Managing director under trade law',
    'Max Mustermann – Tenant of the licence',
  ]);
  assert.match(licences[1].textContent, /The responsible persons could not be loaded from GISA\./);
  assert.match(licences[2].textContent, /GISA names no responsible person for this licence\./);
});

test('the result view is in German for a German browser', () => {
  const block = blockOf(loadShell('de-AT').checkResults(CHECKS), 'GISA');
  assert.equal(block.all('h3')[0].textContent, 'Gewerbeberechtigungen (GISA)');
  assert.match(block.textContent, /Gültig · abgefragt am/);
  assert.match(block.textContent, /DI Erika Musterfrau MSc – Gewerberechtliche:r Geschäftsführer:in/);
  assert.match(block.textContent, /GISA-Zahl 10403006/);
});

test('the request details page shows the checks as result blocks, not as a table', () => {
  const view = loadShell('en').details({ id: 'r1', status: 'COMPLETED', checks: CHECKS });
  assert.equal(view.all('section').length, 5);
  assert.equal(view.all('table').length, 0);
});

test('the start-check page uses the same result view (SCRUM-106)', () => {
  const page = read('public/app/start-check.html');
  assert.match(page, /result\.replaceChildren\(checkResults\(request\.checks\)\)/);
});
