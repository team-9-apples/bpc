// SCRUM-40 / FR-USR-05: a user only sees data of their own organisation.
//
// Every function here takes the caller's organisationId and puts it in the
// WHERE clause, so a row of another organisation is never read. For a single
// row that means: an ID of another organisation gives null, exactly like an ID
// that does not exist, and the route answers 404 for both. Nobody can find out
// which IDs exist elsewhere.
//
// Routes that read requests, users or tokens must go through these functions
// (and getRequestRecord in check-request.js) instead of querying by ID alone.

/** A positive whole number from a URL part like "42", or null. */
export function parseId(text) {
  return /^[1-9]\d{0,14}$/.test(text) ? Number(text) : null;
}

// SCRUM-51 / FR-DOC-04: join the user who started each request.
// r = requests, u = users. The "r." prefix is needed because both tables
// have columns with the same names (id, status, ...).
// For requests started with an API token, user_id is already the token's owner.
const REQUEST_SELECT = `SELECT r.id, r.user_id, r.api_token_id, r.input_vat, r.input_fn,
    r.status, r.summary, r.started_at, r.completed_at, u.first_name, u.last_name
  FROM requests r JOIN users u ON u.id = r.user_id`;

// SCRUM-102 (CR-07, FR-22): the request list can be searched and filtered.
// state: RUNNING for a check that is still going, otherwise its overall status.
export const REQUEST_STATES = ['RUNNING', 'COMPLETE', 'INCOMPLETE', 'ISSUE_FOUND'];

// A UTC time as the API sends it, e.g. 2026-12-02T23:00:00.000Z.
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * The search and filters of GET /api/requests from the URL, e.g.
 * ?q=porr&state=ISSUE_FOUND&user=12&from=2026-12-01T23:00:00.000Z&to=2026-12-02T23:00:00.000Z
 * Every parameter is optional. Returns { q, state, userId, from, to } with only
 * the ones given, or null if one of them is not valid.
 */
export function requestFilters(params) {
  const filters = {};
  const q = params.get('q')?.trim();
  if (q) {
    if (q.length > 100) return null;
    filters.q = q;
  }
  const state = params.get('state');
  if (state) {
    if (!REQUEST_STATES.includes(state)) return null;
    filters.state = state;
  }
  const user = params.get('user');
  if (user) {
    filters.userId = parseId(user);
    if (filters.userId === null) return null;
  }
  // from: requests started at or after this time; to: started before it.
  for (const key of ['from', 'to']) {
    const value = params.get(key);
    if (!value) continue;
    if (!UTC_TIME.test(value) || Number.isNaN(Date.parse(value))) return null;
    filters[key] = new Date(value).toISOString(); // same form as started_at in the database
  }
  return filters;
}

// Makes % and _ in a search text plain characters for LIKE ... ESCAPE '\'.
const escapeLike = (text) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

// A search text as a GLOB pattern that ignores upper and lower case for every
// letter, also Ö/ö, Ä/ä, Ü/ü (LIKE only does that for A-Z). "Pö" -> "*[pP][öÖ]*".
// *, ? and [ are plain characters, so a search cannot act as a wildcard.
function anyCaseGlob(text) {
  const pattern = [...text]
    .map((char) => {
      const lower = char.toLowerCase();
      const upper = char.toUpperCase();
      if (lower !== upper && lower.length === 1 && upper.length === 1) return `[${lower}${upper}]`;
      return '*?['.includes(char) ? `[${char}]` : char;
    })
    .join('');
  return `*${pattern}*`;
}

/** The requests of the organisation, newest first; filters from requestFilters(). */
export async function listRequests({ db }, organisationId, filters = {}) {
  // The organisation is always the first condition, so a search never reaches
  // another organisation's requests (FR-USR-05). Values only go in as ?.
  const where = ['r.organisation_id = ?'];
  const values = [organisationId];

  if (filters.q) {
    // VAT number and FN are stored without spaces (and the FN without "FN"),
    // so "ATU 1234" and "FN 123456a" find them too. The company name is not
    // stored with the request: it is the name VIES or the Firmenbuch returned,
    // in the JSON details of the check results.
    const code = filters.q.replace(/\s/g, '').replace(/^fn(?=\d)/i, '');
    where.push(`(r.input_vat LIKE ? ESCAPE '\\' OR r.input_fn LIKE ? ESCAPE '\\' OR EXISTS (
      SELECT 1 FROM check_results c WHERE c.request_id = r.id AND json_valid(c.details)
        AND json_extract(c.details, '$.name') GLOB ?))`);
    values.push(`%${escapeLike(code)}%`, `%${escapeLike(code)}%`, anyCaseGlob(filters.q));
  }
  if (filters.state === 'RUNNING') {
    where.push("r.status = 'RUNNING'");
  } else if (filters.state) {
    where.push('r.summary = ?');
    values.push(filters.state);
  }
  if (filters.userId) {
    where.push('r.user_id = ?');
    values.push(filters.userId);
  }
  if (filters.from) {
    where.push('r.started_at >= ?');
    values.push(filters.from);
  }
  if (filters.to) {
    where.push('r.started_at < ?');
    values.push(filters.to);
  }

  const { results } = await db
    .prepare(`${REQUEST_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.started_at DESC, r.id DESC`)
    .bind(...values)
    .all();
  return results.map((row) => ({
    id: row.id,
    userId: row.user_id,
    requestedBy: `${row.first_name} ${row.last_name}`,
    apiTokenId: row.api_token_id,
    vat: row.input_vat,
    fn: row.input_fn,
    status: row.status,
    overallStatus: row.summary,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  }));
}

const USER_COLUMNS = 'id, email, first_name, last_name, role, status, created_at';

const publicUser = (row) => ({
  id: row.id,
  email: row.email,
  firstName: row.first_name,
  lastName: row.last_name,
  role: row.role,
  status: row.status,
  createdAt: row.created_at,
});

/** All users of the organisation. The Super Admin belongs to none and is never listed. */
export async function listUsers({ db }, organisationId) {
  const { results } = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE organisation_id = ? ORDER BY id`)
    .bind(organisationId)
    .all();
  return results.map(publicUser);
}

/** One user, or null if there is none with this ID in the organisation. */
export async function getUser({ db }, organisationId, userId) {
  const row = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ? AND organisation_id = ?`)
    .bind(userId, organisationId)
    .first();
  return row ? publicUser(row) : null;
}

// A token belongs to a user, and through that user to an organisation.
// secret_hash is never selected: it must not leave the database (QS-SEC-03).
const TOKEN_SELECT = `SELECT t.id, t.user_id, t.name, t.prefix, t.status, t.expires_at, t.created_at, t.last_used_at
  FROM api_tokens t JOIN users u ON u.id = t.user_id`;

export const publicToken = (row) => ({
  id: row.id,
  userId: row.user_id,
  name: row.name,
  prefix: row.prefix, // SCRUM-69: only this start of the token is ever shown again
  status: row.status,
  expiresAt: row.expires_at,
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
});

/** All API tokens of the organisation's users. */
export async function listTokens({ db }, organisationId) {
  const { results } = await db.prepare(`${TOKEN_SELECT} WHERE u.organisation_id = ? ORDER BY t.id`).bind(organisationId).all();
  return results.map(publicToken);
}

/** One API token, or null if there is none with this ID in the organisation. */
export async function getToken({ db }, organisationId, tokenId) {
  const row = await db.prepare(`${TOKEN_SELECT} WHERE t.id = ? AND u.organisation_id = ?`).bind(tokenId, organisationId).first();
  return row ? publicToken(row) : null;
}
