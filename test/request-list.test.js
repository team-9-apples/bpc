// SCRUM-117 (FR-DOC-03): the request list does not show internal IDs
// (userId, apiTokenId), keeps the request number and the details link, and
// shows the status as a word. These tests run the script of
// public/app/requests.html with the real texts from public/i18n.js and a fake
// API, and look at the rows the page hands to the table.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const i18nSource = read('public/i18n.js');
const html = read('public/app/requests.html');
// The page's own script: the <script> block without a src.
const pageScript = html.match(/<script>([\s\S]*?)<\/script>/)[1];

// The texts in a language, as public/i18n.js picks them in the browser.
function texts(language) {
  const window = {};
  vm.runInNewContext(i18nSource, { window, document: { documentElement: {} }, navigator: { language } });
  return window.i18n.t;
}

// Two requests as GET /api/requests sends them (see listRequests in src/tenant.js).
const API_REQUESTS = [
  {
    id: 1001, userId: 10, requestedBy: 'Anna Huber', apiTokenId: 100, vat: 'ATU12345678', fn: '123456a',
    status: 'COMPLETED', overallStatus: 'ISSUE_FOUND', startedAt: '2026-12-03T09:52:00.000Z', completedAt: '2026-12-03T09:52:05.000Z',
  },
  {
    id: 1002, userId: 11, requestedBy: 'Ben Gruber', apiTokenId: null, vat: 'DE123456789', fn: null,
    status: 'RUNNING', overallStatus: null, startedAt: '2026-12-03T10:00:00.000Z', completedAt: null,
  },
];

// Runs the page script and returns what it shows: the rows and links passed to
// table(), or the paragraph shown instead.
async function openPage({ language = 'en', response = { ok: true, body: { requests: API_REQUESTS } } } = {}) {
  const t = texts(language);
  const shown = { rows: null, links: null, message: null };
  const content = { replaceChildren: (child) => { if (child?.tag === 'p') shown.message = child.textContent; } };
  const appShell = {
    t,
    start: () => {},
    el: (tag, props = {}) => ({ tag, ...props }),
    table: (rows, linkFor) => {
      shown.rows = rows;
      shown.links = rows.map(linkFor);
      return { tag: 'table' };
    },
  };
  const fetch = async (url) => {
    assert.equal(url, '/api/requests');
    if (!response) throw new Error('offline');
    return { ok: response.ok, json: async () => response.body };
  };
  const document = { getElementById: (id) => (id === 'content' ? content : {}) };
  vm.runInNewContext(pageScript, { appShell, fetch, document, encodeURIComponent });
  await new Promise((resolve) => setImmediate(resolve)); // let loadList() finish
  return shown;
}

test('the request list does not show userId or apiTokenId', async () => {
  const { rows } = await openPage();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal('userId' in row, false);
    assert.equal('apiTokenId' in row, false);
  }
});

test('the request number, who requested it, VAT number and FN stay', async () => {
  const { rows } = await openPage();
  assert.equal(rows[0].id, 1001);
  assert.equal(rows[0].requestedBy, 'Anna Huber');
  assert.equal(rows[0].vat, 'ATU12345678');
  assert.equal(rows[0].fn, '123456a');
});

test('each row keeps its link to the request details', async () => {
  const { links } = await openPage();
  assert.deepEqual(links, ['/app/request.html?id=1001', '/app/request.html?id=1002']);
});

test('the status is shown as a word, and a running request shows Running', async () => {
  const { rows } = await openPage();
  assert.equal(rows[0].overallStatus, 'Issue found');
  assert.equal(rows[1].overallStatus, 'Running');
  assert.equal('status' in rows[0], false, 'no second, raw status column');
});

test('the status words are German for German users', async () => {
  const { rows } = await openPage({ language: 'de' });
  assert.equal(rows[0].overallStatus, 'Auffälligkeit gefunden');
  assert.equal(rows[1].overallStatus, 'Läuft');
});

test('every overall status the API can send has a word', async () => {
  const t = texts('en');
  for (const overallStatus of ['COMPLETE', 'INCOMPLETE', 'ISSUE_FOUND']) {
    const { rows } = await openPage({ response: { ok: true, body: { requests: [{ ...API_REQUESTS[0], overallStatus }] } } });
    assert.equal(rows[0].overallStatus, t.overallStatuses[overallStatus]);
    assert.notEqual(rows[0].overallStatus, overallStatus, `${overallStatus} is shown as a code`);
  }
});

test('an error from the API or no connection shows the error text', async () => {
  const t = texts('en');
  assert.equal((await openPage({ response: { ok: false, body: {} } })).message, t.error);
  assert.equal((await openPage({ response: null })).message, t.error);
});

// ---- SCRUM-116: headers as words and dates in Vienna local time ----

test('dates and times are shown in Vienna local time, not as UTC', async () => {
  const { rows } = await openPage();
  // 09:52 UTC in December (winter time, UTC+1) is 10:52 in Vienna.
  assert.equal(rows[0].startedAt, '03.12.2026, 10:52');
  assert.equal(rows[0].completedAt, '03.12.2026, 10:52');
  assert.equal(rows[1].startedAt, '03.12.2026, 11:00');
});

test('summer time is handled: 22:30 UTC on 1 July is 00:30 on 2 July in Vienna', async () => {
  const summer = { ...API_REQUESTS[0], startedAt: '2026-07-01T22:30:00.000Z' };
  const { rows } = await openPage({ response: { ok: true, body: { requests: [summer] } } });
  assert.equal(rows[0].startedAt, '02.07.2026, 00:30');
});

test('a running request has an empty Completed cell', async () => {
  const { rows } = await openPage();
  assert.equal(rows[1].completedAt, '');
});

test('every column has a heading in English and German, not a field name', async () => {
  const { rows } = await openPage();
  for (const language of ['en', 'de']) {
    const { fields } = texts(language);
    for (const column of Object.keys(rows[0])) {
      assert.ok(fields[column], `${language}: no heading for ${column}`);
      assert.notEqual(fields[column], column, `${language}: ${column} is shown as a field name`);
    }
  }
});

