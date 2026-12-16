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

// A form field: its value, and for a <select> the options the page put in.
const field = (value = '') => ({ value, options: [], replaceChildren(...options) { this.options = options; } });

// Runs the page script and returns what it shows: the rows and links passed to
// table(), or the paragraph shown instead. responses: what the fake API answers,
// one after the other (the last one repeats). shown.urls lists every API call;
// shown.form is the search form, and shown.submit()/reset() use it.
async function openPage({ language = 'en', response = { ok: true, body: { requests: API_REQUESTS } }, responses = [response] } = {}) {
  const t = texts(language);
  const shown = { rows: null, links: null, message: null, urls: [] };
  const content = { replaceChildren: (child) => { if (child?.tag === 'p') shown.message = child.textContent; } };
  const listeners = {};
  const form = {
    q: field(), state: field(), user: field(), from: field(), to: field(),
    addEventListener: (type, handler) => { listeners[type] = handler; },
  };
  const appShell = {
    t,
    start: () => {},
    el: (tag, props = {}) => ({ tag, ...props }),
    table: (rows, linkFor) => {
      shown.rows = rows;
      shown.links = rows.map(linkFor);
      shown.message = null;
      return { tag: 'table' };
    },
  };
  const fetch = async (url) => {
    shown.urls.push(url);
    const answer = responses[Math.min(shown.urls.length - 1, responses.length - 1)];
    if (!answer) throw new Error('offline');
    return { ok: answer.ok, status: answer.status ?? (answer.ok ? 200 : 500), json: async () => answer.body };
  };
  const document = {
    getElementById: (id) => ({ content, 'search-form': form })[id] ?? {},
    querySelectorAll: () => [],
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5)); // let loadList() finish
  vm.runInNewContext(pageScript, { appShell, fetch, document, encodeURIComponent, URLSearchParams, setTimeout });
  await settle();
  shown.form = form;
  shown.submit = async () => { listeners.submit({ preventDefault() {} }); await settle(); };
  shown.reset = async () => {
    for (const name of ['q', 'state', 'user', 'from', 'to']) form[name].value = '';
    listeners.reset();
    await settle();
  };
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

// ---- SCRUM-102: the search form ----

test('the page first loads the whole list without filters', async () => {
  const { urls } = await openPage();
  assert.deepEqual(urls, ['/api/requests']);
});

test('the status filter offers All, Running and the three overall statuses as words', async () => {
  const { form } = await openPage();
  assert.deepEqual(form.state.options.map((o) => o.value), ['', 'RUNNING', 'COMPLETE', 'INCOMPLETE', 'ISSUE_FOUND']);
  assert.deepEqual(form.state.options.map((o) => o.textContent), ['All', 'Running', 'Complete', 'Incomplete', 'Issue found']);
});

test('the user filter lists everyone who started a request, by name', async () => {
  const { form } = await openPage();
  assert.deepEqual(form.user.options.map((o) => [o.value, o.textContent]), [['', 'All'], ['10', 'Anna Huber'], ['11', 'Ben Gruber']]);
});

test('searching sends only the filled-in fields to the API', async () => {
  const page = await openPage();
  page.form.q.value = '  porr ';
  page.form.state.value = 'ISSUE_FOUND';
  await page.submit();
  assert.equal(page.urls.at(-1), '/api/requests?q=porr&state=ISSUE_FOUND');
});

test('the user and the date range are sent too; the To day is included', async () => {
  const page = await openPage();
  page.form.user.value = '10';
  page.form.from.value = '2026-12-01';
  page.form.to.value = '2026-12-03';
  await page.submit();
  const params = new URL(page.urls.at(-1), 'https://x').searchParams;
  assert.equal(params.get('user'), '10');
  // Whole days in the browser's time zone, sent as UTC: from the start of
  // 1 December up to (not including) the start of 4 December.
  assert.equal(params.get('from'), new Date('2026-12-01T00:00').toISOString());
  assert.equal(params.get('to'), new Date('2026-12-04T00:00').toISOString());
});

test('a search with no result says so instead of showing an empty table', async () => {
  const page = await openPage({ responses: [{ ok: true, body: { requests: API_REQUESTS } }, { ok: true, body: { requests: [] } }] });
  page.form.q.value = 'nothing';
  await page.submit();
  assert.equal(page.message, 'No requests match your search.');
});

test('a filter the API refuses shows a hint, not the general error', async () => {
  const page = await openPage({ responses: [{ ok: true, body: { requests: API_REQUESTS } }, { ok: false, status: 400, body: { error: 'INVALID_FILTER' } }] });
  page.form.q.value = 'x';
  await page.submit();
  assert.equal(page.message, 'Please check the search and filters.');
});

test('Show all empties the form and loads the whole list again', async () => {
  const page = await openPage();
  page.form.q.value = 'porr';
  await page.submit();
  await page.reset();
  assert.equal(page.urls.at(-1), '/api/requests');
  assert.equal(page.rows.length, 2);
});
