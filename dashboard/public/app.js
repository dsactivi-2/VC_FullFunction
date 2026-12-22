// Oberfläche der StepSales Kommandozentrale. Liest nur /api/me, /api/summary und /api/live.
// Alle Werte aus den Antworten gehen über textContent in die Seite, nie als HTML.
// Texte stehen in i18n.js; Design und Sprache merkt sich der Browser.
// Die Seiten Kampagnen, Leads, Scraping, Fehler und Alerts und der Seitenwechsel stehen in pages.js (#222).
'use strict';

const REFRESH_MS = 60_000;
const LANGS = ['de', 'en', 'bs'];
const I18N = globalThis.STEPSALES_I18N;

const MODE = {
  ready: ['good', '✓'],
  stopped: ['critical', '■'],
  config_error: ['critical', '✕'],
  outside_window: ['neutral', '⏸'],
  unknown: ['serious', '?'],
};
const LEVEL_BADGE = { critical: ['critical', '✕'], error: ['critical', '!'], warn: ['warning', '!'], info: ['neutral', 'i'] };

const state = { scope: 'all', lang: 'de', data: null, dataAt: null, loaded: false, fetchError: '', timer: null, timezone: 'Europe/Berlin', viewer: '', live: undefined, control: null, controlMessage: '', proposals: null, proposalsAt: 0 };

const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* privates Fenster: Wahl gilt bis zum Neuladen */ } },
};

// --- Texte -----------------------------------------------------------------

function t(key, params = {}) {
  const text = I18N[state.lang][key] ?? I18N.de[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
}
/** Übersetzt einen Wert aus Airtable (Status, Ergebnis); unbekannte Werte bleiben, wie sie sind. */
const label = (group, key) => (key ? I18N[state.lang][`${group}.${key}`] ?? key : t('empty'));

let int, eur, pct, locale;
function setFormats() {
  // 'locale' ist eine Liste: der erste Eintrag, für den dieser Browser wirklich Daten hat, gilt.
  // Chrome meldet Bosnisch als unterstützt, hat aber keine Daten dafür und schreibt dann
  // "Mon" und "€ 9,540". Geprüft wird deshalb das Ergebnis, nicht die Auskunft des Browsers.
  const monday = new Date(Date.UTC(2024, 0, 1, 12));
  const dayName = (tag) => new Intl.DateTimeFormat(tag, { weekday: 'long', timeZone: 'UTC' }).format(monday);
  const usable = (tag) => {
    try {
      return tag.startsWith('en') || !['Monday', 'Mon'].includes(dayName(tag));
    } catch {
      return false;
    }
  };
  locale = t('locale').split(',').find(usable) || 'de-DE';
  int = new Intl.NumberFormat(locale);
  eur = new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
  pct = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });
}
function timeFormat(options) {
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: state.timezone });
  } catch {
    return new Intl.DateTimeFormat(locale, options);
  }
}
const clock = (iso) => (iso ? timeFormat({ hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(iso)) : '–');
const dateTime = (iso) => (iso ? timeFormat({ day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)) : '–');
const utcDay = (date, options) => new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`));
const dayLabel = (date) => utcDay(date, { weekday: 'short', day: '2-digit', month: '2-digit' });
const weekday = (date) => utcDay(date, { weekday: 'short' });

// --- DOM-Helfer ------------------------------------------------------------

const $ = (id) => document.getElementById(id);
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'data') Object.assign(node.dataset, value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) if (child) node.append(child);
  return node;
}
const setText = (id, value) => { $(id).textContent = value; };
const fill = (id, nodes) => $(id).replaceChildren(...nodes);
const badge = (kind, icon, text) => el('span', { class: `badge badge-${kind}`, data: { icon }, text });

// --- Design und Sprache ----------------------------------------------------

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const currentTheme = () => document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light');

function renderThemeButton() {
  const dark = currentTheme() === 'dark';
  const button = $('theme');
  button.textContent = t(dark ? 'theme.toLight' : 'theme.toDark');
  button.dataset.icon = dark ? '☀' : '☾';
  button.setAttribute('aria-pressed', String(dark));
}

function applyStaticTexts() {
  document.documentElement.lang = state.lang;
  document.title = t('app.title');
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll('[data-i18n-aria]')) node.setAttribute('aria-label', t(node.dataset.i18nAria));
  $('lang').value = state.lang;
  renderThemeButton();
}

function setLang(lang, remember) {
  state.lang = LANGS.includes(lang) ? lang : 'de';
  if (remember) store.set('stepsales.lang', state.lang);
  setFormats();
  applyStaticTexts();
  if (state.data) drawOverview(state.data); // ein Zeichenfehler hält den Sprachwechsel nicht auf
  // Auch ohne Auswahl: Steht nur die Meldung zu einem Klick da, wechselt sie mit der Sprache (#221).
  if (state.control || state.controlMessage) drawControl();
  drawProposals();
  overviewBanners(state.data, state.fetchError);
  renderAge();
  setText('viewer', state.viewer ? t('app.viewer', { email: state.viewer }) : '');
  if (typeof afterLang === 'function') afterLang(); // fehlt pages.js, läuft die Übersicht ohne die Seiten
}

// --- Anzeige ---------------------------------------------------------------

function banner(kind, title, text) {
  return el('div', { class: `banner banner-${kind}`, role: kind === 'critical' ? 'alert' : 'status' }, [
    el('div', {}, [el('strong', { text: `${title} ` }), document.createTextNode(text)]),
  ]);
}

function renderBanners(data, fetchErrorKey) {
  const list = [];
  if (fetchErrorKey) list.push(banner('critical', t('banner.noConnection'), t(fetchErrorKey)));
  if (data && data.source && !data.source.ok) {
    const cause = t(`source.${data.source.code || 'error'}`, { status: data.source.status });
    const rest = data.source.stale ? t('banner.stale', { time: clock(data.dataAt) }) : t('banner.noData');
    list.push(banner('critical', t('banner.airtable'), `${cause}. ${rest}`));
  }
  if (data && data.truncated && data.truncated.length) {
    list.push(banner('warning', t('banner.truncated'), t('banner.truncatedText', { tables: data.truncated.join(', ') })));
  }
  if (data && data.mode && data.mode.testOnly) {
    const reasons = data.mode.testOnlyReasons.map((code) => t(`testonly.${code}`)).join('; ');
    list.push(banner('info', t('banner.testMode'), t('banner.testModeText', { reasons })));
  }
  fill('banners', list);
}

function renderTiles(d) {
  const [kind, icon] = MODE[d.mode.state] || MODE.unknown;
  $('mode-badge').replaceWith(Object.assign(badge(kind, icon, t(`mode.${d.mode.state in MODE ? d.mode.state : 'unknown'}`)), { id: 'mode-badge' }));
  setText('mode-reason', `${t(`reason.${d.mode.reasonCode}`)}. ${t('mode.hours', { a: d.mode.windowStart, b: d.mode.windowEnd, tz: d.mode.timezone })}`);

  const { configured, requested, busy, free } = d.lines;
  setText('lines-busy', int.format(busy));
  setText('lines-of', t('lines.of', { n: int.format(configured) }));
  const share = configured > 0 ? Math.min(1, busy / configured) : 0;
  $('lines-fill').style.width = `${Math.round(share * 100)}%`;
  $('lines-fill').classList.toggle('full', configured > 0 && busy >= configured);
  $('lines-meter').setAttribute('aria-label', t('lines.aria', { busy, n: configured }));
  const linesNote = busy > configured ? t('lines.over', { n: int.format(busy - configured) }) : t('lines.free', { n: int.format(free) });
  // Wunsch über der Obergrenze: sagen, dass weniger Leitungen gelten als in Airtable eingestellt.
  setText('lines-note', requested > configured ? `${linesNote} · ${t('lines.capped', { requested: int.format(requested), n: int.format(configured) })}` : linesNote);

  const c = d.calls.today;
  setText('calls-today', int.format(c.total));
  const parts = [t('calls.answered', { n: int.format(c.answered) }), t('calls.notReached', { n: int.format(c.notReached) })];
  if (c.running) parts.push(t('calls.running', { n: int.format(c.running) }));
  if (c.stuck) parts.push(t('calls.stuck', { n: int.format(c.stuck) }));
  setText('calls-today-note', parts.join(' · '));

  const finished = c.total - c.running - c.stuck;
  const of = (count) => t('rate.of', { a: int.format(count), b: int.format(finished) });
  setText('answer-rate', c.answerRate === null ? '–' : pct.format(c.answerRate));
  setText('answer-rate-note', c.answerRate === null ? t('rate.none') : of(c.answered));
  setText('fail-rate', c.failRate === null ? '–' : pct.format(c.failRate));
  setText('fail-rate-note', c.failRate === null ? t('rate.none') : of(c.failed));

  const o = d.errors.open;
  setText('errors-open', int.format(o.critical + o.error));
  setText('errors-open-note', t('errors.openNote', { c: int.format(o.critical), e: int.format(o.error), w: int.format(o.warn) }));
}

function showTooltip(target, lines) {
  const tip = $('tooltip');
  tip.replaceChildren(el('strong', { text: lines[0] }), ...lines.slice(1).map((text) => el('span', { text })));
  tip.hidden = false;
  const box = target.getBoundingClientRect();
  const width = tip.offsetWidth;
  tip.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, box.left + box.width / 2 - width / 2))}px`;
  tip.style.top = `${Math.max(8, box.top - tip.offsetHeight - 6)}px`;
}
const hideTooltip = () => { $('tooltip').hidden = true; };

function renderDays(d) {
  const days = d.calls.perDay;
  const max = Math.max(...days.map((x) => x.total));
  fill('table-days', days.map((x) => el('tr', {}, [
    el('td', { text: dayLabel(x.date) }),
    el('td', { class: 'num', text: int.format(x.total) }),
    el('td', { class: 'num', text: int.format(x.answered) }),
    el('td', { class: 'num', text: int.format(x.failed) }),
  ])));
  if (max === 0) {
    fill('chart-days', [el('p', { class: 'empty', text: t('days.empty') })]);
    return;
  }
  // Achse auf eine runde Zahl; Beschriftung nur am Höchstwert und heute, der Rest steht in Tooltip und Tabelle.
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => max / s <= 5);
  const top = Math.ceil(max / step) * step;
  const plot = el('div', { class: 'plot' });
  for (const tick of [top, top / 2]) {
    if (!Number.isInteger(tick)) continue;
    const line = el('div', { class: 'gridline' }, el('span', { text: int.format(tick) }));
    line.style.bottom = `${(tick / top) * 100}%`;
    plot.append(line);
  }
  const todayIndex = days.length - 1;
  const maxIndex = days.findIndex((x) => x.total === max);
  days.forEach((x, i) => {
    const column = el('i');
    column.style.height = `${(x.total / top) * 100}%`;
    const text = [
      t('calls.count', { n: int.format(x.total) }), dayLabel(x.date),
      t('calls.answered', { n: int.format(x.answered) }), t('calls.failed', { n: int.format(x.failed) }),
    ];
    const bar = el('button', { class: 'bar', type: 'button', 'aria-label': text.join(', ') }, [
      (i === todayIndex || i === maxIndex) && x.total > 0 ? el('b', { text: int.format(x.total) }) : null,
      column,
    ]);
    bar.addEventListener('pointerenter', () => showTooltip(column, text));
    bar.addEventListener('focus', () => showTooltip(column, text));
    bar.addEventListener('pointerleave', hideTooltip);
    bar.addEventListener('blur', hideTooltip);
    plot.append(bar);
  });
  const axis = el('div', { class: 'axis', 'aria-hidden': 'true' }, days.map((x, i) =>
    el('span', { class: i === todayIndex ? 'today' : '', text: i === todayIndex ? t('days.today') : weekday(x.date) })));
  fill('chart-days', [plot, axis]);
}

function hbars(id, rows, emptyText) {
  if (!rows.length) {
    fill(id, [el('p', { class: 'empty', text: emptyText })]);
    $(id).style.display = 'block';
    return;
  }
  $(id).style.display = '';
  const max = Math.max(...rows.map((r) => r.count));
  fill(id, rows.flatMap((r) => {
    const bar = el('div', { class: 'fill' });
    bar.style.width = `${(r.count / max) * 100}%`;
    return [el('span', { class: 'label', text: r.label }), el('div', { class: 'track' }, bar), el('span', { class: 'n', text: int.format(r.count) })];
  }));
}

function statTile(title, value, note) {
  return el('article', { class: 'tile' }, [el('h2', { text: title }), el('p', { class: 'value', text: int.format(value) }), el('p', { class: 'note', text: note })]);
}

function renderQueue(d) {
  const q = d.queue;
  setText('queue-sub', t('queue.sub', { n: int.format(q.maxAttempts) }));
  fill('queue', [
    statTile(t('queue.now'), q.dialableNow, t('queue.nowNote')),
    statTile(t('queue.later'), q.waiting, t('queue.laterNote')),
    statTile(t('queue.cbDue'), q.callbacksDue, q.callbacksOverdue ? t('queue.cbOverdue', { n: int.format(q.callbacksOverdue) }) : t('queue.cbNoneOverdue')),
    statTile(t('queue.cbPlanned'), q.callbacksScheduled, t('queue.cbPlannedNote')),
    statTile(t('queue.cbBlocked'), q.callbacksBlocked, q.callbacksBlocked ? t('queue.cbBlockedNote') : t('queue.none')),
    statTile(t('queue.second'), q.secondCalls, t('queue.secondNote')),
  ]);
}

function leadLink(d, id, text) {
  return el('a', { href: `${d.airtable.base}/${d.airtable.tables.leads}/${encodeURIComponent(id)}`, target: '_blank', rel: 'noopener noreferrer', text: text || id });
}

function renderReview(d) {
  setText('review-count', d.review.count ? `(${int.format(d.review.count)})` : '');
  if (!d.review.items.length) {
    fill('review', [el('tr', {}, el('td', { colspan: '5', class: 'empty', text: t('review.empty') }))]);
    return;
  }
  fill('review', d.review.items.map((r) => el('tr', {}, [
    el('td', {}, [leadLink(d, r.id, r.firma), r.test ? el('span', { class: 'tag', text: t('tag.test') }) : null]),
    el('td', { text: label('lead', r.status) }),
    el('td', { class: 'wide', text: r.note }),
    el('td', { class: 'nowrap', text: dateTime(r.lastAttempt) }),
    el('td', { class: 'num', text: int.format(r.attempts) }),
  ])));
}

function renderInReview(d) {
  setText('inreview-count', d.inReview.count ? `(${int.format(d.inReview.count)})` : '');
  // Freigegeben und abgelehnt wird im Airtable-Interface (#288): Link zur Seite „Leads in Prüfung“. Die Adresse
  // kommt vom Worker; nur eine Seiten-ID von Airtable wird zum Link, sonst bleibt er aus.
  const review = d.airtable && d.airtable.pages ? d.airtable.pages.review : '';
  const link = $('inreview-link');
  // Fehlt das Element in einer älteren Seite, bleibt nur der Link aus; die Tabelle darunter wird trotzdem gefüllt.
  if (!link) {
    // kein Link
  } else if (typeof review === 'string' && /^pag[A-Za-z0-9]{14}$/.test(review)) {
    link.setAttribute('href', `${d.airtable.base}/${review}`);
    link.hidden = false;
  } else {
    link.removeAttribute('href');
    link.hidden = true;
  }
  const canReview = !!(d.airtable && d.airtable.canReview);
  drawReviewStatus(canReview);
  if (!d.inReview.items.length) {
    fill('inreview', [el('tr', {}, el('td', { colspan: '4', class: 'empty', text: t('inreview.empty') }))]);
    return;
  }
  fill('inreview', d.inReview.items.map((r) => el('tr', {}, [
    el('td', {}, [leadLink(d, r.id, r.firma), r.test ? el('span', { class: 'tag', text: t('tag.test') }) : null]),
    el('td', { class: 'wide', text: r.reasons.length ? r.reasons.map((code) => label('inreview.reason', code)).join(' · ') : t('empty') }),
    el('td', { class: 'nowrap', text: dateTime(r.checkedAt) }),
    el('td', { class: 'nowrap' }, el('span', { class: 'control-actions' }, [
      reviewButton(r, 'freigegeben', canReview),
      reviewButton(r, 'abgelehnt', canReview),
    ])),
  ])));
}

// --- Freigeben und ablehnen (#288, Schritt 2) --------------------------------

const REVIEW_MESSAGE_MS = 30_000;

function reviewButton(r, value, canReview) {
  const approve = value === 'freigegeben';
  const firma = r.firma || r.id;
  const text = t(approve ? 'inreview.approve' : 'inreview.reject');
  const button = controlButton(text, () => sendReview(r, value, t(approve ? 'inreview.confirmApprove' : 'inreview.confirmReject', { firma })), !canReview || !!state.reviewBusy);
  button.setAttribute('aria-label', `${text}: ${firma}`);
  return button;
}

/** Zeile unter der Liste: Meldung zum letzten Klick, sonst der Hinweis „Nur Anzeige“, wenn der Schreib-Token fehlt. */
function drawReviewStatus(canReview) {
  setText('inreview-status', reviewMessageText() || (canReview ? '' : t('control.readOnly')));
}

/** Meldung zum letzten Klick in der aktuellen Sprache; ohne Meldung leer. */
function reviewMessageText() {
  const m = state.reviewMessage;
  if (!m) return '';
  // Codes des Workers mit eigenem Text; alle anderen zeigt „Nicht gespeichert (Code)“.
  const own = m.key === 'control.failed' ? `inreview.fail.${m.params.code}` : '';
  return `${m.firma}: ${own && own in I18N.de ? t(own) : t(m.key, m.params)}`;
}

/**
 * Eigene Sperre statt der von „Steuerung“: Während eine Freigabe läuft, muss „Ausschalten“ des Wählbetriebs
 * erreichbar bleiben. Die Sperre gilt, bis die Übersicht neu geladen ist; so ist kein Klick auf einen Lead
 * möglich, über den gerade entschieden wurde.
 */
async function sendReview(r, value, question) {
  if (state.reviewBusy || !window.confirm(question)) return;
  state.reviewBusy = true;
  $('inreview').querySelectorAll('button').forEach((node) => { node.disabled = true; });
  try {
    // `seen`: der Stand, über den die Person entscheidet. Hat er sich geändert, lehnt der Worker die Freigabe ab.
    const message = await postControl({ action: 'review', id: r.id, value, seen: { reasons: r.reasons, checkedAt: r.checkedAt } });
    state.reviewMessage = { ...message, firma: r.firma || r.id };
    drawReviewStatus(true);
    const shown = (state.reviewMessageNo = (state.reviewMessageNo || 0) + 1);
    setTimeout(() => {
      if (state.reviewMessageNo !== shown) return;
      state.reviewMessage = null;
      drawReviewStatus(!!(state.data && state.data.airtable && state.data.airtable.canReview));
    }, REVIEW_MESSAGE_MS);
    await load();
  } finally {
    state.reviewBusy = false;
    if (state.data) drawOverview(state.data);
  }
}

const kv = (id, rows, emptyText) => fill(id, rows.length
  ? rows.map(([k, v]) => el('tr', {}, [el('td', { text: k }), el('td', { text: v })]))
  : [el('tr', {}, el('td', { class: 'empty', text: emptyText }))]);

function renderMoney(d) {
  const o = d.offers;
  const hints = [];
  if (o.expiringSoon) hints.push(t('offers.expiring', { n: int.format(o.expiringSoon) }));
  if (o.overdueOpen) hints.push(t('offers.overdue', { n: int.format(o.overdueOpen) }));
  setText('offers-sub', [t('offers.sub', { n: int.format(o.openCount), sum: eur.format(o.openValue) }), ...hints].join(' · '));
  kv('offers', o.byStatus.map((s) => [label('offer', s.status), int.format(s.count)]), t('offers.empty'));

  const p = d.payments;
  const problems = [];
  if (p.mismatch) problems.push(t('payments.mismatch', { n: int.format(p.mismatch) }));
  if (p.failed) problems.push(t('payments.failed', { n: int.format(p.failed) }));
  setText('payments-sub', [t('payments.sub', { a: eur.format(p.pendingAmount), b: eur.format(p.paidAmount) }), ...problems].join(' · '));
  kv('payments', p.byStatus.map((s) => [label('payment', s.status), int.format(s.count)]), t('payments.empty'));

  kv('onboarding', [
    [t('onboarding.paid'), int.format(d.onboarding.paid)],
    [t('onboarding.pending'), int.format(d.onboarding.pending)],
    [t('onboarding.fulfilled'), int.format(d.onboarding.fulfilled)],
  ], '');
}

function renderErrors(d) {
  const items = d.errors.items;
  setText('errors-count', items.length ? `(${int.format(items.length)})` : '');
  if (!items.length) {
    fill('errors', [el('tr', {}, el('td', { colspan: '6', class: 'empty', text: t('log.empty') }))]);
    return;
  }
  fill('errors', items.map((e) => {
    const [kind, icon] = Object.hasOwn(LEVEL_BADGE, e.level) ? LEVEL_BADGE[e.level] : LEVEL_BADGE.info;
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
  }));
}

function render(d) {
  state.timezone = d.mode.timezone;
  renderTiles(d);
  renderDays(d);
  const finished = d.calls.outcomes.reduce((sum, o) => sum + o.count, 0);
  setText('outcomes-sub', t('outcomes.sub', { n: int.format(finished) }));
  hbars('outcomes', d.calls.outcomes.map((o) => ({ label: label('outcome', o.key), count: o.count })), t('outcomes.empty'));
  renderQueue(d);
  renderReview(d);
  renderInReview(d);
  renderMoney(d);
  const totalLeads = d.pipeline.reduce((sum, p) => sum + p.count, 0);
  setText('pipeline-sub', t('pipeline.sub', { n: int.format(totalLeads) }));
  hbars('pipeline', d.pipeline.map((p) => ({ label: label('lead', p.status), count: p.count })), t('pipeline.empty'));
  renderErrors(d);
  renderLive(state.live);
  $('content').hidden = false;
}

function renderAge() {
  if (!state.dataAt) {
    setText('data-age', state.loaded ? t('app.nodata') : t('app.loading'));
    return;
  }
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(state.dataAt)) / 1000));
  const ago = seconds < 90 ? t('app.agoSeconds', { n: seconds }) : t('app.agoMinutes', { n: Math.round(seconds / 60) });
  setText('data-age', t('app.dataAt', { time: clock(state.dataAt), ago }));
}

// --- Systeme live (Stufe 2) -----------------------------------------------

const LIVE_BADGE = { ok: ['good', '✓'], not_configured: ['neutral', '–'], auth: ['critical', '✕'], unreachable: ['critical', '✕'], error: ['critical', '!'] };
const money = (amount, currency = 'EUR') => new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount);

function liveCard(key, src, body) {
  const code = src && src.code in LIVE_BADGE ? src.code : 'unreachable';
  const [kind, icon] = LIVE_BADGE[code];
  const head = el('h3', {}, [document.createTextNode(`${t(`${key}.title`)} `), badge(kind, icon, t(`live.${code}`, { status: src ? src.status : 0 }))]);
  let content;
  if (code === 'ok' && src.data) content = body(src.data);
  else content = [el('p', { class: 'note', text: t(code === 'not_configured' ? 'live.notConfiguredText' : 'live.failText') })];
  return el('article', { class: 'tile' }, [head, ...content]);
}

/** Zahl aus einer gedeckelten Abfrage: als Untergrenze kennzeichnen (#640). */
const atLeast = (partial, text) => (partial ? t('live.atLeast', { n: text }) : text);

function renderLive(live) {
  if (live === undefined) return; // lädt noch
  if (!live) {
    // Kein Ergebnis vom Worker: alle drei als nicht erreichbar zeigen, nie als OK.
    live = { livekit: null, n8n: null, apify: null, stripe: null };
  }
  fill('live', [
    liveCard('livekit', live.livekit, (d) => [
      el('p', { class: 'value', text: int.format(d.activeRooms) }),
      el('p', { class: 'note', text: t('livekit.summary', { r: int.format(d.activeRooms), p: int.format(d.participants) }) }),
      d.rooms.length
        ? el('ul', { class: 'live-list' }, d.rooms.slice(0, 20).map((r) => el('li', {}, [
          badge('good', '●', t('livekit.since', { time: clock(r.since) })),
          document.createTextNode(` ${r.name}`),
          el('span', { class: 'muted', text: ` · ${t('livekit.people', { n: int.format(r.participants) })}` }),
        ])))
        : el('p', { class: 'note', text: t('livekit.none') }),
    ]),
    liveCard('n8n', live.n8n, (d) => [
      el('p', { class: 'note', text: t('n8n.summary', { a: int.format(d.active), i: int.format(d.inactive), e: atLeast(d.errorsPartial, int.format(d.errors24h)) }) }),
      // Alle Workflows des Projekts (Filter im Worker), inaktive mit eigenem Badge am Ende.
      el('ul', { class: 'live-list' }, d.workflows.slice(0, 40).map((w) => el('li', { class: w.active ? '' : 'inactive' }, [
        w.errors24h ? badge('critical', '!', atLeast(d.errorsPartial, int.format(w.errors24h))) : null,
        w.active ? badge('good', '●', t('n8n.active')) : badge('neutral', '○', t('n8n.inactive')),
        document.createTextNode(` ${w.name}`),
        el('span', { class: 'muted', text: w.lastRun ? ` · ${dateTime(w.lastRun)} ${w.lastStatus}` : ` · ${t('n8n.never')}` }),
      ]))),
    ]),
    liveCard('apify', live.apify, (d) => {
      const used = money(d.usedUsd, 'USD');
      const nodes = [el('p', { class: 'value', text: d.limitUsd ? t('apify.used', { used, limit: money(d.limitUsd, 'USD') }) : t('apify.usedNoLimit', { used }) })];
      if (d.limitUsd) {
        const share = Math.min(1, d.usedUsd / d.limitUsd);
        const fillBar = el('div', { class: `meter-fill${share >= 0.9 ? ' full' : ''}` });
        fillBar.style.width = `${Math.round(share * 100)}%`;
        nodes.push(el('div', { class: 'meter' }, [fillBar]));
      }
      if (d.cycleEnd) nodes.push(el('p', { class: 'note', text: t('apify.cycle', { date: dateTime(d.cycleEnd) }) }));
      return nodes;
    }),
    liveCard('stripe', live.stripe, (d) => [
      d.testMode ? el('p', {}, [badge('neutral', 'i', t('stripe.testMode'))]) : null,
      el('p', { class: 'note', text: t('stripe.open', { n: int.format(d.open.count), sum: money(d.open.amount, d.currency) }) }),
      el('p', { class: d.overdue.count ? 'note warn' : 'note', text: t('stripe.overdue', { n: int.format(d.overdue.count), sum: money(d.overdue.amount, d.currency) }) }),
      el('p', { class: 'note', text: t('stripe.paid', { n: atLeast(d.paidThisMonth.partial, int.format(d.paidThisMonth.count)), sum: atLeast(d.paidThisMonth.partial, money(d.paidThisMonth.amount, d.currency)) }) }),
    ].filter(Boolean)),
  ]);
}

async function loadLive() {
  try {
    const response = await fetch('/api/live', { redirect: 'manual', cache: 'no-store' });
    state.live = response.ok ? await response.json() : null;
  } catch {
    state.live = null;
  }
  renderLive(state.live);
}

// --- Laden -----------------------------------------------------------------

/**
 * Zeichnet die Übersicht und fängt einen Fehler dabei ab: Er ist kein Netzfehler. Die Übersicht bekommt eine
 * eigene Meldung, der Fehler selbst steht in der Konsole (wie drawPage() in pages.js, #222).
 */
function drawOverview(data) {
  try {
    render(data);
    // Eine Meldung aus einem früheren, gescheiterten Zeichnen gilt nicht mehr; die zu einer Fehlerantwort bleibt.
    if (state.overviewProblem && state.overviewProblem.title === 'page.renderTitle') state.overviewProblem = null;
  } catch (error) {
    console.error('render', error);
    state.overviewProblem = { title: 'page.renderTitle', text: 'page.renderText', params: {} };
  }
}

/** Meldungen der Übersicht: die üblichen, davor die Meldung zu einer Fehlerantwort oder einem Zeichenfehler. */
function overviewBanners(data, fetchErrorKey) {
  renderBanners(data, fetchErrorKey);
  const problem = state.overviewProblem;
  if (problem) $('banners').prepend(banner('critical', t(problem.title), t(problem.text, problem.params)));
}

async function load(direct) {
  // Jeder Abruf läuft über die Warteschlange in pages.js; sie ruft für die Übersicht hierher zurück.
  if (typeof queueLoad === 'function' && direct !== LOAD_NOW) return queueLoad();
  $('content').classList.add('loading');
  state.loadNo = (state.loadNo || 0) + 1; // für watchControl(): welcher Abruf der Übersicht gerade läuft
  const live = loadLive();
  $('refresh').disabled = true;
  state.fetchError = '';
  state.overviewProblem = null;
  let response = null;
  try {
    response = await fetch(`/api/summary?scope=${encodeURIComponent(state.scope)}`, { redirect: 'manual', cache: 'no-store' });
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
    if (data.lines) {
      state.data = data;
      state.dataAt = data.dataAt;
      drawOverview(data);
      watchControl(data);
    } else {
      if (!state.data) $('content').hidden = true;
      // Die Fehlerantworten des Workers zu Airtable tragen source und zeigen ihre Meldung über renderBanners.
      // Jede andere Antwort ohne Daten bekommt eine eigene Meldung mit dem Status, wie auf den Seiten (#222).
      if (!data.source) {
        const code = typeof data.error === 'string' && /^[a-z_]{1,40}$/.test(data.error) ? data.error : '';
        state.overviewProblem = { title: 'page.errorTitle', text: 'page.errorText', params: { detail: code ? `${response.status}, ${code}` : String(response.status) } };
      }
    }
    overviewBanners(data, '');
  }
  if (state.fetchError) overviewBanners(state.data, state.fetchError);
  state.loaded = true;
  renderAge();
  setText('viewer', state.viewer ? t('app.viewer', { email: state.viewer }) : '');
  await live;
  $('content').classList.remove('loading');
  $('refresh').disabled = false;
}

// --- Steuerung (Voice Control, #221) ---------------------------------------

/** Kurzer Code für „Nicht gespeichert (…)“: nur ein Code des Workers aus Kleinbuchstaben, sonst der Status. */
function controlFailCode(response, result) {
  const code = result !== null && typeof result === 'object' ? result.code : undefined;
  if (typeof code === 'string' && /^[a-z0-9_]{1,40}$/.test(code)) return code;
  return response.ok ? 'bad_response' : String(response.status);
}

/** Schickt eine bestätigte Änderung an den Worker und gibt die Meldung dazu zurück: Schlüssel, Platzhalter, Code. */
async function postControl(body) {
  try {
    const response = await fetch('/api/control', {
      method: 'POST', redirect: 'manual', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, confirm: true }),
    });
    const result = await response.json().catch(() => null);
    // Erfolg nur, wenn der Worker ihn als JSON bestätigt (ok: true). Eine Antwort mit Status 200 ohne JSON,
    // zum Beispiel eine Anmeldeseite, galt vorher als „Keine Änderung“ (#221).
    const confirmed = response.ok && result !== null && typeof result === 'object' && result.ok === true;
    // Abgelaufene Access-Sitzung wie in load(): Weiterleitung zur Anmeldung oder 401/403 ohne Code des Workers.
    // Ein 403 des Workers mit eigenem Code (zum Beispiel bad_origin) bleibt eine Fehlermeldung mit Code.
    const hasCode = result !== null && typeof result === 'object' && typeof result.code === 'string';
    const expired = response.type === 'opaqueredirect' || ((response.status === 401 || response.status === 403) && !hasCode);
    if (confirmed) return { key: result.changed ? (result.logged ? 'control.done' : 'control.doneNoLog') : 'control.unchanged' };
    if (expired) return { key: 'banner.session' };
    // Kill-Switch bei doppeltem Schlüssel: ein Teil der Zeilen ist aus, ein Teil nicht (#524).
    if (hasCode && result.code === 'change_partial') return { key: 'control.partial' };
    return { key: 'control.failed', params: { code: controlFailCode(response, result) } };
  } catch {
    return { key: 'control.failed', params: { code: 'network' } };
  }
}

async function sendControl(body, question) {
  if (state.controlBusy || !window.confirm(question)) return;
  state.controlBusy = true;
  $('control').querySelectorAll('button, input').forEach((node) => { node.disabled = true; });
  const message = await postControl(body);
  // Gemerkt wird der Schlüssel, nicht der Text: Nach einem Sprachwechsel steht die Meldung in der neuen Sprache (#221).
  state.controlMessage = message;
  // Jede Meldung hat eine eigene Nummer: Die Uhr einer früheren Meldung räumt eine spätere mit gleichem Text nicht vorzeitig ab.
  const shown = (state.controlMessageNo = (state.controlMessageNo || 0) + 1);
  setTimeout(() => clearControlMessage(shown), 15000);
  // Die Sperre bleibt, bis die Auswahl neu geladen ist: Sonst wären die Knöpfe mit dem alten Stand wieder frei (#221).
  try {
    await loadControl();
  } finally {
    state.controlBusy = false;
    drawControl();
  }
  load();
}

/**
 * Räumt die Meldung mit dieser Nummer ab. Geleert wird nur die Zeile der Meldung: Ein Neuzeichnen der ganzen Karte
 * würde eine gerade getippte Leitungszahl verwerfen.
 */
function clearControlMessage(no) {
  if (state.controlMessageNo !== no) return;
  state.controlMessage = null;
  if (state.controlStatusLine) state.controlStatusLine.textContent = '';
  else drawControl();
}

/** Text der Meldung nach einem Klick in der aktuellen Sprache; ohne Meldung leer. */
function controlMessageText() {
  const m = state.controlMessage;
  return m && typeof m === 'object' && typeof m.key === 'string' ? t(m.key, m.params) : '';
}

function controlRow(labelText, current, buttons) {
  return el('div', { class: 'control-row' }, [el('span', { class: 'control-label', text: labelText }), el('span', { class: 'control-current', text: current }), el('span', { class: 'control-actions' }, buttons)]);
}

function controlButton(text, onClick, disabled = false) {
  const button = el('button', { type: 'button', class: 'button', text });
  if (disabled) button.disabled = true;
  button.addEventListener('click', onClick);
  return button;
}

/** Zeile „Wählbetrieb“. „Ausschalten“ steht immer da (#524, M20): auch wenn der Stand „aus“ oder nicht lesbar ist. */
function dialRow(o) {
  const known = !!(o && o.ok);
  // Ohne Auswahl ist nicht bekannt, ob der Schreib-Token eingerichtet ist: der Knopf bleibt frei, der Worker antwortet.
  const ro = known && !o.writable;
  const off = controlButton(t('control.turnOff'), () => sendControl({ action: 'dial_enabled', value: false }, t('control.confirmDialOff')), ro);
  if (!known) return controlRow(t('control.dial'), t('control.unknown'), [off]);
  if (o.dialEnabled) return controlRow(t('control.dial'), t('control.on'), [off]);
  // #510: Einschalten mit Nachfrage; ein gleichzeitiges Ausschalten gewinnt (Prüfung im Worker).
  return controlRow(t('control.dial'), t('control.off'), [
    controlButton(t('control.turnOn'), () => sendControl({ action: 'dial_enabled', value: true }, t('control.confirmDialOn')), ro),
    off,
  ]);
}

function renderControl(o) {
  const card = $('control-card');
  card.hidden = false;
  state.controlInput = null;
  if (!o || !o.ok) {
    // #524 (M20): Ohne Auswahl (Abruf gescheitert oder noch nicht da) bleibt die Karte mit dem Kill-Switch stehen.
    const statusLine = el('p', { class: 'note', id: 'control-status', 'aria-live': 'polite', text: controlMessageText() });
    fill('control', [dialRow(null), el('p', { class: 'note', text: t('control.unavailable') }), statusLine]);
    state.controlStatusLine = statusLine;
    return;
  }
  const ro = !o.writable;
  const rows = [];
  rows.push(dialRow(o));
  const input = el('input', { type: 'number', min: '0', max: String(o.hardLimit), value: String(o.lines), class: 'control-input', 'aria-label': t('control.lines') });
  if (ro) input.disabled = true;
  state.controlInput = input; // für drawControl(): eine getippte Zahl übersteht das Nachladen im Takt
  rows.push(controlRow(t('control.lines'), t('control.linesOf', { n: o.lines, max: o.hardLimit }), [input,
    controlButton(t('control.set'), () => {
      const raw = input.value.trim();
      const value = Number(raw);
      if (!/^\d+$/.test(raw) || value > o.hardLimit) { $('control-status').textContent = t('control.badLines', { max: o.hardLimit }); input.focus(); return; }
      sendControl({ action: 'max_parallel_calls', value }, t('control.confirmLines', { a: o.lines, b: value }));
    }, ro),
  ]));
  // #360: Hormon-Modul der Agentin, wirkt ab dem nächsten Anruf
  rows.push(controlRow(t('control.hormones'), o.hormonesKnown ? t(o.hormones ? 'control.on' : 'control.off') : '–', [
    o.hormonesKnown
      ? controlButton(t(o.hormones ? 'control.turnOff' : 'control.turnOn'), () => sendControl(
        { action: 'hormones_enabled', value: !o.hormones },
        t(o.hormones ? 'control.confirmHormonesOff' : 'control.confirmHormonesOn'),
      ), ro)
      : el('span', { class: 'note', text: t('control.hormonesMissing') }),
  ]));
  for (const c of o.campaigns) {
    const running = c.status === 'Aktiv';
    rows.push(controlRow(t('control.campaign', { name: c.name }), c.status, [
      controlButton(t(running ? 'control.pause' : 'control.resume'), () => sendControl(
        { action: 'campaign_status', id: c.id, value: running ? 'Pausiert' : 'Aktiv' },
        t(running ? 'control.confirmPause' : 'control.confirmResume', { name: c.name }),
      ), ro),
    ]));
  }
  for (const r of o.rules) {
    rows.push(controlRow(t('control.rule', { name: r.name }), t(r.scraping ? 'control.on' : 'control.off'), [
      controlButton(t(r.scraping ? 'control.turnOff' : 'control.turnOn'), () => sendControl(
        { action: 'scraping', id: r.id, value: !r.scraping },
        t(r.scraping ? 'control.confirmScrapeOff' : 'control.confirmScrapeOn', { name: r.name }),
      ), ro || (!r.scraping && !r.active)),
    ]));
  }
  if (ro) rows.push(el('p', { class: 'note', text: t('control.readOnly') }));
  if (o.truncated) rows.push(el('p', { class: 'note', text: t('control.truncated') }));
  const statusLine = el('p', { class: 'note', id: 'control-status', 'aria-live': 'polite', text: controlMessageText() });
  rows.push(statusLine);
  fill('control', rows);
  state.controlStatusLine = statusLine; // für clearControlMessage(): nur diese Zeile leeren
}

/**
 * Lädt die Auswahl der Karte „Steuerung“. Läuft beim Start, nach jedem Klick, über „Aktualisieren“, wenn der Tab
 * wieder sichtbar wird, und im 60-s-Takt, sobald die Übersicht eine Änderung zeigt (watchControl; #524, M20).
 * Abrufe überholen sich nicht: Es gilt die Antwort des zuletzt gestarteten Abrufs.
 */
async function loadControl() {
  const no = (state.controlLoadNo = (state.controlLoadNo || 0) + 1);
  let next = null;
  try {
    const response = await fetch('/api/control/options', { redirect: 'manual', cache: 'no-store' });
    next = response.ok ? await response.json() : null;
  } catch {
    next = null;
  }
  if (no !== state.controlLoadNo) return;
  state.controlFailedIn = next && next.ok ? undefined : (state.loadNo || 0);
  state.control = next;
  drawControl();
}

/** Nachladen der Karte ohne Klick. Während eines Klicks nicht: sendControl() lädt danach selbst. */
function refreshControl() {
  if (!state.controlBusy) loadControl();
}

/**
 * Takt (#524, M20): Die Übersicht kommt alle 60 Sekunden und nennt Wählbetrieb und Leitungen ohnehin. Ändert sich
 * dort etwas gegenüber dem vorigen Stand, oder fehlt der Karte die Auswahl, lädt die Karte neu. So zeigt sie einen
 * fremden Kill-Switch nach spätestens einem Takt, ohne dass jeder Takt drei weitere Airtable-Anfragen kostet
 * (Kontingent: README, „Airtable-Limit“).
 */
function watchControl(data) {
  const seen = JSON.stringify([data.mode && data.mode.dialEnabled, data.lines.requested, data.lines.hardLimit]);
  const changed = state.controlSeen !== undefined && state.controlSeen !== seen;
  state.controlSeen = seen;
  const shown = state.control && state.control.ok ? state.control.dialEnabled : null;
  const differs = shown !== null && data.mode && typeof data.mode.dialEnabled === 'boolean' && data.mode.dialEnabled !== shown;
  // Ein gescheiterter Abruf wird erst mit dem nächsten Takt wiederholt, nicht mit der Übersicht, die schon unterwegs war.
  const retry = state.controlFailedIn !== undefined && state.controlFailedIn < state.loadNo;
  if (changed || differs || retry) refreshControl();
}

/** Zeichnet die Karte „Steuerung“. Sie ist ein Zusatz: Ein Fehler beim Zeichnen steht in der Konsole und hält weder die Übersicht noch einen Sprachwechsel auf. */
function drawControl() {
  try {
    // Eine getippte, noch nicht gesetzte Leitungszahl bleibt beim Neuzeichnen stehen, samt Fokus.
    const before = state.controlInput;
    const typed = before && state.controlInputBase !== undefined && before.value !== state.controlInputBase ? before.value : null;
    const focused = !!before && document.activeElement === before;
    renderControl(state.control);
    const input = state.controlInput;
    state.controlInputBase = input ? input.value : undefined;
    if (input && typed !== null) input.value = typed;
    if (input && focused && typeof input.focus === 'function') input.focus();
    // Läuft noch eine Änderung, bleiben auch neu gezeichnete Knöpfe und Felder gesperrt; sonst würde ein Klick still verworfen.
    if (state.controlBusy) $('control').querySelectorAll('button, input').forEach((node) => { node.disabled = true; });
  } catch (error) {
    console.error('renderControl', error);
  }
}

// --- Offene Vorschläge zu den Suchbegriffen (#284) -------------------------

/** Der Worker liest die Zahl höchstens alle 3 Stunden; öfter fragt auch die Seite nicht, außer über „Aktualisieren“. */
const PROPOSALS_REFRESH_MS = 3 * 60 * 60_000;

async function loadProposals(force) {
  if (!force && state.proposalsAt && Date.now() - state.proposalsAt < PROPOSALS_REFRESH_MS) return;
  state.proposalsAt = Date.now();
  try {
    const response = await fetch('/api/jobgroups/open', { redirect: 'manual', cache: 'no-store' });
    const body = response.ok ? await response.json() : null;
    // Ohne gültige Antwort bleibt der letzte Stand stehen (mit seiner Zeit); ohne jeden Stand bleibt die Karte aus.
    if (body && body.ok === true && Number.isInteger(body.open) && body.open >= 0) state.proposals = body;
  } catch { /* wie oben: letzter Stand bleibt */ }
  drawProposals();
}

function renderProposals(p) {
  const card = $('proposals-card');
  if (!p) { card.hidden = true; return; }
  const n = `${int.format(p.open)}${p.capped ? '+' : ''}`;
  setText('proposals-count', `(${n})`);
  setText('proposals-text', p.open ? t('proposals.open', { n }) : t('proposals.none'));
  setText('proposals-age', t('proposals.age', { time: dateTime(p.at) }));
  card.hidden = false;
}

/** Die Karte ist ein Zusatz: Ein Fehler beim Zeichnen steht in der Konsole und hält die Übersicht nicht auf. */
function drawProposals() {
  try {
    renderProposals(state.proposals);
  } catch (error) {
    console.error('renderProposals', error);
  }
}

function schedule() {
  clearInterval(state.timer);
  state.timer = setInterval(() => { if (!document.hidden) { load(); loadProposals(false); } }, REFRESH_MS);
}

/** Sprache: eigene Wahl im Browser, sonst die Voreinstellung des Servers für diese Person, sonst Deutsch. */
async function start() {
  const saved = store.get('stepsales.lang');
  let lang = LANGS.includes(saved) ? saved : null;
  if (!lang) {
    try {
      const response = await fetch('/api/me', { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(2500) });
      if (response.ok) {
        const me = await response.json();
        state.viewer = me.email || '';
        lang = me.lang;
      }
    } catch { /* ohne Antwort bleibt es bei Deutsch */ }
  }
  setLang(lang || 'de', false);
  document.documentElement.classList.remove('booting');
  try {
    initPages();
  } catch (error) {
    // Die Seiten-Navigation ist dann ausgefallen (zum Beispiel alte index.html mit neuem pages.js); die Übersicht lädt trotzdem.
    console.error('initPages', error);
    document.querySelector('.pages')?.setAttribute('hidden', ''); // keine Navigation anbieten, die nichts tut
  }
  load();
  loadControl();
  loadProposals(true);
  schedule();
}

document.querySelectorAll('input[name="scope"]').forEach((input) => input.addEventListener('change', () => {
  state.scope = input.value;
  load();
}));
$('refresh').addEventListener('click', () => { load(); loadControl(); loadProposals(true); schedule(); });
$('lang').addEventListener('change', (event) => setLang(event.target.value, true));
$('theme').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  store.set('stepsales.theme', next);
  renderThemeButton();
});
systemDark.addEventListener('change', renderThemeButton);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { load(); refreshControl(); } });
window.addEventListener('scroll', hideTooltip, { passive: true });
setInterval(renderAge, 1000);
start();
