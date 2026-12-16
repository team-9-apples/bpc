// SCRUM-32 / UI-05: shared by the pages under /app/ – language, the header with
// the menu, logout, and simple tables for the lists and details.
// The Worker decides which pages a role may open (src/pages.js) and refuses the
// others; the menu only shows the list /api/me sends and protects nothing itself.
// Needs /i18n.js (texts) and /clerk.js (for logout) to be loaded first.
(function () {
  // The texts in EN or DE come from /i18n.js (SCRUM-31), loaded before this file.
  const { lang, t } = window.i18n;

  // The browser tab title in the chosen language, e.g. /app/users.html -> 'BizPartnerCheck – Benutzer'.
  const pageName = location.pathname.replace(/^\/app\/?/, '').replace(/\.html$/, '');
  if (t.pages[pageName]) document.title = `${t.appName} – ${t.pages[pageName]}`;
  const clerkReady = typeof loadClerk === 'function' ? loadClerk() : null;

  // Builds elements with textContent only, never innerHTML, so data from the
  // server (e.g. a VAT number someone typed) cannot inject HTML.
  function el(tag, props = {}, children = []) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function text(value) {
    if (value == null) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }

  // SCRUM-115: loading, empty, error and success texts all look the same on every page.
  // kind: undefined (neutral), 'error' or 'success'.
  const message = (value, kind) =>
    el('p', { className: kind ? `message message-${kind}` : 'message', textContent: value });

  // SCRUM-31: a field name from the API as a heading, e.g. overallStatus -> 'Overall status'.
  const label = (key) => t.fields[key] ?? key;

  // SCRUM-31: codes as words in the chosen language, e.g. NOT_FOUND -> 'Not found'.
  const WORDS = { state: t.states, overallStatus: t.overallStatuses, status: t.statuses, role: t.roles };
  const show = (key, value) => WORDS[key]?.[value] ?? text(value);

  // Fills <header id="app-header"> and returns { user, pages } from /api/me.
  async function start() {
    const response = await fetch('/api/me');
    if (response.status === 401) {
      location.replace('/login');
      return new Promise(() => { }); // the page is going away
    }
    const body = await response.json().catch(() => ({}));
    const user = body.user ?? null;
    const pages = body.pages ?? [];
    renderHeader(user, pages);
    return { user, pages };
  }

  // UI-05: one header on every page – app name and the pages for this role on
  // the left; user name, language switch and log-out on the right.
  function renderHeader(user, pages) {
    const header = document.getElementById('app-header');
    if (!header) return;

    const nav = el('nav', { className: 'app-nav' }, [
      el('a', { href: '/app/', className: 'app-name', textContent: t.appName }),
    ]);
    for (const page of pages) {
      const link = el('a', { href: page.path, textContent: t.pages[page.name] ?? page.name });
      if (location.pathname === page.path) link.setAttribute('aria-current', 'page'); // marks the open page
      nav.append(link);
    }

    const who = el('span', {
      className: 'app-user',
      textContent: user ? t.who(user, t.roles[user.role] ?? user.role) : t.notRegistered,
    });

    // UI-04: switches to the other language.
    const other = lang === 'de' ? 'en' : 'de';
    const language = el('button', { type: 'button', lang: other, textContent: t.switchLanguage });
    language.addEventListener('click', () => window.i18n.setLang(other));

    const logout = el('button', { type: 'button', textContent: t.logout });
    logout.addEventListener('click', async () => {
      const clerk = await clerkReady;
      await clerk.signOut({ redirectUrl: '/login' });
    });

    header.replaceChildren(nav, el('div', { className: 'app-account' }, [who, language, logout]));
    renderFooter();
  }

  // UI-05: the same footer on every page. Added here, so the pages need no change.
  function renderFooter() {
    if (document.querySelector('.app-footer')) return;
    document.body.append(el('footer', { className: 'app-footer' }, [
      el('p', { textContent: t.disclaimer }),   // CMP-03 / SCRUM-85
      el('p', { textContent: t.appName }),
    ]));
  }

  // A table with one column per field of the first row; linkFor(row) adds a details link.
  function table(rows, linkFor) {
    if (!rows.length) return message(t.empty);
    const columns = Object.keys(rows[0]);
    const head = el('tr', {}, columns.map((c) => el('th', { textContent: label(c) })));
    if (linkFor) head.append(el('th'));
    const body = rows.map((row) => {
      const tr = el('tr', {}, columns.map((c) => el('td', { textContent: show(c, row[c]) })));
      if (linkFor) tr.append(el('td', {}, [el('a', { href: linkFor(row), textContent: t.details })]));
      return tr;
    });
    return el('table', {}, [el('thead', {}, [head]), el('tbody', {}, body)]);
  }

  // One item as name/value pairs; a list of objects inside it becomes its own table.
  // SCRUM-109: the check results of a request are shown as readable blocks instead.
  function details(item) {
    const list = el('dl');
    for (const [key, value] of Object.entries(item)) {
      const isRows = Array.isArray(value) && value.length > 0 && typeof value[0] === 'object';
      let shown = isRows ? table(value) : show(key, value);
      if (key === 'checks' && Array.isArray(value)) shown = checkResults(value);
      list.append(el('dt', { textContent: label(key) }), el('dd', {}, [shown]));
    }
    return list;
  }

  // ---- SCRUM-109 (FR-CHK-04, FR-CHK-07, CR-13): check results in plain words ----
  // One block per source with the result as a word, the time of the query, the
  // reason as a sentence and the source's details as lists, never as JSON.
  // Used on the request details page and on the start-check page (SCRUM-106).
  const r = t.results;
  const locale = lang === 'de' ? 'de-AT' : 'en-GB';

  // '2026-12-10T11:05:00.000Z' -> '10 Dec 2026, 12:05'; '2026-12-10' -> '10 Dec 2026'.
  // Anything that is not a date is shown as it is.
  function when(value) {
    if (value == null || value === '') return '';
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const date = new Date(dateOnly ? `${value}T00:00:00` : value);
    if (Number.isNaN(date.getTime())) return String(value);
    return dateOnly
      ? date.toLocaleDateString(locale, { dateStyle: 'medium' })
      : date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  }

  // 'not on the HFU list' -> 'Not on the HFU list.'
  function sentence(value) {
    const clean = String(value).trim();
    if (!clean) return '';
    const capital = clean[0].toUpperCase() + clean.slice(1);
    return /[.!?]$/.test(capital) ? capital : `${capital}.`;
  }

  const DATE_FIELDS = new Set([
    'queriedAt', 'requestDate', 'fetchedAt', 'publishedAt', 'publishedOn', 'stichtag', 'lastRegisterEntry', 'deletedOn',
  ]);
  // Codes inside the details, as words.
  const DETAIL_WORDS = { listedAs: r.listedAs, foundBy: r.foundBy, status: r.registrationStatuses, role: r.personRoles };

  function value(key, raw) {
    if (raw == null || raw === '') return null;
    if (DATE_FIELDS.has(key)) return when(raw);
    if (typeof raw === 'boolean') return raw ? r.yes : r.no;
    return DETAIL_WORDS[key]?.[raw] ?? String(raw);
  }

  // <dl> with the given fields of `data` that have a value; empty ones are left out.
  function fields(data, keys) {
    const list = el('dl');
    for (const key of keys) {
      const shown = value(key, data?.[key]);
      if (shown != null) list.append(el('dt', { textContent: label(key) }), el('dd', { textContent: shown }));
    }
    return list.childNodes.length ? list : null;
  }

  // A titled list, e.g. the managers of a company. Nothing if the list is empty.
  function titledList(title, items, line) {
    if (!Array.isArray(items) || items.length === 0) return null;
    return el('div', {}, [el('h4', { textContent: title }), el('ul', {}, items.map((item) => el('li', {}, [].concat(line(item)))))]);
  }

  // 'Erika Musterfrau – GESCHÄFTSFÜHRER/IN'; the role is a word where we know the code.
  const nameAndRole = ({ name, role }) => [
    name ?? r.unknownName,
    role ? ` – ${DETAIL_WORDS.role[role] ?? role}` : '',
  ].join('');

  // Anything not covered by a source's own view: plain fields, lists as lists.
  function generic(data) {
    const parts = [];
    const scalars = Object.keys(data).filter(
      (key) => !['reason', 'note', 'error'].includes(key) && (data[key] == null || typeof data[key] !== 'object'),
    );
    parts.push(fields(data, scalars));
    for (const [key, item] of Object.entries(data)) {
      if (Array.isArray(item)) {
        parts.push(titledList(label(key), item, (entry) => (entry && typeof entry === 'object'
          ? Object.entries(entry).map(([k, v]) => value(k, v)).filter(Boolean).join(' · ')
          : value(key, entry) ?? '')));
      } else if (item && typeof item === 'object') {
        parts.push(el('div', {}, [el('h4', { textContent: label(key) }), generic(item)]));
      }
    }
    return el('div', {}, parts.filter(Boolean));
  }

  const SOURCE_VIEWS = {
    VIES: (d) => [fields(d, ['vat', 'name', 'address', 'requestDate'])],

    BMF: (d, state) => [
      state === 'VALID' ? el('p', { textContent: r.bmfNotListed }) : null,
      state === 'INVALID' ? el('p', { textContent: r.bmfListed }) : null,
      fields(d, ['name', 'vat', 'fn', 'publishedOn']),
      d.list ? fields(d.list, ['fetchedAt', 'publishedAt']) : null,
    ],

    HFU: (d) => [fields(d, ['uid', 'name', 'address', 'fn', 'listedAs', 'stichtag', 'note'])],

    FIRMENBUCH: (d) => [
      fields(d, ['name', 'fn', 'foundBy', 'searchedName', 'address', 'seat', 'legalForm']),
      d.registration ? fields(d.registration, ['status', 'deletedOn']) : null,
      titledList(label('managers'), d.managers, nameAndRole),
      titledList(label('owners'), d.owners, nameAndRole),
      titledList(label('candidates'), d.candidates, (c) => [c.name, c.fn && `FN ${c.fn}`, c.seat].filter(Boolean).join(' · ')),
      d.dataAge ? el('div', {}, [el('h4', { textContent: label('dataAge') }), fields(d.dataAge, ['queriedAt', 'stichtag', 'lastRegisterEntry'])]) : null,
    ],

    GISA: (d) => [
      fields(d, ['name', 'fn', 'foundBy', 'licenceCount']),
      titledList(label('licences'), d.licences, (licence) => [
        el('strong', { textContent: licence.wording ?? '' }),
        el('br'),
        [licence.gisaNumber && r.gisaNumber(licence.gisaNumber), licence.site].filter(Boolean).join(' · '),
        licencePersons(licence.persons),
      ]),
    ],
  };

  // CR-13: who is responsible for one licence, by name and role.
  function licencePersons(persons) {
    if (persons === undefined) return '';
    if (persons === null) return el('p', { textContent: r.personsUnavailable });
    if (persons.length === 0) return el('p', { textContent: r.noPersons });
    return el('div', {}, [
      el('span', { textContent: `${label('persons')}:` }),
      el('ul', {}, persons.map((person) => el('li', { textContent: nameAndRole(person) }))),
    ]);
  }

  function checkBlock({ source, state, details: data, queriedAt }) {
    const d = data && typeof data === 'object' ? data : {};
    const block = el('section', { className: `check-result state-${String(state).toLowerCase()}` }, [
      el('h3', { textContent: r.sources[source] ?? source }),
      el('p', {}, [el('strong', { textContent: show('state', state) }), queriedAt ? ` · ${r.queriedAt(when(queriedAt))}` : '']),
    ]);
    if (state !== 'VALID') {
      const why = d.reason ?? d.note;
      block.append(el('p', { textContent: why ? r.because(r.stateSentences[state] ?? '', sentence(why)) : r.stateSentences[state] ?? '' }));
    }
    const view = SOURCE_VIEWS[source] ?? ((x) => [generic(x)]);
    block.append(...view(d, state).filter(Boolean));
    return block;
  }

  // Every check of a request, one block per source.
  function checkResults(checks) {
    if (!checks?.length) return message(t.empty);
    return el('div', { className: 'check-results' }, checks.map(checkBlock));
  }

  async function load(url) {
    try {
      const response = await fetch(url);
      const body = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, body };
    } catch {
      return { ok: false, status: 0, body: {} };
    }
  }

  // GET url -> { [key]: [...] } shown as a table in container.
  async function showList(container, url, key, linkFor) {
    container.replaceChildren(message(t.loading));
    const { ok, body } = await load(url);
    container.replaceChildren(ok ? table(body[key] ?? [], linkFor) : message(t.error, 'error'));
  }

  // GET url -> { [key]: {...} } shown as details in container.
  async function showItem(container, url, key) {
    container.replaceChildren(message(t.loading));
    const { ok, status, body } = await load(url);
    if (ok && body[key]) container.replaceChildren(details(body[key]));
    else container.replaceChildren(message(status === 404 ? t.notFound : t.error, 'error'));
  }

  window.appShell = { lang, t, el, label, show, message, start, table, details, checkResults, showList, showItem };
})();
