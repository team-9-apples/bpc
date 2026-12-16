// SCRUM-102 (CR-07, FR-22): GET /api/requests can be searched by VAT number,
// FN or company name and filtered by status, requesting user and date range.
// The filters can be combined and never show another organisation's requests
// (FR-USR-05). Runs the Worker against an in-memory database, like
// test/tenant-isolation.test.js.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/index.js';
import { requestFilters } from '../src/tenant.js';
import { d1, migratedDatabase } from './d1.js';

// Organisation 1: Review User Rudi (12) looks at requests 1-4 started by Anna (10) and Rita (11).
// Organisation 2: request 9 for the same company as request 1, which Rudi must never see.
function setup() {
  const sqlite = migratedDatabase();
  sqlite.exec(`
    INSERT INTO organisations (id, name, fn) VALUES (1, 'Muster Bau GmbH', 'FN 111111a'), (2, 'Andere Handel AG', 'FN 222222b');
    INSERT INTO users (id, organisation_id, email, first_name, last_name, role, status, external_user_id) VALUES
      (10, 1, 'anna@a.example', 'Anna', 'Admin',   'ADMIN',        'ACTIVE', 'clerk_anna'),
      (11, 1, 'rita@a.example', 'Rita', 'Request', 'REQUEST_USER', 'ACTIVE', 'clerk_rita'),
      (12, 1, 'rudi@a.example', 'Rudi', 'Review',  'REVIEW_USER',  'ACTIVE', 'clerk_rudi'),
      (20, 2, 'bert@b.example', 'Bert', 'Admin',   'ADMIN',        'ACTIVE', 'clerk_bert');
    -- Every request starts RUNNING; the results are added, then it is completed
    -- (a completed request cannot be changed any more, migration 0008).
    INSERT INTO requests (id, organisation_id, user_id, input_vat, input_fn, status, started_at) VALUES
      (1, 1, 10, 'ATU14636004', '100023x', 'RUNNING', '2026-12-01T09:00:00.000Z'),
      (2, 1, 11, 'ATU57477929', NULL,      'RUNNING', '2026-12-02T22:30:00.000Z'),
      (3, 1, 11, 'DE811569869', NULL,      'RUNNING', '2026-12-03T10:00:00.000Z'),
      (4, 1, 10, 'ATU99999999', NULL,      'RUNNING', '2026-12-04T08:00:00.000Z'),
      (9, 2, 20, 'ATU14636004', '100023x', 'RUNNING', '2026-12-02T09:00:00.000Z');
    INSERT INTO check_results (request_id, source, state, details, queried_at) VALUES
      (1, 'VIES',       'VALID',   '{"name":"PORR AG","address":"Wien"}', '2026-12-01T09:00:01.000Z'),
      (1, 'FIRMENBUCH', 'VALID',   '{"name":"PORR AG","fn":"100023x"}',   '2026-12-01T09:00:02.000Z'),
      (2, 'VIES',       'VALID',   '{"name":"Strabag 100% Bau_GmbH"}',     '2026-12-02T22:30:01.000Z'),
      (3, 'VIES',       'INVALID', NULL,                                   '2026-12-03T10:00:01.000Z'),
      (3, 'BMF',        'UNAVAILABLE', 'not json',                          '2026-12-03T10:00:02.000Z'),
      (9, 'VIES',       'VALID',   '{"name":"PORR AG"}',                   '2026-12-02T09:00:01.000Z');
    UPDATE requests SET status = 'COMPLETED', summary = 'COMPLETE'    WHERE id IN (1, 9);
    UPDATE requests SET status = 'COMPLETED', summary = 'ISSUE_FOUND' WHERE id = 2;
    UPDATE requests SET status = 'COMPLETED', summary = 'INCOMPLETE'  WHERE id = 3;
  `);
  return d1(sqlite);
}

// GET /api/requests?<query> as Rudi (Review User of organisation 1) or another user.
async function search(db, query = '', session = 'clerk_rudi') {
  const identity = { authenticate: async () => ({ externalUserId: session }), verifiedEmail: async () => null };
  const response = await worker.fetch(new Request(`https://bpc.hsynrsd.dev/api/requests${query ? `?${query}` : ''}`), {
    DB: db,
    ASSETS: { fetch: async () => new Response('web app') },
    IDENTITY: identity,
  });
  const body = await response.json();
  return { status: response.status, body, ids: body.requests?.map((r) => r.id) };
}

test('without filters the whole list of the own organisation comes back, newest first', async () => {
  assert.deepEqual((await search(setup())).ids, [4, 3, 2, 1]);
});

test('search by VAT number, also with spaces, lowercase or only a part', async () => {
  const db = setup();
  assert.deepEqual((await search(db, 'q=ATU14636004')).ids, [1]);
  assert.deepEqual((await search(db, 'q=' + encodeURIComponent('atu 1463'))).ids, [1]);
  assert.deepEqual((await search(db, 'q=DE811')).ids, [3]);
});

test('search by FN, with or without "FN" in front', async () => {
  const db = setup();
  assert.deepEqual((await search(db, 'q=100023x')).ids, [1]);
  assert.deepEqual((await search(db, 'q=' + encodeURIComponent('FN 100023x'))).ids, [1]);
});

test('search by company name: the name VIES or the Firmenbuch returned, any case, any part', async () => {
  const db = setup();
  assert.deepEqual((await search(db, 'q=porr')).ids, [1]);
  assert.deepEqual((await search(db, 'q=strabag')).ids, [2]);
});

test('company names with umlauts are found in any case', async () => {
  const db = setup();
  db.prepare("INSERT INTO requests (id, organisation_id, user_id, input_vat, status, started_at) VALUES (5, 1, 10, 'ATU33333333', 'RUNNING', '2026-12-05T09:00:00.000Z')").run();
  db.prepare(`INSERT INTO check_results (request_id, source, state, details, queried_at) VALUES (5, 'VIES', 'VALID', '{"name":"Österreichische Post AG"}', '2026-12-05T09:00:01.000Z')`).run();
  for (const q of ['österreichische', 'ÖSTERREICHISCHE', 'Österreichische', 'post ag', 'REICH']) {
    assert.deepEqual((await search(db, 'q=' + encodeURIComponent(q))).ids, [5], q);
  }
});

test('* ? and [ in the search are plain characters, not wildcards', async () => {
  const db = setup();
  for (const q of ['*', '?', '[', 'P*R', 'P?RR']) {
    assert.deepEqual((await search(db, 'q=' + encodeURIComponent(q))).ids, [], q);
  }
});

test('% and _ in the search are plain characters, not wildcards', async () => {
  const db = setup();
  assert.deepEqual((await search(db, 'q=' + encodeURIComponent('100% Bau_'))).ids, [2]);
  assert.deepEqual((await search(db, 'q=' + encodeURIComponent('%'))).ids, [2]); // only the name with a % in it
  assert.deepEqual((await search(db, 'q=_')).ids, [2]);
});

test('check results without details or with broken JSON do not break the search', async () => {
  assert.deepEqual((await search(setup(), 'q=nothing-like-this')).ids, []);
});

test('filter by status: running or an overall status', async () => {
  const db = setup();
  assert.deepEqual((await search(db, 'state=RUNNING')).ids, [4]);
  assert.deepEqual((await search(db, 'state=COMPLETE')).ids, [1]);
  assert.deepEqual((await search(db, 'state=ISSUE_FOUND')).ids, [2]);
  assert.deepEqual((await search(db, 'state=INCOMPLETE')).ids, [3]);
});

test('filter by the user who started the request', async () => {
  const db = setup();
  assert.deepEqual((await search(db, 'user=11')).ids, [3, 2]);
  assert.deepEqual((await search(db, 'user=10')).ids, [4, 1]);
});

test('filter by date range: from is included, to is not', async () => {
  const db = setup();
  // 2 and 3 December in Vienna = 1 Dec 23:00 UTC up to 3 Dec 23:00 UTC.
  const range = 'from=2026-12-01T23:00:00.000Z&to=2026-12-03T23:00:00.000Z';
  assert.deepEqual((await search(db, range)).ids, [3, 2]);
  assert.deepEqual((await search(db, 'from=2026-12-01T09:00:00.000Z&to=2026-12-01T09:00:00.001Z')).ids, [1]);
  assert.deepEqual((await search(db, 'from=2026-12-04T00:00:00Z')).ids, [4]);
  assert.deepEqual((await search(db, 'to=2026-12-02T00:00:00Z')).ids, [1]);
});

test('filters can be combined', async () => {
  const db = setup();
  assert.deepEqual((await search(db, 'q=AT&user=11')).ids, [2]);
  assert.deepEqual((await search(db, 'q=AT&user=10&state=COMPLETE')).ids, [1]);
  assert.deepEqual((await search(db, 'q=porr&state=ISSUE_FOUND')).ids, []);
  assert.deepEqual((await search(db, 'user=11&from=2026-12-03T00:00:00Z')).ids, [3]);
});

test('a search never finds requests of another organisation', async () => {
  const db = setup();
  // Request 9 of organisation 2 has the same VAT number, FN and company name as request 1.
  for (const query of ['q=porr', 'q=ATU14636004', 'q=100023x', 'user=20', 'state=COMPLETE']) {
    assert.equal((await search(db, query)).ids.includes(9), false, query);
  }
  assert.deepEqual((await search(db, 'q=porr', 'clerk_bert')).ids, [9]);
  assert.deepEqual((await search(db, 'user=10', 'clerk_bert')).ids, []);
});

test('an invalid filter is refused with 400 INVALID_FILTER', async () => {
  const db = setup();
  for (const query of ['state=PASSED', 'user=abc', 'user=0', 'from=yesterday', 'to=2026-12-03', 'q=' + 'x'.repeat(101)]) {
    const { status, body } = await search(db, query);
    assert.equal(status, 400, query);
    assert.deepEqual(body, { error: 'INVALID_FILTER' }, query);
  }
});

test('Request Users still may not read the list, with or without filters', async () => {
  assert.equal((await search(setup(), 'q=porr', 'clerk_rita')).status, 403);
});

test('requestFilters keeps only the parameters that were given', () => {
  assert.deepEqual(requestFilters(new URLSearchParams('')), {});
  assert.deepEqual(requestFilters(new URLSearchParams('q=%20porr%20&user=11&from=2026-12-01T23:00:00Z')), {
    q: 'porr',
    userId: 11,
    from: '2026-12-01T23:00:00.000Z',
  });
});
