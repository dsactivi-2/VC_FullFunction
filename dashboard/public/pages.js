// Seiten Kampagnen, Leads, Scraping, Fehler und Alerts (#222), Berufsgruppen (#284) und Gespräche (#483). Wird vor app.js geladen und benutzt
// dessen Helfer (t, el, fill, badge, int …) erst beim Aufruf. Liest /api/campaigns, /api/leads, /api/lead,
// /api/scraping, /api/alerts, /api/jobgroups, /api/calls und /api/transcript. Alle Werte aus den Antworten gehen über textContent in die Seite, nie als HTML.
'use strict';

const PAGES = ['overview', 'campaigns', 'leads', 'calls', 'scraping', 'alerts', 'jobgroups'];
const PHASE_BADGE = {
  running: ['good', '✓'], test_running: ['warning', '!'], draft: ['neutral', '○'], paused: ['neutral', '⏸'], finished: ['neutral', '■'],
  no_legal_basis: ['critical', '✕'], no_start: ['serious', '?'], not_started: ['neutral', '…'], ended: ['neutral', '■'], unknown: ['serious', '?'],
};
const RUN_BADGE = { succeeded: ['good', '✓'], partial: ['warning', '!'], failed: ['critical', '✕'], running: ['neutral', '…'] };
const PROPOSAL_BADGE = { vorgeschlagen: ['warning', '!'], angenommen: ['good', '✓'], abgelehnt: ['neutral', '✕'], verfallen: ['neutral', '…'], umgesetzt: ['good', '●'] };
const SEARCH_DELAY_MS = 350;

// Zustand der Seiten: Antworten je Seite, Suche der Seite „Leads“, geöffnete Historie.
const view = {
  page: 'overview', data: {}, query: { q: '', status: '', campaign: '' }, detailId: '', detail: null, detailError: '', detailScope: '', searchTimer: null, pending: null, problem: null,
  // Seite „Gespräche“: geöffnetes Transkript (Record-ID des Anrufs), seine Antwort, Fehlertext, Filter beim Öffnen.
  transcriptId: '', transcript: null, transcriptError: '', transcriptScope: '',
};
/** Kennzeichen, mit dem die Warteschlange load() in app.js wirklich laufen lässt. */
const LOAD_NOW = Symbol('load-now');

const pageFromHash = () => {
  const name = location.hash.replace(/^#\/?/, '');
  return PAGES.includes(name) ? name : 'overview';
};
const pageView = (page) => $(page === 'overview' ? 'content' : `page-${page}`);
const pageData = (page) => (page === 'overview' ? state.data : view.data[page]);

function pageUrl(page) {
  const params = new URLSearchParams({ scope: state.scope });
  if (page === 'leads') for (const [key, value] of Object.entries(view.query)) if (value) params.set(key, value);
  return `/api/${page}?${params}`;
}

// Nie zwei Abrufe gleichzeitig: jeder kann eine Kette von Airtable-Anfragen auslösen.
let fetchChain = Promise.resolve();
const queued = (job) => {
  fetchChain = fetchChain.then(job, job);
  return fetchChain;
};

/** Einstieg für load() aus app.js: reiht den Abruf der offenen Seite ein; weitere Wünsche fallen mit dem wartenden zusammen. */
function queueLoad() {
  if (!view.pending) {
    view.pending = queued(async () => {
      view.pending = null;
      if (view.page !== 'overview') return loadPage(view.page);
      try {
        await load(LOAD_NOW);
      } finally {
        // Wurde während des Abrufs die Seite gewechselt, hat load() die Übersicht trotzdem eingeblendet.
        if (view.page !== 'overview') syncViews();
      }
    });
  }
  return view.pending;
}

/**
 * Zeichnet die Hinweise neu: die allgemeinen aus app.js und davor die Meldung der offenen Seite (view.problem),
 * falls es eine gibt. Wie überall gehen die Texte über textContent in die Seite, nie als HTML.
 */
function pageBanners(data, fetchErrorKey) {
  renderBanners(data, fetchErrorKey);
  const problem = view.problem;
  if (problem) $('banners').prepend(banner('critical', t(problem.title), t(problem.text, problem.params)));
}

/**
 * Meldung für eine Antwort, die weder die Seite noch eine Airtable-Meldung (source) enthält: zum Beispiel
 * 400, 404 oder eine unerwartete 500. Aus dem Körper geht nur ein Fehlercode in die Meldung, und nur, wenn er
 * wie ein Code aussieht (Kleinbuchstaben und Unterstrich); alles andere bleibt draußen.
 */
function responseProblem(status, body) {
  const code = typeof body.error === 'string' && /^[a-z_]{1,40}$/.test(body.error) ? body.error : '';
  return { title: 'page.errorTitle', text: 'page.errorText', params: { detail: code ? `${status}, ${code}` : String(status) } };
}

/**
 * Zeichnet eine Seite und fängt einen Fehler dabei ab: Er ist kein Netzfehler. Die Seite bekommt eine eigene
 * Meldung, der Fehler selbst steht in der Konsole. Liefert, ob das Zeichnen gelungen ist.
 */
function drawPage(page, data) {
  try {
    renderPage(page, data);
    // Eine Meldung aus einem früheren, gescheiterten Zeichnen gilt nicht mehr; die zu einer Fehlerantwort bleibt.
    if (view.problem && view.problem.title === 'page.renderTitle') view.problem = null;
    return true;
  } catch (error) {
    console.error('renderPage', page, error);
    view.problem = { title: 'page.renderTitle', text: 'page.renderText', params: {} };
    return false;
  }
}

/** Lädt eine der Seiten; gleicher Ablauf wie load() in app.js für die Übersicht. */
async function loadPage(page) {
  const box = pageView(page);
  box.classList.add('loading');
  $('refresh').disabled = true;
  state.fetchError = '';
  view.problem = null;
  let response = null;
  try {
    response = await fetch(pageUrl(page), { redirect: 'manual', cache: 'no-store' });
  } catch {
    state.fetchError = 'banner.server'; // nur hier: der Server hat nicht geantwortet
  }
  // Ist die Access-Sitzung abgelaufen, antwortet Cloudflare mit einer Weiterleitung zur Anmeldung.
  if (response && (response.type === 'opaqueredirect' || response.status === 401 || response.status === 403)) {
    state.fetchError = 'banner.session';
  } else if (response) {
    let data = null;
    try {
      data = await response.json();
    } catch { /* Antwort ohne JSON, zum Beispiel eine 500 als Text: unten als Fehlerantwort gemeldet */ }
    if (!data || typeof data !== 'object') data = {};
    if (data.viewer) state.viewer = data.viewer;
    const complete = data.page === page;
    if (complete) view.data[page] = data;
    // Wurde inzwischen die Seite gewechselt, bleibt die Antwort gespeichert; die neue Seite lädt selbst.
    if (view.page === page) {
      if (complete) {
        state.dataAt = data.dataAt;
        drawPage(page, data);
      } else {
        if (!view.data[page]) box.hidden = true;
        // Die Fehlerantworten des Workers zu Airtable tragen source und zeigen ihre Meldung über renderBanners.
        if (!data.source) view.problem = responseProblem(response.status, data);
      }
      pageBanners(data, '');
    }
  }
  if (state.fetchError && view.page === page) pageBanners(view.data[page], state.fetchError);
  state.loaded = true;
  renderAge();
  setText('viewer', state.viewer ? t('app.viewer', { email: state.viewer }) : '');
  box.classList.remove('loading');
  $('refresh').disabled = false;
}

// --- Helfer ----------------------------------------------------------------

/** Eintrag einer Tabelle wie PHASE_BADGE; nur eigene Schlüssel zählen ("toString" ist sonst auch einer). */
const ownOr = (map, key, fallback) => (Object.hasOwn(map, key) ? map[key] : fallback);
const phaseOf = (c) => (Object.hasOwn(PHASE_BADGE, c.phase) ? c.phase : 'unknown');

const count = (value) => (value === null || value === undefined ? '–' : int.format(value));
const usd = (value) => (value === null || value === undefined ? '–' : money(value, 'USD'));
/** Betrag in Euro; fehlt er in Airtable (null), ein Strich und nie „0 €“. */
const euro = (value) => (value === null || value === undefined ? '–' : eur.format(value));
/** Kleine Beträge je Anruf oder Lead: bis zu vier Nachkommastellen (#233). */
const usdFine = (value) => (value === null || value === undefined ? '–' : new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(value));
const dayOnly = (iso) => (iso ? utcDay(iso.slice(0, 10), { day: '2-digit', month: '2-digit', year: 'numeric' }) : '');
// Zahl hinter einer Überschrift. Bei 0 steht bewusst nichts, wie bei „Prüfliste“ und „Fehler-Log“ der Übersicht:
// die leere Liste sagt es schon in ihrer eigenen Zeile.
const inBrackets = (n) => (n ? `(${int.format(n)})` : '');
const testTag = (isTest) => (isTest ? el('span', { class: 'tag', text: t('tag.test') }) : null);
const emptyRow = (columns, text) => el('tr', {}, el('td', { colspan: String(columns), class: 'empty', text }));
const kvRows = (rows) => rows.map(([key, value]) => el('tr', {}, [el('td', { text: key }), el('td', { text: value })]));
const tile = (title, value, note) => el('article', { class: 'tile' }, [el('h2', { text: title }), el('p', { class: 'value', text: value }), el('p', { class: 'note', text: note })]);
const recordLink = (d, table, id, text) => el('a', {
  href: `${d.airtable.base}/${d.airtable.tables[table]}/${encodeURIComponent(id)}`, target: '_blank', rel: 'noopener noreferrer', text,
});

function period(start, end) {
  if (!start && !end) return t('camp.noPeriod');
  if (!start) return t('camp.until', { b: dayOnly(end) });
  return end ? t('camp.fromTo', { a: dayOnly(start), b: dayOnly(end) }) : t('camp.from', { a: dayOnly(start) });
}

function duration(seconds) {
  if (seconds === null || seconds === undefined) return '–';
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function fillSelect(id, options, selected) {
  const select = $(id);
  select.replaceChildren(...options.map(([value, text]) => el('option', { value, text })));
  select.value = options.some(([value]) => value === selected) ? selected : '';
}

// --- Kampagnen -------------------------------------------------------------

function campaignCells(c) {
  const answered = c.calls.answerRate === null ? int.format(c.calls.answered) : `${int.format(c.calls.answered)} (${pct.format(c.calls.answerRate)})`;
  return [
    el('td', { class: 'num', text: int.format(c.leads) }),
    el('td', { class: 'num', text: int.format(c.calls.total) }),
    el('td', { class: 'num', text: answered }),
    el('td', { class: 'num', text: int.format(c.offers.total) }),
    el('td', { class: 'num', text: int.format(c.payments.total) }),
  ];
}

function campaignCard(d, c) {
  const [kind, icon] = PHASE_BADGE[phaseOf(c)];
  const noOutcome = c.calls.running + c.calls.stuck;
  const rows = [
    [t('camp.row.status'), label('cstatus', c.status)],
    [t('camp.row.period'), period(c.start, c.end)],
    [t('camp.row.today'), int.format(c.callsToday)],
    [t('camp.row.dailyLimit'), c.dailyLimit === null ? t('camp.noOwnLimit') : t('camp.limitUsed', { a: int.format(c.callsTodayAll), b: int.format(c.dailyLimit) })],
    [t('camp.row.lineShare'), c.lineShare === null ? t('camp.noOwnLimit') : pct.format(c.lineShare / 100)],
    [t('camp.row.notReached'), int.format(c.calls.notReached)],
    [t('camp.row.failed'), int.format(c.calls.failed)],
    noOutcome ? [t('camp.row.noOutcome'), int.format(noOutcome)] : null,
    // Die Summen sind immer Zahlen (auch 0 bei 0 Datensätzen). Fehlt bei einem Datensatz der Betrag, sagt es die Zeile darunter.
    [t('camp.row.offersOpen'), t('camp.countSum', { n: int.format(c.offers.open), sum: euro(c.offers.openValue) })],
    [t('camp.row.paid'), t('camp.countSum', { n: int.format(c.payments.paid), sum: euro(c.payments.paidAmount) })],
    [t('camp.row.pending'), t('camp.countSum', { n: int.format(c.payments.pending), sum: euro(c.payments.pendingAmount) })],
    c.missingAmounts ? [t('camp.row.missing'), t('camp.missing', { n: int.format(c.missingAmounts) })] : null,
    ...costRows(c.costs, d.costRunsReadable !== false),
  ].filter(Boolean);
  const actions = c.actions.map((a) => el('li', { class: a.validToday ? '' : 'inactive' }, [
    a.validToday ? badge('good', '●', t('action.valid')) : badge('neutral', '○', a.active ? t('action.outside') : t('action.off')),
    document.createTextNode(` ${a.name}`),
    el('span', { class: 'muted meta', text: [a.percent === null ? '' : pct.format(a.percent / 100), a.kind ? label('akind', a.kind) : '', period(a.from, a.to)].filter(Boolean).join(' · ') }),
  ]));
  return el('article', { class: 'card' }, [
    el('h2', {}, [recordLink(d, 'campaigns', c.id, c.name || c.key || c.id), testTag(c.test)]),
    el('p', { class: 'card-sub', text: [c.key, c.priority === null ? '' : t('camp.priority', { n: int.format(c.priority) })].filter(Boolean).join(' · ') }),
    el('p', { class: 'phase' }, [badge(kind, icon, t(`phase.${phaseOf(c)}`)), el('span', { class: 'note', text: ` ${t(`phaseNote.${phaseOf(c)}`)}` })]),
    el('table', { class: 'kv' }, el('tbody', {}, kvRows(rows))),
    el('h3', { text: t('action.title') }),
    actions.length ? el('ul', { class: 'live-list' }, actions) : el('p', { class: 'note', text: t('action.none') }),
  ]);
}

// --- Kosten und Budget (#233) -------------------------------------------------

const PROVIDER_NAME = {
  livekit: () => t('budget.p.livekit'), telephony: () => t('budget.p.telephony'), openai: () => t('budget.p.openai'),
  apify: () => t('budget.p.apify'), theirstack: () => t('budget.p.theirstack'), stripe: () => t('budget.p.stripe'),
};
const BUDGET_BADGE = {
  ok: ['good', '●', () => t('budget.level.ok')],
  warn: ['warn', '▲', () => t('budget.level.warn')],
  high: ['bad', '▲', () => t('budget.level.high')],
  over: ['bad', '■', () => t('budget.level.over')],
  no_value: ['neutral', '○', () => t('budget.level.noValue')],
  no_budget: ['neutral', '○', () => t('budget.level.noBudget')],
};

function amount(value, unit) {
  if (value === null || value === undefined) return '–';
  if (unit === 'credits') return credits(value);
  return unit === 'EUR' ? euro(value) : usd(value);
}

/** „1 Credit“, „1 kredit“, sonst Mehrzahl; Regeln der Sprache aus Intl.PluralRules (bosnisch auch 21, 31 …). */
function credits(n) {
  let one = n === 1;
  try { one = new Intl.PluralRules(locale).select(n) === 'one'; } catch { /* Rückfall: nur 1 ist Einzahl */ }
  return one ? t('budget.credit', { n: int.format(n) }) : t('budget.credits', { n: int.format(n) });
}

/** Zeilen „Kosten“ einer Kampagnenkarte: Anrufe gerechnet, Lead-Beschaffung gemessen. */
function costRows(costs, runsReadable = true) {
  if (!costs) return [];
  const calls = costs.calls;
  const leads = costs.leads;
  const callText = calls.totalUsd === null
    ? t('cost.noRates', { min: int.format(Math.round(calls.minutes)) })
    : t('cost.calls', { sum: usdFine(calls.totalUsd), per: usdFine(calls.perCallUsd), min: int.format(Math.round(calls.minutes)) })
      + (calls.missingRates.length ? ` · ${t('cost.partial')}` : '');
  const leadParts = [];
  if (leads.theirstackCredits !== null) leadParts.push(t('cost.leadCredits', { credits: credits(leads.theirstackCredits), per: count(leads.perLeadCredits) }));
  if (leads.apifyUsd !== null) leadParts.push(t('cost.leadUsd', { sum: usdFine(leads.apifyUsd), per: usdFine(leads.perLeadUsd) }));
  return [
    [t('cost.row.calls'), callText],
    [t('cost.row.leads'), !runsReadable ? t('cost.runsUnreadable')
      : (leadParts.length ? leadParts.join(' · ') : t('cost.noRuns')) + (leads.incomplete ? ` ${t('budget.incomplete')}` : '')],
  ];
}

function renderBudget(b) {
  // Ohne Budget in der Antwort nichts Altes stehen lassen.
  if (!b) { setText('budget-sub', ''); fill('budget-rows', []); return; }
  setText('budget-sub', t('budget.sub', {
    month: utcDay(`${b.month}-01`, { month: 'long', year: 'numeric' }), a: int.format(b.thresholds[0]), b: int.format(b.thresholds[1]),
  }) + (b.partial ? ` ${t('budget.partial')}` : ''));
  fill('budget-rows', b.items.map((i) => {
    const [kind, icon, text] = ownOr(BUDGET_BADGE, i.level, BUDGET_BADGE.no_value);
    return el('tr', {}, [
      el('td', { text: ownOr(PROVIDER_NAME, i.provider, () => i.provider)() }),
      el('td', { class: 'num', text: amount(i.used, i.unit) + (i.incomplete ? ` ${t('budget.incomplete')}` : '') }),
      el('td', { class: 'num', text: amount(i.budget, i.unit) }),
      el('td', { class: 'num', text: i.percent === null ? '–' : pct.format(i.percent / 100) }),
      el('td', {}, badge(kind, icon, text())),
      el('td', { class: 'muted', text: i.source === 'measured' ? t('budget.measured') : t('budget.computed') }),
    ]);
  }));
}

function renderCampaigns(d) {
  renderBudget(d.budget);
  setText('camp-count', inBrackets(d.campaigns.length));
  setText('camp-sub', t('camp.sub', { date: dayOnly(d.today), tz: d.timezone }));
  const rows = d.campaigns.map((c) => {
    const [kind, icon] = PHASE_BADGE[phaseOf(c)];
    return el('tr', {}, [
      el('td', {}, [document.createTextNode(c.name || c.key || c.id), testTag(c.test)]),
      el('td', {}, badge(kind, icon, t(`phase.${phaseOf(c)}`))),
      el('td', { class: 'nowrap', text: period(c.start, c.end) }),
      ...campaignCells(c),
    ]);
  });
  if (!rows.length) rows.push(emptyRow(8, t('camp.empty')));
  rows.push(el('tr', {}, [el('td', { class: 'muted', text: t('camp.unassigned') }), el('td', { text: '' }), el('td', { text: '' }), ...campaignCells(d.unassigned)]));
  fill('camp-rows', rows);
  fill('camp-cards', d.campaigns.map((c) => campaignCard(d, c)));
}

// --- Leads -----------------------------------------------------------------

function dialText(lead) {
  const parts = [lead.dnc ? t('leads.dnc') : lead.dialable ? t('leads.dialable') : t('leads.notDialable')];
  if (!lead.hasPhone) parts.push(t('leads.noPhone'));
  // Der Dispatcher verlangt die Regelprüfung nur bei Echtdaten; ein Test-Lead ohne Prüfung ist kein Hinweis wert.
  if (lead.eligibility && lead.eligibility !== 'eligible') parts.push(label('elig', lead.eligibility));
  else if (!lead.eligibility && !lead.test) parts.push(t('elig.none'));
  return parts.join(' · ');
}

function renderLeads(d) {
  setText('leads-count', inBrackets(d.matches));
  setText('leads-sub', d.matches > d.items.length
    ? t('leads.subLimited', { shown: int.format(d.items.length), n: int.format(d.matches), total: int.format(d.total) })
    : t('leads.sub', { n: int.format(d.matches), total: int.format(d.total) }));
  // Während jemand tippt, bleibt das Feld, wie es ist. Auch sonst nur ersetzen, wenn der Inhalt abweicht:
  // Leerzeichen am Rand der Eingabe (gesucht wird ohne sie) bleiben stehen (#222).
  if (document.activeElement !== $('leads-q') && $('leads-q').value.trim() !== view.query.q) $('leads-q').value = view.query.q;
  fillSelect('leads-status', [['', t('leads.allStatuses')], ...d.statuses.filter((s) => s.status !== '(leer)')
    .map((s) => [s.status, `${label('lead', s.status)} (${int.format(s.count)})`])], view.query.status);
  fillSelect('leads-campaign', [['', t('leads.allCampaigns')], ['none', t('leads.noCampaign')], ...d.campaigns.map((c) => [c.id, c.name])], view.query.campaign);

  const names = new Map(d.campaigns.map((c) => [c.id, c.name]));
  if (!d.items.length) {
    fill('leads-rows', [emptyRow(7, d.total ? t('leads.noMatch') : t('leads.empty'))]);
    return;
  }
  fill('leads-rows', d.items.map((lead) => {
    const open = el('button', { type: 'button', class: 'linklike', text: lead.firma || lead.id, 'aria-expanded': String(lead.id === view.detailId) });
    open.addEventListener('click', () => openLead(lead.id));
    const link = recordLink(d, 'leads', lead.id, '↗');
    link.setAttribute('aria-label', t('leads.openAirtable'));
    link.setAttribute('title', t('leads.openAirtable'));
    link.className = 'ext';
    return el('tr', { class: lead.id === view.detailId ? 'selected' : '' }, [
      el('td', {}, [open, testTag(lead.test), link]),
      el('td', {}, [document.createTextNode(label('lead', lead.status)), lead.nextStep ? el('div', { class: 'muted', text: label('outcome', lead.nextStep) }) : null]),
      el('td', { text: lead.campaign ? names.get(lead.campaign) || '–' : '–' }),
      el('td', {}, [document.createTextNode(dialText(lead)), lead.note ? el('div', { class: 'muted', text: lead.note }) : null]),
      el('td', { class: 'num', text: int.format(lead.attempts) }),
      el('td', { class: 'nowrap', text: dateTime(lead.lastAttempt) }),
      el('td', { class: 'nowrap', text: dateTime(lead.callbackAt || lead.nextAttempt) }),
    ]);
  }));
}

function renderLeadDetail() {
  const box = $('lead-detail');
  box.hidden = !view.detailId;
  if (!view.detailId) return;
  const d = view.detail;
  setText('history-name', d ? d.lead.firma : '');
  if (!d) {
    setText('history-sub', t(view.detailError || 'app.loading'));
    fill('history-calls', []);
    fill('history-offers', []);
    fill('history-payments', []);
    return;
  }
  const sub = [
    label('lead', d.lead.status),
    d.campaignName || t('leads.noCampaign'),
    t('history.calls', { n: int.format(d.calls.length) }),
    t('history.attempts', { n: int.format(d.lead.attempts) }),
  ];
  if (d.callsTruncated) sub.push(t('history.truncated'));
  setText('history-sub', sub.join(' · '));
  fill('history-calls', d.calls.length
    ? d.calls.map((c) => el('tr', {}, [
      el('td', { class: 'nowrap' }, [document.createTextNode(dateTime(c.start)), testTag(c.test)]),
      el('td', { text: c.type ? label('ctype', c.type) : '–' }),
      el('td', { text: c.outcome ? label('outcome', c.outcome) : t('history.noOutcome') }),
      el('td', { class: 'num', text: duration(c.durationSec) }),
      el('td', { text: c.agent || '–' }),
      el('td', { text: c.campaignName || '–' }),
    ]))
    : [emptyRow(6, t('history.noCalls'))]);
  fill('history-offers', d.offers.length
    ? kvRows(d.offers.map((o) => [
      [label('offer', o.status), o.validUntil ? t('history.validUntil', { date: dayOnly(o.validUntil) }) : ''].filter(Boolean).join(' · '),
      euro(o.finalPrice),
    ]))
    : [emptyRow(2, t('history.noOffers'))]);
  fill('history-payments', d.payments.length
    ? kvRows(d.payments.map((p) => [label('payment', p.status), euro(p.status === 'paid' ? p.received : p.expected)]))
    : [emptyRow(2, t('history.noPayments'))]);
}

function openLead(id) {
  // Die Historie folgt dem Filter Alle, Echtdaten, Testdaten; nach einem Filterwechsel wird sie neu geladen (renderPage).
  const scope = state.scope;
  view.detailId = id;
  view.detailScope = scope;
  view.detail = null;
  view.detailError = '';
  if (view.data.leads) renderLeads(view.data.leads);
  renderLeadDetail();
  return queued(async () => {
    let detail = null;
    let error = 'history.error';
    try {
      const response = await fetch(`/api/lead?id=${encodeURIComponent(id)}&scope=${encodeURIComponent(scope)}`, { redirect: 'manual', cache: 'no-store' });
      if (response.status === 404) error = 'history.gone';
      else if (response.ok) detail = await response.json();
    } catch { /* bleibt bei history.error */ }
    if (view.detailId !== id || view.detailScope !== scope) return; // inzwischen anderer Lead oder anderer Filter
    view.detail = detail && detail.page === 'lead' ? detail : null;
    view.detailError = view.detail ? '' : error;
    if (view.detail) state.timezone = view.detail.timezone;
    renderLeadDetail();
    if (view.detail) $('lead-detail').scrollIntoView({ block: 'nearest' });
  });
}

function closeLead() {
  view.detailId = '';
  view.detail = null;
  view.detailError = '';
  renderLeadDetail();
  if (view.data.leads) renderLeads(view.data.leads);
}

function searchLeads(immediately) {
  view.query = { q: $('leads-q').value.trim(), status: $('leads-status').value, campaign: $('leads-campaign').value };
  clearTimeout(view.searchTimer);
  view.searchTimer = setTimeout(load, immediately ? 0 : SEARCH_DELAY_MS);
}

// --- Gespräche (#483) ------------------------------------------------------

/** Wer spricht; unbekannte Rollen kommen nicht vom Worker, würden aber als Werkzeug gezeigt. */
function roleText(role) {
  if (role === 'agent') return t('transcript.role.agent');
  if (role === 'user') return t('transcript.role.user');
  return t('transcript.role.tool');
}

/** Warum kein Transkript zu sehen ist. */
function transcriptStateText(code) {
  if (code === 'missing') return t('transcript.state.missing');
  if (code === 'invalid') return t('transcript.state.invalid');
  if (code === 'not_configured') return t('transcript.state.not_configured');
  if (code === 'no_call_id') return t('transcript.state.no_call_id');
  return t('transcript.state.error');
}

const callTitle = (c) => [c.firma, dateTime(c.start)].filter(Boolean).join(' · ');

function renderCalls(d) {
  setText('calls-count', inBrackets(d.total));
  const sub = [d.total > d.calls.length ? t('calls.subLimited', { shown: int.format(d.calls.length), n: int.format(d.total) }) : t('calls.sub')];
  if (d.callsTruncated) sub.push(t('history.truncated'));
  if (!d.storeConfigured) sub.push(t('calls.noStore'));
  setText('calls-sub', sub.join(' · '));
  fill('calls-rows', d.calls.length
    ? d.calls.map((c) => {
      // Der Hinweis nennt den wirklichen Grund: keine Call-ID oder keine Ablage (Graphify, PR #484).
      let cell = el('span', { class: 'muted', text: '–', title: t(c.hasCallId ? 'calls.noStore' : 'calls.noCallId') });
      if (c.hasCallId && d.storeConfigured) {
        cell = el('button', { type: 'button', class: 'linklike', text: t('calls.open'), 'aria-expanded': String(c.id === view.transcriptId) });
        cell.addEventListener('click', () => openTranscript(c.id));
      }
      return el('tr', { class: c.id === view.transcriptId ? 'selected' : '' }, [
        el('td', { class: 'nowrap' }, [document.createTextNode(dateTime(c.start)), testTag(c.test)]),
        el('td', { text: c.firma || '–' }),
        el('td', { text: c.type ? label('ctype', c.type) : '–' }),
        el('td', { text: c.outcome ? label('outcome', c.outcome) : t('history.noOutcome') }),
        el('td', { class: 'num', text: duration(c.durationSec) }),
        el('td', { text: c.agent || '–' }),
        el('td', { text: c.campaignName || '–' }),
        el('td', {}, cell),
      ]);
    })
    : [emptyRow(8, t('calls.empty'))]);
}

function renderTranscript() {
  const box = $('call-transcript');
  box.hidden = !view.transcriptId;
  if (!view.transcriptId) return;
  const d = view.transcript;
  setText('transcript-name', d ? callTitle(d.call) : '');
  if (!d) {
    setText('transcript-sub', t(view.transcriptError || 'app.loading'));
    fill('transcript-items', []);
    return;
  }
  if (d.state !== 'ok') {
    setText('transcript-sub', transcriptStateText(d.state));
    fill('transcript-items', []);
    return;
  }
  setText('transcript-sub', d.itemCount > d.items.length
    ? t('transcript.itemsLimited', { shown: int.format(d.items.length), n: int.format(d.itemCount) })
    : t('transcript.items', { n: int.format(d.items.length) }));
  // Der Text eines Gesprächs geht wie alles andere über textContent in die Seite, nie als HTML.
  fill('transcript-items', d.items.map((item) => el('li', { class: `turn turn-${item.role === 'agent' || item.role === 'user' ? item.role : 'tool'}` }, [
    el('div', { class: 'turn-head' }, [el('span', { class: 'turn-who', text: roleText(item.role) }), item.at ? el('span', { text: clock(item.at) }) : null]),
    el('p', { class: 'turn-text', text: item.text }),
  ])));
}

function openTranscript(id) {
  // Wie die Historie eines Leads: folgt dem Filter Alle, Echtdaten, Testdaten und lädt nach einem Wechsel neu.
  const scope = state.scope;
  view.transcriptId = id;
  view.transcriptScope = scope;
  view.transcript = null;
  view.transcriptError = '';
  if (view.data.calls) renderCalls(view.data.calls);
  renderTranscript();
  return queued(async () => {
    let transcript = null;
    let error = 'transcript.error';
    try {
      const response = await fetch(`/api/transcript?id=${encodeURIComponent(id)}&scope=${encodeURIComponent(scope)}`, { redirect: 'manual', cache: 'no-store' });
      if (response.status === 404) error = 'transcript.gone';
      else if (response.ok) transcript = await response.json();
    } catch { /* bleibt bei transcript.error */ }
    if (view.transcriptId !== id || view.transcriptScope !== scope) return; // inzwischen anderes Gespräch oder anderer Filter
    view.transcript = transcript && transcript.page === 'transcript' ? transcript : null;
    view.transcriptError = view.transcript ? '' : error;
    if (view.transcript) state.timezone = view.transcript.timezone;
    renderTranscript();
    if (view.transcript) $('call-transcript').scrollIntoView({ block: 'nearest' });
  });
}

function closeTranscript() {
  view.transcriptId = '';
  view.transcript = null;
  view.transcriptError = '';
  renderTranscript();
  if (view.data.calls) renderCalls(view.data.calls);
}

// --- Scraping --------------------------------------------------------------

function renderScraping(d) {
  const m = d.totals.month;
  setText('scrape-sub', t('scrape.sub', { month: utcDay(`${d.month}-01`, { month: 'long', year: 'numeric' }), tz: d.timezone }));
  fill('scrape-tiles', [
    tile(t('scrape.runs'), int.format(m.runs), m.failed ? t('scrape.failed', { n: int.format(m.failed) }) : t('scrape.noneFailed')),
    tile(t('scrape.read'), count(m.read), t('scrape.readNote')),
    tile(t('scrape.valid'), count(m.valid), t('scrape.validNote')),
    tile(t('scrape.cost'), usd(m.costUsd), m.costUsd === null ? t('scrape.noValue') : t('scrape.costNote')),
    tile(t('scrape.credits'), count(m.creditsUsed), m.creditsUsed === null ? t('scrape.noValue') : t('scrape.creditsNote')),
  ]);

  setText('scrape-sources-sub', t('scrape.sourcesSub', { n: int.format(d.runCount) }));
  fill('scrape-sources', d.bySource.length
    ? d.bySource.map((s) => el('tr', {}, [
      el('td', { text: s.source || t('empty') }),
      el('td', { class: 'num', text: int.format(s.runs) }),
      el('td', { class: 'num', text: int.format(s.failed) }),
      el('td', { class: 'num', text: count(s.read) }),
      el('td', { class: 'num', text: count(s.valid) }),
      el('td', { class: 'num', text: usd(s.costUsd) }),
      el('td', { class: 'num', text: count(s.creditsUsed) }),
    ]))
    : [emptyRow(7, t('runs.empty'))]);

  setText('rules-count', inBrackets(d.rules.length));
  fill('rules-rows', d.rules.length
    ? d.rules.map((r) => {
      const age = r.ageFrom === null && r.ageTo === null ? '–' : t('rules.age', { a: count(r.ageFrom ?? 0), b: count(r.ageTo) });
      const on = r.active && r.scraping;
      return el('tr', {}, [
        el('td', {}, recordLink(d, 'rules', r.id, r.name || r.id)),
        el('td', { text: r.campaignName || '–' }),
        el('td', {}, on ? badge('good', '●', t('rules.on')) : badge('neutral', '○', r.active ? t('rules.off') : t('rules.inactive'))),
        el('td', { text: r.supplier }),
        el('td', { text: r.sources.join(', ') || '–' }),
        el('td', { class: 'nowrap', text: age }),
        el('td', { class: 'num', text: count(r.limitPerRun) }),
        el('td', { class: 'num', text: usd(r.capRunUsd) }),
        el('td', { class: 'num', text: usd(r.capMonthUsd) }),
        el('td', { text: r.schedule ? label('schedule', r.schedule) : '–' }),
      ]);
    })
    : [emptyRow(10, t('rules.empty'))]);

  setText('runs-count', inBrackets(d.runCount));
  setText('runs-sub', d.runCount > d.runs.length ? t('runs.subLimited', { shown: int.format(d.runs.length), n: int.format(d.runCount) }) : t('runs.sub'));
  fill('runs-rows', d.runs.length
    ? d.runs.map((r) => {
      const [kind, icon] = ownOr(RUN_BADGE, r.status, ['neutral', '?']);
      const credits = r.creditsUsed === null && r.creditsPlanned === null
        ? '–'
        : t('runs.credits', { used: count(r.creditsUsed), planned: count(r.creditsPlanned) });
      return el('tr', {}, [
        el('td', { class: 'nowrap' }, [recordLink(d, 'runs', r.id, dateTime(r.started)), testTag(r.test)]),
        el('td', {}, [document.createTextNode(r.source || '–'), r.provider ? el('div', { class: 'muted', text: r.provider }) : null]),
        el('td', {}, badge(kind, icon, r.status ? label('run', r.status) : t('empty'))),
        el('td', { class: 'num', text: count(r.available) }),
        el('td', { class: 'num', text: count(r.read) }),
        el('td', { class: 'num', text: count(r.valid) }),
        el('td', { class: 'num', text: usd(r.costUsd) }),
        el('td', { class: 'num', text: usd(r.capUsd) }),
        el('td', { class: 'num nowrap', text: credits }),
        el('td', { text: [r.campaignName, r.pot].filter(Boolean).join(' · ') || '–' }),
        el('td', { class: 'wide', text: r.error }),
      ]);
    })
    : [emptyRow(11, t('runs.empty'))]);
}

// --- Fehler und Alerts -----------------------------------------------------

/** Eine Zeile des Fehler-Logs, gleich aufgebaut wie in der Übersicht (renderErrors in app.js). */
function logRow(e) {
  // Eine unbekannte Stufe erscheint mit ihrem Wert aus Airtable und neutralem Zeichen.
  const [kind, icon] = ownOr(LEVEL_BADGE, e.level, LEVEL_BADGE.info);
  const detail = [e.short, e.message].filter(Boolean).join(' – ');
  const ids = [e.leadId && t('log.lead', { id: e.leadId }), e.callId && t('log.call', { id: e.callId })].filter(Boolean).join(' · ');
  return el('tr', {}, [
    el('td', { class: 'nowrap', text: dateTime(e.time) }),
    el('td', {}, badge(kind, icon, label('level', e.level))),
    el('td', { text: e.source }),
    el('td', { text: e.workflow }),
    el('td', { class: 'wide' }, [document.createTextNode(detail), ids ? el('div', { class: 'muted', text: ids }) : null]),
    el('td', { text: e.alertSent ? t('log.sent') : t('log.notSent') }),
  ]);
}

function renderAlerts(d) {
  fill('alerts-tiles', [
    tile(t('level.critical'), int.format(d.open.critical), t('alerts.openNote')),
    tile(t('level.error'), int.format(d.open.error), t('alerts.openNote')),
    tile(t('level.warn'), int.format(d.open.warn), t('alerts.noAlertNote')),
    // Info und Einträge mit leerer oder unbekannter Stufe lösen keinen Alert aus; die Kachel erscheint nur, wenn es welche gibt.
    d.open.info + d.open.other ? tile(t('alerts.other'), int.format(d.open.info + d.open.other), t('alerts.otherNote')) : null,
    tile(t('alerts.pending'), int.format(d.alertPending), d.alertPending ? t('alerts.pendingNote') : t('alerts.pendingNone')),
    tile(t('alerts.sent'), int.format(d.alertSent), t('alerts.sentNote')),
    tile(t('alerts.resolved'), int.format(d.resolvedCount), t('alerts.resolvedNote')),
  ].filter(Boolean));
  const bars = (rows) => rows.map((r) => ({ label: r.status === '(leer)' ? t('empty') : r.status, count: r.count }));
  hbars('alerts-sources', bars(d.bySource), t('log.empty'));
  hbars('alerts-workflows', bars(d.byWorkflow), t('log.empty'));
  setText('alerts-workflows-sub', d.workflowCount > d.byWorkflow.length
    ? t('alerts.workflowsLimited', { shown: int.format(d.byWorkflow.length), n: int.format(d.workflowCount) })
    : '');
  setText('alerts-open-count', inBrackets(d.openCount));
  setText('alerts-open-sub', d.openCount > d.items.length ? t('alerts.openLimited', { shown: int.format(d.items.length), n: int.format(d.openCount) }) : t('log.sub'));
  fill('alerts-open', d.items.length ? d.items.map(logRow) : [emptyRow(6, t('log.empty'))]);
  setText('alerts-resolved-count', inBrackets(d.resolvedCount));
  setText('alerts-resolved-sub', d.resolvedCount > d.resolved.length
    ? `${t('alerts.resolvedSub')} · ${t('alerts.resolvedLimited', { shown: int.format(d.resolved.length), n: int.format(d.resolvedCount) })}`
    : t('alerts.resolvedSub'));
  fill('alerts-resolved', d.resolved.length ? d.resolved.map(logRow) : [emptyRow(6, t('alerts.resolvedEmpty'))]);
}

// --- Berufsgruppen (#284): nur Anzeige ---------------------------------------

/** Regel und Kampagne eines Vorschlags in einer Zelle; ohne Regel ein Strich. */
const ruleCell = (p) => el('td', {}, [el('span', { text: p.ruleName || '–' }), p.campaignName ? el('span', { class: 'tag', text: p.campaignName }) : null]);
const kindText = (p) => (p.kind ? label('pkind', p.kind) : '–');

function renderJobGroups(d) {
  const c = d.counts;
  setText('jobs-sub', t('jobs.sub', { date: dayOnly(d.today), tz: d.timezone }));
  fill('jobs-tiles', [
    tile(t('jobs.open'), int.format(c.vorgeschlagen), t('jobs.openNote')),
    tile(t('jobs.accepted'), int.format(c.angenommen), t('jobs.acceptedNote')),
    tile(t('jobs.implemented'), int.format(c.umgesetzt), t('jobs.implementedNote')),
    tile(t('jobs.closed'), int.format(c.abgelehnt + c.verfallen), t('jobs.closedNote', { rejected: int.format(c.abgelehnt), expired: int.format(c.verfallen) })),
  ]);

  const r = d.report;
  setText('jobs-report-sub', r ? t('jobs.reportCount', { n: int.format(d.reportCount) }) : '');
  fill('jobs-report', r
    ? [
      el('tr', {}, [el('td', { text: t('jobs.reportName') }), el('td', {}, recordLink(d, 'reports', r.id, r.name || r.id))]),
      el('tr', {}, [el('td', { text: t('jobs.reportCreated') }), el('td', { text: r.createdAt ? dateTime(r.createdAt) : '–' })]),
      el('tr', {}, [el('td', { text: t('jobs.reportData') }), el('td', {}, [
        el('span', { text: `${dayOnly(r.dataDate) || '–'} ` }),
        r.stale ? badge('warning', '!', t('jobs.reportStale')) : badge('good', '✓', t('jobs.reportFresh')),
      ])]),
      el('tr', {}, [el('td', { text: t('jobs.reportCredits') }), el('td', { text: count(r.credits) })]),
    ]
    : [emptyRow(2, t('jobs.reportEmpty'))]);
  setText('jobs-report-text', r ? r.summary || t('jobs.noSummary') : '');

  setText('jobs-open-count', inBrackets(d.openCount));
  setText('jobs-open-sub', d.openCount > d.open.length
    ? `${t('jobs.openSub')} · ${t('jobs.openLimited', { shown: int.format(d.open.length), n: int.format(d.openCount) })}`
    : t('jobs.openSub'));
  fill('jobs-open', d.open.length
    ? d.open.map((p) => el('tr', {}, [
      el('td', {}, recordLink(d, 'proposals', p.id, p.term || p.id)),
      el('td', { text: kindText(p) }),
      ruleCell(p),
      el('td', { text: p.group || '–' }),
      el('td', { text: p.metrics || '–' }),
      el('td', { text: p.reason || '–' }),
      el('td', { class: 'nowrap' }, [el('span', { text: `${dayOnly(p.expires) || '–'} ` }), p.expired ? badge('serious', '!', t('jobs.expired')) : null]),
    ]))
    : [emptyRow(7, t('jobs.openEmpty'))]);

  setText('jobs-history-count', inBrackets(d.historyCount));
  setText('jobs-history-sub', d.historyCount > d.history.length
    ? `${t('jobs.historySub')} · ${t('jobs.historyLimited', { shown: int.format(d.history.length), n: int.format(d.historyCount) })}`
    : t('jobs.historySub'));
  fill('jobs-history', d.history.length
    ? d.history.map((p) => {
      const [kind, icon] = ownOr(PROPOSAL_BADGE, p.status, ['serious', '?']);
      return el('tr', {}, [
        el('td', {}, recordLink(d, 'proposals', p.id, p.term || p.id)),
        el('td', { text: kindText(p) }),
        ruleCell(p),
        el('td', {}, badge(kind, icon, p.status ? label('pstatus', p.status) : t('empty'))),
        el('td', { class: 'nowrap', text: p.decidedAt ? dateTime(p.decidedAt) : '–' }),
        el('td', { class: 'nowrap', text: p.implementedAt ? dateTime(p.implementedAt) : '–' }),
        el('td', { class: 'nowrap', text: dayOnly(p.expires) || '–' }),
      ]);
    })
    : [emptyRow(7, t('jobs.historyEmpty'))]);

  fill('jobs-terms', d.rules.length
    ? d.rules.map((rule) => el('tr', {}, [
      el('td', {}, recordLink(d, 'rules', rule.id, rule.name || rule.id)),
      el('td', { text: rule.campaignName || '–' }),
      el('td', { class: 'num', text: rule.fromRepo ? '–' : int.format(rule.termCount) }),
      el('td', { class: 'terms', text: rule.fromRepo ? t('jobs.fromRepo') : rule.terms.join(' · ') }),
    ]))
    : [emptyRow(4, t('jobs.termsEmpty'))]);
}

// --- Seitenwechsel ---------------------------------------------------------

const PAGE_RENDER = { campaigns: renderCampaigns, leads: renderLeads, calls: renderCalls, scraping: renderScraping, alerts: renderAlerts, jobgroups: renderJobGroups };

/** Zeichnet eine Seite aus ihrer Antwort; die Übersicht zeichnet app.js selbst. */
function renderPage(page, d) {
  state.timezone = d.timezone;
  PAGE_RENDER[page](d);
  if (page === 'leads') {
    if (view.detailId && view.detailScope !== state.scope) openLead(view.detailId);
    else renderLeadDetail();
  }
  if (page === 'calls') {
    if (view.transcriptId && view.transcriptScope !== state.scope) openTranscript(view.transcriptId);
    else renderTranscript();
  }
  pageView(page).hidden = false;
}

/** Blendet genau die offene Seite ein (sofern sie Daten hat) und markiert sie in der Navigation. */
function syncViews() {
  for (const name of PAGES) pageView(name).hidden = name !== view.page || !pageData(name);
  for (const link of document.querySelectorAll('.pages a')) {
    if (link.dataset.page === view.page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

/** Aufruf am Ende von setLang() in app.js: Platzhalter übersetzen und die offene Seite neu zeichnen. */
function afterLang() {
  for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.setAttribute('placeholder', t(node.dataset.i18nPlaceholder));
  if (view.page === 'overview') return;
  syncViews(); // setLang() hat die Übersicht neu gezeichnet und dabei eingeblendet
  if (view.data[view.page]) drawPage(view.page, view.data[view.page]);
  pageBanners(view.data[view.page], state.fetchError);
}

/** Stellt die Seite aus der Adresse (#campaigns …) dar und lädt ihre Daten. */
function showPage() {
  view.page = pageFromHash();
  view.problem = null; // die Meldung gehört zur vorigen Seite
  const data = pageData(view.page);
  syncViews();
  // Vorhandene Daten sofort zeigen (mit ihrem Zeitstempel), dann neu laden.
  if (data && view.page === 'overview') render(data);
  else if (data) drawPage(view.page, data);
  state.dataAt = data ? data.dataAt : null;
  if (!data) state.loaded = false;
  pageBanners(data, '');
  renderAge();
  load();
}

/** Aufruf aus start() in app.js, vor dem ersten load(): Seite aus der Adresse übernehmen, Bedienelemente anschließen. */
function initPages() {
  // Reihenfolge mit Absicht: erst alles anschließen, was in einer anderen Fassung der index.html fehlen könnte.
  // Scheitert das, bleibt view.page auf 'overview' und nichts hört auf die Adresse: start() in app.js fängt den
  // Fehler, und load() lädt die Übersicht, auch wenn die Adresse auf eine andere Seite zeigt.
  $('leads-q').addEventListener('input', () => searchLeads(false));
  $('leads-status').addEventListener('change', () => searchLeads(true));
  $('leads-campaign').addEventListener('change', () => searchLeads(true));
  $('history-close').addEventListener('click', closeLead);
  $('transcript-close').addEventListener('click', closeTranscript);
  for (const name of PAGES) if (!pageView(name)) throw new Error(`Bereich der Seite „${name}“ fehlt in index.html`);
  window.addEventListener('hashchange', showPage);
  view.page = pageFromHash();
  syncViews();
}
