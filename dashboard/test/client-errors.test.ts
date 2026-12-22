// Fehleranzeige der Oberfläche (#222, Folge-PR). app.js und pages.js laufen hier in node:vm mit einem kleinen
// Ersatz für den Browser; die Antworten kommen vom echten Worker (handle) mit dem nachgestellten Airtable.
// Alle Daten sind fiktiv.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, beforeEach, test } from 'node:test';
import vm from 'node:vm';

import { handle, resetStateForTests } from '../src/index.ts';
import { makeEnv, makeKeys, mockAirtable, type Keys } from './helpers.ts';

const START = new Date('2026-12-01T09:00:00.000Z');
const read = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

let keys: Keys;
let token: string;
before(async () => {
  keys = await makeKeys();
  token = await keys.sign();
});
beforeEach(() => resetStateForTests());

/** Ein Element, soweit app.js und pages.js es benutzen. Kinder werden gemerkt, damit ein Test den sichtbaren Text lesen kann. */
function fakeElement(id = ''): any {
  return {
    id, className: '', textContent: '', value: '', hidden: false, disabled: false, children: [] as any[], dataset: {}, style: {}, attributes: {} as Record<string, string>,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(name: string, value: string) { this.attributes[name] = String(value); if (name === 'hidden') this.hidden = true; },
    removeAttribute(name: string) { delete this.attributes[name]; if (name === 'hidden') this.hidden = false; },
    addEventListener() {},
    append(...nodes: any[]) { this.children.push(...nodes); },
    prepend(...nodes: any[]) { this.children.unshift(...nodes); },
    replaceChildren(...nodes: any[]) { this.children = nodes; },
    replaceWith() {},
    // Nur die Auswahl nach Tag-Namen, die app.js benutzt (zum Beispiel 'button, input'), über alle Nachfahren.
    querySelectorAll(selector: string) {
      const tags = String(selector).split(',').map((part) => part.trim().toLowerCase());
      const found: any[] = [];
      const walk = (node: any) => { for (const child of node.children ?? []) { if (tags.includes(child.tagName)) found.push(child); walk(child); } };
      walk(this);
      return found;
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0 }; },
    scrollIntoView() {},
    offsetWidth: 0,
    offsetHeight: 0,
  };
}
const textOf = (node: any): string => `${node.textContent ?? ''}${(node.children ?? []).map(textOf).join(' ')}`;

type Respond = (path: string) => Response | Promise<Response> | undefined;

/** Startet die Oberfläche. `respond` kann einzelne Adressen selbst beantworten; alles andere geht an den Worker. */
function boot(options: { hash?: string; withPages?: boolean; respond?: Respond; env?: Record<string, unknown> } = {}) {
  const airtable = mockAirtable(START);
  const { env } = makeEnv(options.env);
  const deps = { now: () => START, fetchImpl: airtable.fetchImpl, sleep: async () => {}, keyResolver: keys.resolver };
  const elements = new Map<string, any>();
  const byId = (id: string) => {
    if (!elements.has(id)) elements.set(id, fakeElement(id));
    return elements.get(id);
  };
  // Wie in index.html: alle Bereiche sind zu Beginn verborgen.
  for (const id of ['content', 'page-campaigns', 'page-leads', 'page-calls', 'page-scraping', 'page-alerts', 'page-jobgroups', 'lead-detail', 'call-transcript']) byId(id).hidden = true;
  const nav = fakeElement();
  const links = ['overview', 'campaigns', 'leads', 'calls', 'scraping', 'alerts', 'jobgroups'].map((page) => Object.assign(fakeElement(), { dataset: { page } }));
  const errors: unknown[][] = [];
  const fetched: string[] = [];
  const intervals: number[] = [];
  const state = { respond: options.respond };
  const windowListeners: Record<string, () => void> = {};
  const documentListeners: Record<string, () => void> = {};
  const context = vm.createContext({
    console: { log() {}, warn() {}, error: (...args: unknown[]) => { errors.push(args); } },
    location: { hash: options.hash ?? '' },
    localStorage: { getItem: (key: string) => (key === 'stepsales.lang' ? 'de' : null), setItem() {} },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {} }), innerWidth: 1400, confirm: () => true,
      addEventListener: (type: string, listener: () => void) => { windowListeners[type] = listener; },
    },
    document: {
      hidden: false, title: '', activeElement: null,
      documentElement: { dataset: {}, lang: 'de', classList: { add() {}, remove() {} } },
      getElementById: byId,
      createElement: (tag: string) => Object.assign(fakeElement(), { tagName: String(tag).toLowerCase() }),
      createTextNode: (text: string) => ({ textContent: text, children: [] }),
      querySelector: (selector: string) => (selector === '.pages' ? nav : null),
      querySelectorAll: (selector: string) => (selector === '.pages a' ? links : []),
      addEventListener: (type: string, listener: () => void) => { documentListeners[type] = listener; },
    },
    fetch: async (path: string) => {
      fetched.push(path);
      const own = await state.respond?.(path);
      return own ?? handle(new Request(`https://dashboard.example.com${path}`, { headers: { 'Cf-Access-Jwt-Assertion': token } }), env, deps);
    },
    setInterval: (_job: () => void, ms: number) => intervals.push(ms),
    clearInterval() {},
    setTimeout, clearTimeout, URLSearchParams, AbortSignal,
  });
  const run = (code: string) => vm.runInContext(code, context);
  vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
  if (options.withPages !== false) vm.runInContext(read('pages.js'), context, { filename: 'pages.js' });
  vm.runInContext(read('app.js'), context, { filename: 'app.js' });

  /** Wartet, bis kein Abruf mehr läuft (höchstens zwei Sekunden). */
  const settled = async () => {
    for (let i = 0; i < 400; i += 1) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
      if (run('state.loaded') === true && byId('refresh').disabled === false) return;
    }
    assert.fail('die Oberfläche ist nicht fertig geworden');
  };
  return {
    run, settled, byId, nav, errors, fetched, intervals,
    banners: () => textOf(byId('banners')),
    respondWith: (respond: Respond | undefined) => { state.respond = respond; },
    /** Löst ein Ereignis am Dokument aus, zum Beispiel visibilitychange (Tab wieder sichtbar). */
    fire: (type: string) => { documentListeners[type]?.(); },
    goto: (hash: string) => { run(`location.hash = ${JSON.stringify(hash)}`); windowListeners.hashchange?.(); },
  };
}

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const only = (page: string, response: () => Response | Promise<Response>): Respond => (path) => (path.startsWith(`/api/${page}`) ? response() : undefined);

/** Sammelt abgelehnte Zusagen, die niemand fängt: start() darf keine hinterlassen. */
async function withoutUnhandled<T>(job: () => Promise<T>): Promise<T> {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => { seen.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    const result = await job();
    await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    assert.deepEqual(seen.map(String), []);
    return result;
  } finally {
    process.off('unhandledRejection', listener);
  }
}

// ---- Punkt 6: ohne pages.js ----

test('fehlt pages.js ganz, startet die Übersicht trotzdem; die Seiten-Navigation bleibt aus', async () => {
  await withoutUnhandled(async () => {
    const ui = boot({ withPages: false, hash: '#leads' });
    await ui.settled();
    assert.equal(ui.byId('content').hidden, false); // die Übersicht ist gezeichnet
    assert.equal(ui.byId('calls-today').textContent, '2');
    assert.ok(ui.fetched.includes('/api/summary?scope=all'));
    assert.ok(ui.intervals.includes(60_000), 'die Übersicht aktualisiert sich weiter');
    assert.equal(ui.nav.hidden, true); // keine Navigation, die nichts tut
    // Sprache wechseln und neu laden gehen auch ohne pages.js.
    ui.run("setLang('en', false)");
    ui.run('load()');
    await ui.settled();
    assert.equal(ui.fetched.filter((path) => path.startsWith('/api/summary')).length, 2);
  });
});

test('mit pages.js bleibt die Navigation an, und die Adresse wählt die Seite', async () => {
  await withoutUnhandled(async () => {
    const ui = boot({ hash: '#campaigns' });
    await ui.settled();
    assert.equal(ui.nav.hidden, false);
    assert.deepEqual([ui.byId('content').hidden, ui.byId('page-campaigns').hidden], [true, false]);
    assert.equal(ui.banners().includes('Seite'), false);
    assert.deepEqual(ui.errors, []);
  });
});

// ---- Punkt 1: Fehlerantwort ohne `source` ----

test('eine Fehlerantwort ohne source zeigt eine Meldung mit dem Status', async () => {
  const cases: [string, () => Response, string][] = [
    ['400 mit Code', () => jsonResponse(400, { error: 'bad_request' }), '400, bad_request'],
    ['404 mit Code', () => jsonResponse(404, { error: 'not_found' }), '404, not_found'],
    ['500 mit JSON ohne Code', () => jsonResponse(500, { message: 'TEST' }), '500'],
    ['500 als Text', () => new Response('Interner Fehler.', { status: 500, headers: { 'Content-Type': 'text/plain' } }), '500'],
    ['200 mit fremdem Inhalt', () => jsonResponse(200, { page: 'etwas anderes' }), '200'],
  ];
  for (const [name, response, detail] of cases) {
    resetStateForTests();
    const ui = boot({ hash: '#campaigns', respond: only('campaigns', response) });
    await ui.settled();
    const text = ui.banners();
    assert.ok(text.includes('Seite nicht geladen.'), `${name}: ${text}`);
    assert.ok(text.includes(`Der Server antwortet mit einem Fehler (${detail}).`), `${name}: ${text}`);
    assert.ok(!text.includes('Keine Verbindung'), name); // der Server hat geantwortet
    assert.equal(ui.byId('page-campaigns').hidden, true, name); // ohne Daten bleibt der Bereich zu
  }
});

test('nichts aus der Fehlerantwort geht ungeprüft in die Meldung', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const ui = boot({ hash: '#campaigns', respond: only('campaigns', () => jsonResponse(500, { error: hostile, message: hostile })) });
  await ui.settled();
  const text = ui.banners();
  assert.ok(text.includes('Der Server antwortet mit einem Fehler (500).'), text);
  assert.ok(!text.includes('<img') && !text.includes('onerror'), text);
  // pages.js schreibt weiterhin nichts als HTML in die Seite.
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(read('pages.js')));
});

test('eine Fehlerantwort mit source zeigt wie bisher die Airtable-Meldung, nicht zusätzlich die neue', async () => {
  const body = { source: { ok: false, stale: false, code: 'rate_limit', status: 429 }, viewer: 'denis@example.com' };
  const ui = boot({ hash: '#campaigns', respond: only('campaigns', () => jsonResponse(502, body)) });
  await ui.settled();
  const text = ui.banners();
  assert.ok(text.includes('Airtable-Abfrage fehlgeschlagen.') && text.includes('Airtable-Ratenlimit erreicht (429)'), text);
  assert.ok(!text.includes('Seite nicht geladen.'), text);
});

test('die Meldung bleibt beim Sprachwechsel stehen und verschwindet mit dem nächsten gelungenen Abruf', async () => {
  const ui = boot({ hash: '#campaigns', respond: only('campaigns', () => jsonResponse(400, { error: 'bad_request' })) });
  await ui.settled();
  ui.run("setLang('en', false)");
  assert.ok(ui.banners().includes('Page not loaded.') && ui.banners().includes('(400, bad_request)'), ui.banners());
  ui.run("setLang('bs', false)");
  assert.ok(ui.banners().includes('Stranica nije učitana.'), ui.banners());
  ui.run("setLang('de', false)");
  ui.respondWith(undefined);
  ui.run('load()');
  await ui.settled();
  assert.ok(!ui.banners().includes('Seite nicht geladen.'), ui.banners());
  assert.equal(ui.byId('page-campaigns').hidden, false);
});

test('die Meldung einer Seite steht nicht auf einer anderen Seite', async () => {
  const ui = boot({ hash: '#campaigns', respond: only('campaigns', () => jsonResponse(400, { error: 'bad_request' })) });
  await ui.settled();
  assert.ok(ui.banners().includes('Seite nicht geladen.'));
  ui.goto('#scraping');
  await ui.settled();
  assert.ok(!ui.banners().includes('Seite nicht geladen.'), ui.banners());
  assert.equal(ui.byId('page-scraping').hidden, false);
});

// ---- Punkt 2: Fehler beim Zeichnen ist kein Netzfehler ----

test('wirft das Zeichnen einer Seite, steht eine eigene Meldung da und der Fehler in der Konsole', async () => {
  // Vollständig aussehende Antwort, aber ohne die Liste der Kampagnen: renderCampaigns scheitert daran.
  const broken = { page: 'campaigns', scope: 'all', dataAt: START.toISOString(), timezone: 'Europe/Berlin', truncated: [], source: { ok: true, stale: false, code: '', status: 0 } };
  const ui = boot({ hash: '#campaigns', respond: only('campaigns', () => jsonResponse(200, broken)) });
  await ui.settled();
  const text = ui.banners();
  assert.ok(text.includes('Seite nicht vollständig dargestellt.'), text);
  assert.ok(text.includes('Beim Darstellen der Daten ist ein Fehler aufgetreten.'), text);
  assert.ok(!text.includes('Keine Verbindung') && !text.includes('Der Server antwortet nicht'), text);
  assert.ok(!text.includes('Seite nicht geladen.'), text);
  assert.equal(ui.errors.length, 1);
  assert.equal(ui.errors[0][0], 'renderPage');
  assert.equal(ui.errors[0][1], 'campaigns');
  assert.match(String(ui.errors[0][2]), /TypeError/);
});

test('gelingt das Neuzeichnen beim Sprachwechsel, steht die alte Zeichen-Meldung nicht mehr da', async () => {
  const ui = boot({ hash: '#campaigns' });
  await ui.settled();
  // Das Zeichnen scheitert genau einmal; die Daten der Seite bleiben dieselben.
  ui.run('var renderPageReal = renderPage; var renderPageFails = 1; renderPage = function (page, d) { if (renderPageFails-- > 0) throw new TypeError("einmal"); return renderPageReal(page, d); };');
  ui.run("setLang('en', false)");
  assert.ok(ui.banners().includes('Page not shown completely.'), ui.banners());
  ui.run("setLang('de', false)");
  assert.ok(!ui.banners().includes('Seite nicht vollständig dargestellt.'), ui.banners());
  assert.equal(ui.errors.length, 1);
});

test('scheitert das Neuzeichnen weiter, bleibt die Zeichen-Meldung stehen', async () => {
  const ui = boot({ hash: '#campaigns' });
  await ui.settled();
  ui.run('renderPage = function () { throw new TypeError("immer"); };');
  ui.run("setLang('en', false)");
  ui.run("setLang('de', false)");
  assert.ok(ui.banners().includes('Seite nicht vollständig dargestellt.'), ui.banners());
});

test('die Meldung zu einer Fehlerantwort bleibt stehen, auch wenn das Neuzeichnen der alten Daten gelingt', async () => {
  const ui = boot({ hash: '#campaigns' });
  await ui.settled(); // Daten der Seite sind da
  ui.respondWith(only('campaigns', () => jsonResponse(500, { error: 'internal' })));
  ui.run('load()');
  await ui.settled();
  assert.ok(ui.banners().includes('Seite nicht geladen.'), ui.banners());
  ui.run("setLang('en', false)");
  assert.ok(ui.banners().includes('Page not loaded.') && ui.banners().includes('(500, internal)'), ui.banners());
  assert.deepEqual(ui.errors, []);
});

test('ein Netzfehler zeigt wie bisher „Keine Verbindung“ und schreibt nichts in die Konsole', async () => {
  const ui = boot({ hash: '#campaigns', respond: (path) => { if (path.startsWith('/api/campaigns')) throw new TypeError('fetch failed'); return undefined; } });
  await ui.settled();
  const text = ui.banners();
  assert.ok(text.includes('Keine Verbindung zum Dashboard.') && text.includes('Der Server antwortet nicht'), text);
  assert.ok(!text.includes('Seite nicht'), text);
  assert.deepEqual(ui.errors, []);
});

test('eine abgelaufene Anmeldung zeigt wie bisher den Hinweis zur Anmeldung', async () => {
  const ui = boot({ hash: '#campaigns', respond: only('campaigns', () => new Response('Kein Zugriff.', { status: 403 })) });
  await ui.settled();
  assert.ok(ui.banners().includes('Die Anmeldung ist abgelaufen.'), ui.banners());
  assert.ok(!ui.banners().includes('Seite nicht'), ui.banners());
});

// ---- Seite „Gespräche“ (#483): Liste der Anrufe und ein Transkript aus der Ablage ----

const TRANSCRIPT_FILE = JSON.stringify({
  version: 1, call_id: 'call-TESTCALL1-abc1', items: [
    { role: 'agent', text: 'TEST Guten Tag <b>fett</b>', at: '2026-12-01T08:30:02.000Z' }, { role: 'user', text: 'TEST Antwort des Kunden', at: null },
  ],
});
const transcriptStore = { get: async (key: string) => (key === 'transkripte/v1/call-TESTCALL1-abc1.json' ? { size: TRANSCRIPT_FILE.length, text: async () => TRANSCRIPT_FILE } : null) };
/** Antwort des Workers für ein Transkript, wie sie zu einem Anruf mit Call-ID aussieht. */
const transcriptAnswer = (state: string, items: unknown[] = []) => jsonResponse(200, {
  page: 'transcript', scope: 'all', timezone: 'Europe/Berlin', state, items, itemCount: items.length,
  call: { id: 'recTESTCALL000001', start: '2026-12-01T08:30:00.000Z', firma: 'TEST Musterbau GmbH', test: true },
});

test('Gespräche: die Liste steht da; ohne Ablage gibt es keinen Knopf zum Lesen', async () => {
  const ui = boot({ hash: '#calls' });
  await ui.settled();
  assert.deepEqual(ui.errors, []);
  assert.equal(ui.byId('page-calls').hidden, false);
  assert.ok(ui.fetched.some((path) => path.startsWith('/api/calls?scope=')), ui.fetched.join(' '));
  const rows = textOf(ui.byId('calls-rows'));
  assert.ok(rows.includes('TEST Musterbau GmbH') && rows.includes('TEST Kampagne Eins'), rows);
  assert.ok(!rows.includes('Lesen'), rows);
  assert.ok(ui.byId('calls-sub').textContent.includes('Transkript-Ablage ist nicht angeschlossen'));
  assert.equal(ui.byId('call-transcript').hidden, true);
});

test('Gespräche: mit Ablage hat ein Anruf mit Call-ID den Knopf; das Transkript steht als Text da, nie als HTML', async () => {
  const ui = boot({ hash: '#calls', env: { TRANSCRIPTS: transcriptStore }, respond: only('transcript', () => transcriptAnswer('ok', JSON.parse(TRANSCRIPT_FILE).items)) });
  await ui.settled();
  const rows = textOf(ui.byId('calls-rows'));
  assert.equal(rows.split('Lesen').length - 1, 1, rows); // nur der Anruf mit Call-ID
  await ui.run("openTranscript('recTESTCALL000001')");
  assert.deepEqual(ui.errors, []);
  assert.ok(ui.fetched.includes('/api/transcript?id=recTESTCALL000001&scope=all'), ui.fetched.join(' '));
  assert.equal(ui.byId('call-transcript').hidden, false);
  const items = ui.byId('transcript-items').children;
  assert.equal(items.length, 2);
  assert.equal(items[0].className, 'turn turn-agent');
  assert.equal(items[1].className, 'turn turn-user');
  // Der Text bleibt Text: die spitzen Klammern stehen wörtlich in textContent.
  assert.equal(items[0].children[1].textContent, 'TEST Guten Tag <b>fett</b>');
  assert.ok(textOf(items[0]).includes('Agentin') && textOf(items[1]).includes('Gesprächspartner'));
  assert.equal(ui.byId('transcript-sub').textContent, '2 Einträge');
  assert.ok(ui.byId('transcript-name').textContent.includes('TEST Musterbau GmbH'));

  ui.run("setLang('bs', false)");
  ui.run('renderTranscript()');
  assert.ok(textOf(ui.byId('transcript-items')).includes('Agentica'));
  ui.run('closeTranscript()');
  assert.equal(ui.byId('call-transcript').hidden, true);
  assert.deepEqual(ui.errors, []);
});

test('Gespräche: nach einem Filterwechsel lädt ein offenes Transkript mit dem neuen Filter neu', async () => {
  // Graphify, PR #484: Verhalten statt Quelltext prüfen.
  const ui = boot({ hash: '#calls', env: { TRANSCRIPTS: transcriptStore }, respond: only('transcript', () => transcriptAnswer('ok', JSON.parse(TRANSCRIPT_FILE).items)) });
  await ui.settled();
  await ui.run("openTranscript('recTESTCALL000001')");
  const asked = () => ui.fetched.filter((path) => path.startsWith('/api/transcript'));
  assert.deepEqual(asked(), ['/api/transcript?id=recTESTCALL000001&scope=all']);
  // Derselbe Filter noch einmal gezeichnet: kein neuer Abruf.
  ui.run("renderPage('calls', view.data.calls)");
  assert.equal(asked().length, 1);
  ui.run("state.scope = 'test'");
  ui.run("renderPage('calls', view.data.calls)");
  for (let i = 0; i < 100 && asked().length < 2; i += 1) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  assert.deepEqual(asked(), ['/api/transcript?id=recTESTCALL000001&scope=all', '/api/transcript?id=recTESTCALL000001&scope=test']);
  // Ohne offenes Transkript löst ein Filterwechsel keinen Abruf aus.
  ui.run('closeTranscript()');
  ui.run("state.scope = 'real'");
  ui.run("renderPage('calls', view.data.calls)");
  await new Promise<void>((resolve) => { setTimeout(resolve, 30); });
  assert.equal(asked().length, 2);
  assert.deepEqual(ui.errors, []);
});

test('Gespräche: der Strich nennt den wirklichen Grund (keine Ablage oder keine Call-ID)', async () => {
  const titles = (ui: ReturnType<typeof boot>) => ui.byId('calls-rows').children.map((row: any) => row.children[7].children[0]?.attributes?.title ?? '');
  const without = boot({ hash: '#calls' });
  await without.settled();
  // Nachbau: Anruf 2 (zuerst gezeigt) ohne Call-ID, Anruf 1 mit Call-ID, aber keine Ablage angeschlossen.
  assert.deepEqual(titles(without), ['Ohne gültige Call-ID: kein Transkript', 'Transkript-Ablage ist nicht angeschlossen']);
});

test('Gespräche: fehlt das Transkript oder scheitert der Abruf, steht der Grund in Worten da', async () => {
  const ui = boot({ hash: '#calls', env: { TRANSCRIPTS: transcriptStore } });
  await ui.settled();
  for (const [state, part] of [['missing', 'kein Transkript'], ['invalid', 'nicht lesbar'], ['not_configured', 'nicht angeschlossen'], ['no_call_id', 'keine Call-ID'], ['error', 'nicht geantwortet']]) {
    ui.respondWith(only('transcript', () => transcriptAnswer(state)));
    await ui.run("openTranscript('recTESTCALL000001')");
    assert.ok(ui.byId('transcript-sub').textContent.includes(part), `${state}: ${ui.byId('transcript-sub').textContent}`);
    assert.equal(ui.byId('transcript-items').children.length, 0);
  }
  ui.respondWith(only('transcript', () => jsonResponse(404, { error: 'not_found' })));
  await ui.run("openTranscript('recTESTCALL000001')");
  assert.ok(ui.byId('transcript-sub').textContent.includes('nicht im aktuellen Datenstand'));
  ui.respondWith(only('transcript', () => jsonResponse(500, { error: 'x' })));
  await ui.run("openTranscript('recTESTCALL000001')");
  assert.ok(ui.byId('transcript-sub').textContent.includes('konnte nicht geladen werden'));
  assert.deepEqual(ui.errors, []);
});

// ---- Seite „Berufsgruppen“ (#284): zeichnet aus der Antwort des Workers, in allen drei Sprachen ----

test('Berufsgruppen: Bericht, offene Vorschläge, Verlauf und Suchbegriffe stehen auf der Seite, ohne Fehler beim Zeichnen', async () => {
  const ui = boot({ hash: '#jobgroups' });
  await ui.settled();
  assert.deepEqual(ui.errors, []);
  assert.ok(!ui.banners().includes('Seite nicht vollständig dargestellt.'), ui.banners());
  assert.equal(ui.byId('page-jobgroups').hidden, false);
  assert.ok(ui.fetched.some((path) => path.startsWith('/api/jobgroups?scope=')), ui.fetched.join(' '));
  const report = textOf(ui.byId('jobs-report'));
  assert.ok(report.includes('TEST Bericht 2026-12') && report.includes('Daten aktuell'), report);
  assert.equal(ui.byId('jobs-report-text').textContent, 'TEST Kurzfassung\nzweite Zeile');
  const open = textOf(ui.byId('jobs-open'));
  for (const part of ['TEST Vorschlag Dachdecker', 'aufnehmen', 'streichen', 'TEST Regel', 'TEST Kampagne Eins', 'TEST Bau', 'TEST +12 %', 'TEST Begründung', 'abgelaufen']) {
    assert.ok(open.includes(part), `${part}: ${open}`);
  }
  const history = textOf(ui.byId('jobs-history'));
  assert.ok(history.includes('TEST Vorschlag Umgesetzt') && history.includes('umgesetzt') && history.includes('abgelehnt'), history);
  assert.ok(textOf(ui.byId('jobs-terms')).includes('TEST Suchbegriff'));
  assert.equal(ui.byId('jobs-open-count').textContent, '(2)');
  // Der Begriff führt zur Zeile in Airtable; die Seite hat keinen Knopf und schickt nichts ab.
  const link = ui.byId('jobs-open').children[0].children[0].children[0];
  assert.equal(link.attributes.href, 'https://airtable.com/appTESTBASE0000000/tblVCDEMO00000013/recTESTVORSCHL02');
  assert.ok(ui.fetched.every((path) => !path.startsWith('/api/control') || path === '/api/control/options'), ui.fetched.join(' '));

  ui.run("setLang('en', false)");
  assert.ok(textOf(ui.byId('jobs-open')).includes('expired') && textOf(ui.byId('jobs-history')).includes('applied'));
  ui.run("setLang('bs', false)");
  assert.ok(textOf(ui.byId('jobs-history')).includes('provedeno'));
  assert.deepEqual(ui.errors, []);
});

test('Berufsgruppen ohne Bericht und ohne Vorschläge: Leerzustand in Worten', async () => {
  const empty = {
    page: 'jobgroups', scope: 'all', generatedAt: START.toISOString(), dataAt: START.toISOString(), timezone: 'Europe/Berlin', truncated: [], today: '2026-12-01',
    report: null, reportCount: 0, counts: { vorgeschlagen: 0, angenommen: 0, abgelehnt: 0, verfallen: 0, umgesetzt: 0, other: 0 },
    open: [], openCount: 0, history: [], historyCount: 0,
    rules: [{ id: 'recTESTREGEL0001', name: 'TEST Regel', campaignName: '', terms: [], termCount: 0, fromRepo: true }],
    viewer: 'denis@example.com', source: { ok: true, stale: false, code: '', status: 0 },
    airtable: { base: 'https://airtable.com/appTESTBASE0000000', tables: { rules: 'tblVCDEMO00000010', proposals: 'tblVCDEMO00000013', reports: 'tblVCDEMO00000014' } },
  };
  const ui = boot({ hash: '#jobgroups', respond: only('jobgroups', () => jsonResponse(200, empty)) });
  await ui.settled();
  assert.deepEqual(ui.errors, []);
  assert.ok(textOf(ui.byId('jobs-report')).includes('Noch kein Monatsbericht angelegt.'));
  assert.equal(ui.byId('jobs-report-text').textContent, '');
  assert.ok(textOf(ui.byId('jobs-open')).includes('Keine offenen Vorschläge.'));
  assert.ok(textOf(ui.byId('jobs-history')).includes('Noch kein Vorschlag entschieden.'));
  assert.ok(textOf(ui.byId('jobs-terms')).includes('Liste aus dem Quelltext'));
});

// ---- Karte „Steuerung“ (#221): Rückmeldung nach einem Klick ----

const sendDialOff = (ui: ReturnType<typeof boot>) => ui.run("sendControl({ action: 'dial_enabled', value: false }, 'Frage')") as Promise<void>;
const controlMessage = (ui: ReturnType<typeof boot>) => String(ui.run('controlMessageText()'));

test('Steuerung: eine Antwort mit Status 200 ohne JSON gilt nicht als Erfolg', async () => {
  const ui = boot();
  await ui.settled();
  // Zum Beispiel eine Anmeldeseite: Status 200, aber kein JSON des Workers.
  ui.respondWith((path) => (path === '/api/control' ? new Response('<html>Anmelden</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) : undefined));
  await sendDialOff(ui);
  assert.equal(controlMessage(ui), 'Nicht gespeichert (bad_response).');
});

test('Steuerung: JSON ohne ok: true gilt nicht als Erfolg, auch nicht als „Keine Änderung“', async () => {
  const ui = boot();
  await ui.settled();
  for (const body of [{}, { changed: true, logged: true }, [], null, 'ok']) {
    ui.respondWith((path) => (path === '/api/control' ? jsonResponse(200, body) : undefined));
    await sendDialOff(ui);
    assert.equal(controlMessage(ui), 'Nicht gespeichert (bad_response).', JSON.stringify(body));
  }
});

test('Steuerung: die bestätigten Antworten des Workers zeigen wie bisher ihre Meldung', async () => {
  const ui = boot();
  await ui.settled();
  const cases: [number, unknown, string][] = [
    [200, { ok: true, changed: true, logged: true }, 'Gespeichert und protokolliert.'],
    [200, { ok: true, changed: true, logged: false }, 'Gespeichert, aber der Eintrag im Fehler-Log fehlt.'],
    [200, { ok: true, changed: false }, 'Keine Änderung, der Wert war schon so.'],
    [409, { ok: false, code: 'not_unique' }, 'Nicht gespeichert (not_unique).'],
    [503, { ok: false, code: 'not_configured' }, 'Nicht gespeichert (not_configured).'],
    // #524: Kill-Switch bei doppeltem Schlüssel nur zum Teil ausgeführt: eigener Text statt „Nicht gespeichert“.
    [502, { ok: false, code: 'change_partial' }, 'Nur zum Teil ausgeschaltet: Der Schlüssel steht mehrfach in Config und nicht jede Zeile ist aus. Bitte „Ausschalten“ noch einmal drücken und Config prüfen.'],
  ];
  for (const [status, body, expected] of cases) {
    ui.respondWith((path) => (path === '/api/control' ? jsonResponse(status, body) : undefined));
    await sendDialOff(ui);
    assert.equal(controlMessage(ui), expected);
  }
});

test('Steuerung: aus einer Fehlerantwort geht nur ein kurzer Code in die Meldung, sonst der Status', async () => {
  const ui = boot();
  await ui.settled();
  for (const code of ['<img src=x onerror=alert(1)>', 'Mit Leerzeichen', 42, 'x'.repeat(41)]) {
    ui.respondWith((path) => (path === '/api/control' ? jsonResponse(502, { ok: false, code }) : undefined));
    await sendDialOff(ui);
    assert.equal(controlMessage(ui), 'Nicht gespeichert (502).', String(code));
  }
  ui.respondWith((path) => (path === '/api/control' ? new Response('Fehler.', { status: 500 }) : undefined));
  await sendDialOff(ui);
  assert.equal(controlMessage(ui), 'Nicht gespeichert (500).');
});

test('Steuerung: eine abgelaufene Anmeldung zeigt den Hinweis zur Anmeldung, nicht den rohen Status', async () => {
  const ui = boot();
  await ui.settled();
  const session = 'Die Anmeldung ist abgelaufen. Bitte die Seite neu laden und erneut anmelden.';
  // Cloudflare Access: Weiterleitung zur Anmeldung (mit redirect: 'manual' Typ opaqueredirect, Status 0) oder 401/403 ohne JSON.
  const redirect = { type: 'opaqueredirect', status: 0, ok: false, json: () => Promise.reject(new Error('kein JSON')) };
  ui.respondWith((path) => (path === '/api/control' ? (redirect as unknown as Response) : undefined));
  await sendDialOff(ui);
  assert.equal(controlMessage(ui), session);
  for (const status of [401, 403]) {
    ui.respondWith((path) => (path === '/api/control' ? new Response('Kein Zugriff.', { status }) : undefined));
    await sendDialOff(ui);
    assert.equal(controlMessage(ui), session, String(status));
  }
  // Ein 403 des Workers mit eigenem Code bleibt eine Fehlermeldung mit Code.
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(403, { ok: false, code: 'bad_origin' }) : undefined));
  await sendDialOff(ui);
  assert.equal(controlMessage(ui), 'Nicht gespeichert (bad_origin).');
});

test('Steuerung: wirft das Zeichnen der Karte, lädt die Übersicht trotzdem und der Sprachwechsel läuft durch', async () => {
  await withoutUnhandled(async () => {
    const ui = boot();
    await ui.settled();
    // Eine Auswahl, mit der renderControl() wirft (campaigns ist keine Liste).
    ui.respondWith((path) => (path === '/api/control/options' ? jsonResponse(200, { ok: true, writable: false, lines: 1, hardLimit: 3, campaigns: null, rules: [] }) : undefined));
    await ui.run('loadControl()');
    assert.ok(ui.errors.some((args) => args[0] === 'renderControl'), JSON.stringify(ui.errors));
    ui.errors.length = 0;
    ui.run("setLang('en', false)");
    assert.equal(ui.run('document.documentElement.lang'), 'en');
    assert.ok(ui.errors.some((args) => args[0] === 'renderControl'));
    assert.equal(ui.byId('calls-today').textContent, '2'); // die Übersicht steht weiter da
  });
});

test('Auswahl der Steuerung: lehnt Airtable den Lese-Token ab, heißt der Code auth; sonst airtable_error', async () => {
  for (const [status, code] of [[401, 'auth'], [403, 'auth'], [500, 'airtable_error'], [422, 'airtable_error']] as const) {
    resetStateForTests();
    const fetchImpl = (async () => new Response('{}', { status })) as typeof fetch;
    const response = await handle(
      new Request('https://dashboard.example.com/api/control/options', { headers: { 'Cf-Access-Jwt-Assertion': token } }),
      makeEnv().env,
      { now: () => START, fetchImpl, keyResolver: keys.resolver, sleep: async () => {} },
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, code });
    // Während der Sperre danach bleibt ein abgelehnter Token als `auth` sichtbar; sonst heißt es `backoff`.
    const again = await handle(
      new Request('https://dashboard.example.com/api/control/options', { headers: { 'Cf-Access-Jwt-Assertion': token } }),
      makeEnv().env,
      { now: () => START, fetchImpl, keyResolver: keys.resolver, sleep: async () => {} },
    );
    assert.equal(again.status, 503);
    assert.deepEqual(await again.json(), { ok: false, code: code === 'auth' ? 'auth' : 'backoff' });
  }
  resetStateForTests();
});

test('Steuerung: die Meldung zu einem Klick bleibt sichtbar, auch wenn das Nachladen der Auswahl scheitert', async () => {
  const ui = boot();
  await ui.settled();
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(200, { ok: true, changed: true, logged: true })
    : path === '/api/control/options' ? jsonResponse(502, { ok: false, code: 'airtable_error' }) : undefined));
  await sendDialOff(ui);
  assert.equal(ui.byId('control-card').hidden, false);
  assert.ok(textOf(ui.byId('control')).includes('Gespeichert und protokolliert.'));
});

test('Steuerung: läuft eine Änderung, bleiben neu gezeichnete Knöpfe gesperrt; jede Meldung bekommt eine eigene Nummer', async () => {
  const ui = boot();
  await ui.settled();
  ui.respondWith((path) => (path === '/api/control/options' ? jsonResponse(200, { ok: true, writable: true, dialEnabled: true, lines: 1, hardLimit: 3, campaigns: [], rules: [] }) : undefined));
  await ui.run('loadControl()');
  assert.equal(ui.run("Array.from($('control').querySelectorAll('button, input')).some((node) => node.disabled)"), false);
  ui.run('state.controlBusy = true; drawControl();');
  assert.ok(Number(ui.run("$('control').querySelectorAll('button, input').length")) > 0);
  assert.equal(ui.run("Array.from($('control').querySelectorAll('button, input')).every((node) => node.disabled)"), true);
  ui.run('state.controlBusy = false; drawControl();');
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(200, { ok: true, changed: false }) : undefined));
  await sendDialOff(ui);
  const first = Number(ui.run('state.controlMessageNo'));
  await sendDialOff(ui);
  assert.equal(Number(ui.run('state.controlMessageNo')), first + 1);
  assert.equal(controlMessage(ui), 'Keine Änderung, der Wert war schon so.');
});

// ---- Karte „Leads in Prüfung“ (#288): Link zur Seite im Airtable-Interface ----

test('Leads in Prüfung: die Karte verlinkt auf die Seite im Airtable-Interface, in neuem Fenster', async () => {
  const html = read('index.html');
  assert.ok(html.includes('<a id="inreview-link" target="_blank" rel="noopener noreferrer" data-i18n="inreview.link" hidden>'));
  const ui = boot();
  await ui.settled();
  const link = ui.byId('inreview-link');
  assert.equal(link.attributes.href, 'https://airtable.com/appTESTBASE0000000/pagVCDEMO00000015');
  assert.equal(link.hidden, false);
});

const REVIEW_ITEM = { id: 'recTESTLEAD000009', firma: 'TEST Prüfling AG', reasons: ['ad_age_unknown'], checkedAt: '2026-12-01T08:00:00.000Z', test: true };
const reviewButtons = (ui: ReturnType<typeof boot>) => ui.byId('inreview').querySelectorAll('button') as any[];
const drawReview = (ui: ReturnType<typeof boot>, canReview: boolean) =>
  ui.run(`renderInReview({ airtable: { base: 'https://airtable.com/appTESTBASE0000000', tables: { leads: 'tblVCDEMO00000003' }, canReview: ${canReview} }, inReview: { count: 1, items: [${JSON.stringify(REVIEW_ITEM)}] } })`);
const sendReview = (ui: ReturnType<typeof boot>, value: string) => ui.run(`sendReview(${JSON.stringify(REVIEW_ITEM)}, '${value}', 'Frage')`) as Promise<void>;

test('Leads in Prüfung: zwei Knöpfe je Lead; ohne Schreib-Token gesperrt mit Hinweis (#288)', async () => {
  const ui = boot();
  await ui.settled();
  drawReview(ui, true);
  assert.deepEqual(reviewButtons(ui).map((b) => [b.textContent, b.attributes['aria-label'], b.disabled]), [
    ['Freigeben', 'Freigeben: TEST Prüfling AG', false], ['Ablehnen', 'Ablehnen: TEST Prüfling AG', false],
  ]);
  assert.equal(ui.byId('inreview-status').textContent, '');
  drawReview(ui, false);
  assert.ok(reviewButtons(ui).every((b) => b.disabled));
  assert.equal(ui.byId('inreview-status').textContent, 'Nur Anzeige: Schreib-Token ist nicht eingerichtet.');
  // Läuft die Meldung zu einem Klick ab, kommt der Hinweis zurück (die Übersicht hier hat keinen Schreib-Token).
  ui.run('globalThis.timers = []; setTimeout = (job, ms) => { timers.push([job, ms]); }');
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(503, { ok: false, code: 'not_configured' }) : undefined));
  await sendReview(ui, 'freigegeben');
  assert.match(ui.byId('inreview-status').textContent, /not_configured/);
  ui.run('timers.find(([, ms]) => ms === REVIEW_MESSAGE_MS)[0]()');
  assert.equal(ui.byId('inreview-status').textContent, 'Nur Anzeige: Schreib-Token ist nicht eingerichtet.');
});

test('Leads in Prüfung: die Nachfrage nennt den echten Anruf; ohne Bestätigung geht nichts an den Worker', async () => {
  const ui = boot();
  await ui.settled();
  for (const lang of ['de', 'en', 'bs']) assert.match(String(ui.run(`I18N.${lang}['inreview.confirmApprove']`)), /echten Anruf|real call|stvarni poziv/);
  ui.run('window.confirm = () => false');
  await sendReview(ui, 'freigegeben');
  assert.ok(!ui.fetched.includes('/api/control'));
});

test('Leads in Prüfung: der Klick schickt den gesehenen Stand, sperrt bis zum Neuladen und lässt „Steuerung“ frei', async () => {
  const ui = boot();
  await ui.settled();
  ui.run('globalThis.sent = []; const f0 = fetch; fetch = (path, init) => { if (init && init.body) sent.push(init.body); return f0(path, init); }');
  let busy: unknown[] = [];
  ui.respondWith((path) => {
    if (path !== '/api/control') return undefined;
    busy = [ui.run('state.reviewBusy'), ui.run('!!state.controlBusy')];
    return jsonResponse(200, { ok: true, changed: true, logged: true });
  });
  const summaries = ui.fetched.filter((p) => p.startsWith('/api/summary')).length;
  const first = sendReview(ui, 'freigegeben');
  await sendReview(ui, 'abgelehnt'); // zweiter Klick während des ersten
  await first;
  assert.deepEqual(busy, [true, false]);
  assert.deepEqual(JSON.parse(String(ui.run('JSON.stringify(sent.map((s) => JSON.parse(s)))'))), [
    { action: 'review', id: REVIEW_ITEM.id, value: 'freigegeben', seen: { reasons: REVIEW_ITEM.reasons, checkedAt: REVIEW_ITEM.checkedAt }, confirm: true },
  ]);
  assert.equal(ui.fetched.filter((p) => p.startsWith('/api/summary')).length, summaries + 1);
  assert.equal(ui.run('state.reviewBusy'), false);
  assert.equal(ui.run('reviewMessageText()'), 'TEST Prüfling AG: Gespeichert und protokolliert.');
});

test('Leads in Prüfung: Codes des Workers erscheinen als Satz in der gewählten Sprache, unbekannte als Code', async () => {
  const ui = boot();
  await ui.settled();
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(409, { ok: false, code: 'review_dnc' }) : undefined));
  await sendReview(ui, 'freigegeben');
  assert.match(String(ui.run('reviewMessageText()')), /^TEST Prüfling AG: Nicht freigegeben: .*DNC/);
  ui.run("setLang('en', false)");
  assert.match(String(ui.run('reviewMessageText()')), /Not approved/);
  ui.run("setLang('de', false)");
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(502, { ok: false, code: 'rate_limit' }) : undefined));
  await sendReview(ui, 'freigegeben');
  assert.equal(ui.run('reviewMessageText()'), 'TEST Prüfling AG: Nicht gespeichert (rate_limit).');
});

test('Leads in Prüfung: ohne gültige Seiten-ID vom Worker bleibt der Link aus', async () => {
  const ui = boot();
  await ui.settled();
  const summary = ui.run('JSON.stringify(state.data)') as string;
  for (const pages of [undefined, {}, { review: '' }, { review: 'javascript:alert(1)' }, { review: 'pagVCDEMO00000015/../x' }, { review: 42 }]) {
    const data = JSON.parse(summary);
    data.airtable.pages = pages;
    ui.run(`renderInReview(${JSON.stringify(data)})`);
    assert.deepEqual([ui.byId('inreview-link').hidden, ui.byId('inreview-link').attributes.href], [true, undefined], JSON.stringify(pages));
  }
});

// ---- Übersicht: Zahl der offenen Vorschläge zu den Suchbegriffen (#284) ----

const OPEN = '/api/jobgroups/open';
const openAnswer = (body: unknown, status = 200): Respond => (path) => (path === OPEN ? jsonResponse(status, body) : undefined);
const proposalsCard = (ui: ReturnType<typeof boot>) => ({
  hidden: ui.byId('proposals-card').hidden, count: ui.byId('proposals-count').textContent, text: ui.byId('proposals-text').textContent, age: ui.byId('proposals-age').textContent,
});

test('Übersicht: die Karte ist in index.html zunächst verborgen und verlinkt auf die Seite „Berufsgruppen“', () => {
  const html = read('index.html');
  const card = /<section class="card" id="proposals-card" hidden>([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  assert.ok(card.includes('<a href="#jobgroups" data-i18n="proposals.link">'), card);
  for (const id of ['proposals-count', 'proposals-text', 'proposals-age']) assert.ok(card.includes(`id="${id}"`), id);
  assert.ok(!/<button|<input|<form/.test(card), 'die Karte hat keinen Knopf: angenommen und abgelehnt wird in Airtable');
  // Die Karte steht in der Übersicht (#content), nicht auf einer der Seiten.
  assert.ok(html.indexOf('id="proposals-card"') < html.indexOf('<main id="page-campaigns"'));
});

test('Übersicht: Zahl der offenen Vorschläge aus dem Worker, in drei Sprachen, mit dem Stand', async () => {
  await withoutUnhandled(async () => {
    const ui = boot();
    await ui.settled();
    await ui.run('loadProposals(true)');
    const card = proposalsCard(ui);
    assert.deepEqual([card.hidden, card.count], [false, '(2)']);
    assert.equal(card.text, 'Offene Vorschläge: 2. Angenommen und abgelehnt wird in Airtable.');
    assert.match(card.age, /^Stand 01\.12\., 10:00\. Die Zahl wird höchstens alle 3 Stunden neu gelesen\.$/);
    ui.run("setLang('en', false)");
    assert.equal(proposalsCard(ui).text, 'Open proposals: 2. Accepting and rejecting happens in Airtable.');
    ui.run("setLang('bs', false)");
    assert.equal(proposalsCard(ui).text, 'Otvoreni prijedlozi: 2. Prihvata se i odbija u Airtableu.');
    assert.deepEqual(ui.errors, []);
  });
});

test('Übersicht: ohne offene Vorschläge steht das in Worten da; über 100 mit Pluszeichen', async () => {
  const ui = boot({ respond: openAnswer({ ok: true, open: 0, capped: false, at: START.toISOString(), stale: false }) });
  await ui.settled();
  await ui.run('loadProposals(true)');
  assert.deepEqual([proposalsCard(ui).hidden, proposalsCard(ui).count, proposalsCard(ui).text], [false, '(0)', 'Kein Vorschlag wartet auf eine Entscheidung.']);
  ui.respondWith(openAnswer({ ok: true, open: 100, capped: true, at: START.toISOString(), stale: false }));
  await ui.run('loadProposals(true)');
  assert.deepEqual([proposalsCard(ui).count, proposalsCard(ui).text], ['(100+)', 'Offene Vorschläge: 100+. Angenommen und abgelehnt wird in Airtable.']);
});

test('Übersicht: ohne Antwort bleibt die Karte aus und die Übersicht steht; ein früherer Stand bleibt stehen', async () => {
  await withoutUnhandled(async () => {
    const ui = boot({ respond: openAnswer({ ok: false, code: 'error' }, 502) });
    await ui.settled();
    await ui.run('loadProposals(true)');
    assert.equal(proposalsCard(ui).hidden, true);
    assert.equal(ui.byId('calls-today').textContent, '2');
    assert.equal(ui.banners().includes('Seite'), false);
    // Ungültige Antworten zählen nicht als Zahl.
    for (const body of [{ ok: true }, { ok: true, open: '3' }, { ok: true, open: -1 }, { ok: true, open: 1.5 }, { open: 3 }, null]) {
      ui.respondWith(openAnswer(body));
      await ui.run('loadProposals(true)');
      assert.equal(proposalsCard(ui).hidden, true, JSON.stringify(body));
    }
    ui.respondWith(undefined);
    await ui.run('loadProposals(true)');
    assert.deepEqual([proposalsCard(ui).hidden, proposalsCard(ui).count], [false, '(2)']);
    ui.respondWith((path) => { if (path === OPEN) throw new Error('TEST Netz'); return undefined; });
    await ui.run('loadProposals(true)');
    assert.deepEqual([proposalsCard(ui).hidden, proposalsCard(ui).count], [false, '(2)']);
    assert.deepEqual(ui.errors, []);
  });
});

test('Übersicht: die Seite fragt die Zahl höchstens alle 3 Stunden, außer über „Aktualisieren“', async () => {
  const ui = boot();
  await ui.settled();
  const asked = () => ui.fetched.filter((path) => path === OPEN).length;
  assert.equal(asked(), 1); // beim Start
  for (let i = 0; i < 5; i += 1) await ui.run('loadProposals(false)');
  assert.equal(asked(), 1);
  ui.run('state.proposalsAt = Date.now() - (3 * 60 * 60_000 - 60_000)');
  await ui.run('loadProposals(false)');
  assert.equal(asked(), 1); // eine Minute vor Ablauf der 3 Stunden noch nicht
  ui.run('state.proposalsAt = Date.now() - 3 * 60 * 60_000');
  await ui.run('loadProposals(false)');
  assert.equal(asked(), 2);
  await ui.run('loadProposals(true)');
  assert.equal(asked(), 3);
});

// ---- Steuerung: Randfälle aus der Graphify-Prüfung zu PR #401 (#221) ----

const authed = (path: string) => new Request(`https://dashboard.example.com${path}`, { headers: { 'Cf-Access-Jwt-Assertion': token } });

test('Steuerung: die Meldung nach einem Klick wechselt mit der Sprache', async () => {
  const ui = boot();
  await ui.settled();
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(200, { ok: true, changed: false })
    : path === '/api/control/options' ? jsonResponse(200, { ok: true, writable: true, dialEnabled: true, lines: 1, hardLimit: 3, campaigns: [], rules: [] }) : undefined));
  await sendDialOff(ui);
  const german = controlMessage(ui);
  assert.equal(german, 'Keine Änderung, der Wert war schon so.');
  assert.ok(textOf(ui.byId('control')).includes(german));
  ui.run("setLang('en', false)");
  const english = controlMessage(ui);
  assert.notEqual(english, german);
  assert.ok(english.length > 0);
  assert.ok(textOf(ui.byId('control')).includes(english));
  assert.ok(!textOf(ui.byId('control')).includes(german));
  await ui.settled();
});

test('Steuerung: während die Auswahl nach einer Änderung nachlädt, bleiben die Knöpfe gesperrt', async () => {
  const ui = boot();
  await ui.settled();
  const options = { ok: true, writable: true, dialEnabled: true, lines: 1, hardLimit: 3, campaigns: [], rules: [] };
  ui.respondWith((path) => (path === '/api/control/options' ? jsonResponse(200, options) : undefined));
  await ui.run('loadControl()');
  let release: (response: Response) => void = () => {};
  let reloading = false;
  ui.respondWith((path) => {
    if (path === '/api/control') return jsonResponse(200, { ok: true, changed: true, logged: true });
    if (path === '/api/control/options') {
      reloading = true;
      return new Promise<Response>((resolve) => { release = resolve; }) as unknown as Response;
    }
    return undefined;
  });
  const sent = sendDialOff(ui);
  for (let i = 0; i < 50 && !reloading; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloading, true);
  // Die Änderung ist gespeichert, die Auswahl lädt noch: Die Knöpfe zeigen den alten Stand und bleiben gesperrt.
  assert.equal(ui.run('state.controlBusy'), true);
  assert.ok(Number(ui.run("$('control').querySelectorAll('button, input').length")) > 0);
  assert.equal(ui.run("Array.from($('control').querySelectorAll('button, input')).every((node) => node.disabled)"), true);
  release(jsonResponse(200, { ...options, dialEnabled: false }));
  await sent;
  assert.equal(ui.run('state.controlBusy'), false);
  assert.equal(ui.run("Array.from($('control').querySelectorAll('button')).some((node) => !node.disabled)"), true);
  await ui.settled(); // sendControl() stößt am Ende load() an; der Abruf soll nicht in den nächsten Test laufen
});

test('Auswahl der Steuerung: lehnt Airtable den Lese-Token in der Übersicht ab, heißt die Sperre auch hier auth', async () => {
  resetStateForTests();
  const deps = { now: () => START, fetchImpl: (async () => new Response('{}', { status: 401 })) as typeof fetch, keyResolver: keys.resolver, sleep: async () => {} };
  const get = (path: string) => handle(authed(path), makeEnv().env, deps);
  await get('/api/summary');
  const options = await get('/api/control/options');
  assert.equal(options.status, 503);
  assert.deepEqual(await options.json(), { ok: false, code: 'auth' });
  resetStateForTests();
});

test('Auswahl der Steuerung: auth bleibt sichtbar, auch wenn ein 429 länger sperrt', async () => {
  resetStateForTests();
  let status = 401;
  const deps = { now: () => START, fetchImpl: (async () => new Response('{}', { status })) as typeof fetch, keyResolver: keys.resolver, sleep: async () => {} };
  const get = (path: string) => handle(authed(path), makeEnv().env, deps);
  assert.deepEqual(await (await get('/api/control/options')).json(), { ok: false, code: 'auth' });
  // Eine Seite der Übersicht scheitert danach mit 429 und sperrt die Base länger.
  status = 429;
  await get('/api/summary');
  assert.deepEqual(await (await get('/api/control/options')).json(), { ok: false, code: 'auth' });
  resetStateForTests();
});

test('Auswahl der Steuerung: die Sperre nach einem 429 zählt ab der Antwort, nicht ab dem Beginn der Anfrage', async () => {
  resetStateForTests();
  let nowMs = START.getTime();
  let status = 429;
  let calls = 0;
  // Die Anfrage an Airtable dauert 20 Sekunden; erst dann kommt das 429.
  const fetchImpl = (async () => { calls += 1; if (status === 429) nowMs += 20_000; return new Response('{"records":[]}', { status }); }) as typeof fetch;
  const deps = { now: () => new Date(nowMs), fetchImpl, keyResolver: keys.resolver, sleep: async () => {} };
  const get = () => handle(authed('/api/control/options'), makeEnv().env, deps);
  assert.equal((await get()).status, 502);
  status = 200;
  // 30 Sekunden nach der Antwort (50 nach dem Beginn) sperrt Airtable noch: keine neue Anfrage.
  nowMs = START.getTime() + 20_000 + 30_000;
  const before = calls;
  assert.equal((await get()).status, 503);
  assert.equal(calls, before);
  // 36 Sekunden nach der Antwort ist die Sperre vorbei.
  nowMs = START.getTime() + 20_000 + 36_000;
  assert.equal((await get()).status, 200);
  resetStateForTests();
});

test('Steuerung: läuft die Meldung ab, bleibt eine gerade getippte Leitungszahl stehen', async () => {
  const ui = boot();
  await ui.settled();
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(200, { ok: true, changed: false })
    : path === '/api/control/options' ? jsonResponse(200, { ok: true, writable: true, dialEnabled: true, lines: 1, hardLimit: 3, campaigns: [], rules: [] }) : undefined));
  await sendDialOff(ui);
  await ui.settled();
  assert.ok(textOf(ui.byId('control')).includes('Keine Änderung, der Wert war schon so.'));
  ui.run("$('control').querySelectorAll('input')[0].value = '2'");
  // Eine ältere Nummer räumt nichts ab.
  ui.run('clearControlMessage(state.controlMessageNo - 1)');
  assert.equal(controlMessage(ui), 'Keine Änderung, der Wert war schon so.');
  ui.run('clearControlMessage(state.controlMessageNo)');
  assert.equal(controlMessage(ui), '');
  assert.ok(!textOf(ui.byId('control')).includes('Keine Änderung'));
  assert.equal(ui.run("$('control').querySelectorAll('input')[0].value"), '2');
});

// ---- #524 (M20): Kill-Switch immer sichtbar, Karte lädt nach ----

const buttons = (ui: ReturnType<typeof boot>): string[] => JSON.parse(String(ui.run("JSON.stringify(Array.from($('control').querySelectorAll('button')).map((b) => b.textContent))")));
const optionFetches = (ui: ReturnType<typeof boot>) => ui.fetched.filter((path) => path === '/api/control/options').length;
const options = (over: Record<string, unknown> = {}) => jsonResponse(200, { ok: true, writable: true, dialEnabled: true, lines: 1, hardLimit: 3, hormonesKnown: false, campaigns: [], rules: [], ...over });
/** Wartet, bis die Karte „Steuerung“ so oft geladen wurde (höchstens zwei Sekunden) und der Abruf verarbeitet ist. */
async function controlLoads(ui: ReturnType<typeof boot>, count: number): Promise<void> {
  for (let i = 0; i < 400 && optionFetches(ui) < count; i += 1) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  assert.equal(optionFetches(ui), count);
}

test('Steuerung: läuft die Meldung ohne Auswahl ab, bleibt die Karte mit dem Kill-Switch stehen', async () => {
  const ui = boot();
  await ui.settled();
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(200, { ok: true, changed: true, logged: true })
    : path === '/api/control/options' ? jsonResponse(502, { ok: false, code: 'airtable_error' }) : undefined));
  await sendDialOff(ui);
  await ui.settled();
  assert.equal(ui.byId('control-card').hidden, false);
  ui.run('clearControlMessage(state.controlMessageNo)');
  assert.equal(ui.byId('control-card').hidden, false);
  assert.ok(!textOf(ui.byId('control')).includes('Gespeichert'));
  assert.deepEqual(buttons(ui), ['Ausschalten']);
});

test('#524 (M20): scheitert die Auswahl von Anfang an, steht „Ausschalten“ trotzdem da und ist frei', async () => {
  const ui = boot({ respond: (path) => (path === '/api/control/options' ? jsonResponse(502, { ok: false, code: 'airtable_error' }) : undefined) });
  await ui.settled();
  await controlLoads(ui, 1);
  assert.equal(ui.byId('control-card').hidden, false);
  assert.deepEqual(buttons(ui), ['Ausschalten']);
  assert.equal(ui.run("$('control').querySelectorAll('button')[0].disabled"), false);
  const text = textOf(ui.byId('control'));
  assert.ok(text.includes('unbekannt') && text.includes('Ausschalten geht trotzdem'), text);
  // Der Knopf schickt das Ausschalten wirklich los.
  let posted = 0;
  ui.respondWith((path) => {
    if (path === '/api/control') { posted += 1; return jsonResponse(200, { ok: true, changed: true, logged: true }); }
    return path === '/api/control/options' ? jsonResponse(502, { ok: false, code: 'airtable_error' }) : undefined;
  });
  await sendDialOff(ui);
  assert.equal(posted, 1);
  assert.equal(controlMessage(ui), 'Gespeichert und protokolliert.');
});

test('#524 (M20): „Ausschalten“ steht bei „an“ und bei „aus“ da; „Einschalten“ nur bei „aus“', async () => {
  const ui = boot({ respond: (path) => (path === '/api/control/options' ? options({ dialEnabled: false }) : undefined) });
  await ui.settled();
  await controlLoads(ui, 1);
  assert.deepEqual(buttons(ui).slice(0, 2), ['Einschalten', 'Ausschalten']);
  ui.respondWith((path) => (path === '/api/control/options' ? options({ dialEnabled: true }) : undefined));
  await ui.run('loadControl()');
  assert.deepEqual(buttons(ui).slice(0, 1), ['Ausschalten']);
  assert.ok(!buttons(ui).includes('Einschalten'));
  // Ohne Schreib-Token bleiben beide gesperrt (nur Anzeige).
  ui.respondWith((path) => (path === '/api/control/options' ? options({ dialEnabled: false, writable: false }) : undefined));
  await ui.run('loadControl()');
  assert.deepEqual(buttons(ui), ['Einschalten', 'Ausschalten', 'Setzen']);
  assert.deepEqual(JSON.parse(String(ui.run("JSON.stringify(Array.from($('control').querySelectorAll('button')).map((b) => b.disabled))"))), [true, true, true]);
});

test('#524 (M20) Zustandswechsel: schaltet jemand anders um, lädt die Karte mit dem nächsten Takt nach', async () => {
  // Die Übersicht meldet zuerst „aus“ (Testdaten), die Karte zeigt „aus“.
  const ui = boot({ respond: (path) => (path === '/api/control/options' ? options({ dialEnabled: false }) : undefined) });
  await ui.settled();
  await controlLoads(ui, 1);
  assert.deepEqual(buttons(ui).slice(0, 2), ['Einschalten', 'Ausschalten']);
  // Nächster Takt ohne Änderung: keine weitere Abfrage der Auswahl (sie kostet drei Airtable-Anfragen).
  await ui.run('load()');
  await ui.settled();
  await controlLoads(ui, 1);
  // Jemand anders schaltet ein: Die Übersicht des nächsten Takts meldet „an“, die Karte lädt nach und zeigt „an“.
  const summary = JSON.parse(String(ui.run('JSON.stringify(state.data)')));
  summary.mode.dialEnabled = true;
  ui.respondWith((path) => (path.startsWith('/api/summary') ? jsonResponse(200, summary)
    : path === '/api/control/options' ? options({ dialEnabled: true }) : undefined));
  await ui.run('load()');
  await ui.settled();
  await controlLoads(ui, 2);
  assert.deepEqual(buttons(ui).slice(0, 1), ['Ausschalten']);
  assert.ok(!buttons(ui).includes('Einschalten'));
  // Genau das Feld „aktueller Wert“ der Zeile „Wählbetrieb“, nicht irgendein „an“ im Text der Karte.
  const dialState = "$('control').children.find((row) => row.children[0] && row.children[0].textContent === t('control.dial')).children[1].textContent";
  assert.equal(ui.run(dialState), 'an');
  // Und zurück: jemand drückt den Kill-Switch.
  summary.mode.dialEnabled = false;
  ui.respondWith((path) => (path.startsWith('/api/summary') ? jsonResponse(200, summary)
    : path === '/api/control/options' ? options({ dialEnabled: false }) : undefined));
  await ui.run('load()');
  await ui.settled();
  await controlLoads(ui, 3);
  assert.deepEqual(buttons(ui).slice(0, 2), ['Einschalten', 'Ausschalten']);
});

test('#524 (M20): nach einem gescheiterten Abruf versucht die Karte es mit dem nächsten Takt erneut', async () => {
  const ui = boot({ respond: (path) => (path === '/api/control/options' ? jsonResponse(502, { ok: false, code: 'airtable_error' }) : undefined) });
  await ui.settled();
  await controlLoads(ui, 1);
  ui.respondWith((path) => (path === '/api/control/options' ? options({ dialEnabled: false }) : undefined));
  await ui.run('load()');
  await ui.settled();
  await controlLoads(ui, 2);
  assert.deepEqual(buttons(ui).slice(0, 2), ['Einschalten', 'Ausschalten']);
});

test('#524 (M20): kommt der Tab zurück, lädt die Karte neu; eine getippte Leitungszahl bleibt stehen', async () => {
  const ui = boot({ respond: (path) => (path === '/api/control/options' ? options({ dialEnabled: false, lines: 1, campaigns: [] }) : undefined) });
  await ui.settled();
  await controlLoads(ui, 1);
  ui.run("$('control').querySelectorAll('input')[0].value = '2'");
  ui.respondWith((path) => (path === '/api/control/options'
    ? options({ dialEnabled: false, lines: 1, campaigns: [{ id: 'recTESTKAMPAGNE1', name: 'TEST Kampagne Eins', status: 'Pausiert' }] }) : undefined));
  ui.fire('visibilitychange');
  await ui.settled();
  await controlLoads(ui, 2);
  assert.ok(buttons(ui).includes('Fortsetzen')); // die Karte zeigt den neuen Stand
  assert.deepEqual(buttons(ui).slice(0, 2), ['Einschalten', 'Ausschalten']);
  assert.equal(ui.run("$('control').querySelectorAll('input')[0].value"), '2');
  // Während eines Klicks lädt der Tab-Wechsel nicht dazwischen.
  ui.run('state.controlBusy = true');
  ui.fire('visibilitychange');
  await ui.settled();
  await controlLoads(ui, 2);
  ui.run('state.controlBusy = false');
});

// ---- Befunde der Graphify-Prüfung zu PR #452 (#221) ----


test('Steuerung: auch ohne Auswahl wechselt die Meldung nach einem Klick mit der Sprache', async () => {
  const ui = boot();
  await ui.settled();
  ui.respondWith((path) => (path === '/api/control' ? jsonResponse(200, { ok: true, changed: true, logged: true })
    : path === '/api/control/options' ? jsonResponse(502, { ok: false, code: 'airtable_error' }) : undefined));
  await sendDialOff(ui);
  await ui.settled();
  assert.ok(textOf(ui.byId('control')).includes('Gespeichert und protokolliert.'));
  ui.run("setLang('en', false)");
  assert.ok(!textOf(ui.byId('control')).includes('Gespeichert und protokolliert.'));
  assert.ok(textOf(ui.byId('control')).includes(controlMessage(ui)));
  assert.ok(controlMessage(ui).length > 0);
});

test('Auswahl der Steuerung: ein 429 nach einem älteren 401 der Übersicht heißt backoff, die Übersicht nennt das Limit', async () => {
  resetStateForTests();
  let nowMs = START.getTime();
  let status = 401;
  const deps = { now: () => new Date(nowMs), fetchImpl: (async () => new Response('{}', { status })) as typeof fetch, keyResolver: keys.resolver, sleep: async () => {} };
  const get = (path: string) => handle(authed(path), makeEnv().env, deps);
  await get('/api/summary'); // 401: Pause der Übersicht 15 Sekunden
  nowMs += 16_000;
  status = 429;
  assert.deepEqual(await (await get('/api/control/options')).json(), { ok: false, code: 'rate_limit' });
  nowMs += 4_000;
  assert.deepEqual(await (await get('/api/control/options')).json(), { ok: false, code: 'backoff' });
  const overview = await (await get('/api/summary')).json() as { source: { ok: boolean; code: string } };
  assert.deepEqual([overview.source.ok, overview.source.code], [false, 'rate_limit']);
  resetStateForTests();
});

test('Übersicht: ein 429 der Auswahl macht den älteren Stand als veraltet kenntlich, nicht als frisch', async () => {
  resetStateForTests();
  const airtable = mockAirtable(START);
  let nowMs = START.getTime();
  const fetchImpl = airtable.fetchImpl;
  const deps = { now: () => new Date(nowMs), fetchImpl, keyResolver: keys.resolver, sleep: async () => {} };
  const env = () => makeEnv({ CACHE_TTL_SECONDS: '15' }).env;
  const first = await (await handle(authed('/api/summary'), env(), deps)).json() as { source: { ok: boolean } };
  assert.equal(first.source.ok, true);
  nowMs += 10_000;
  airtable.failWith = 429;
  assert.equal((await handle(authed('/api/control/options'), env(), deps)).status, 502);
  nowMs += 10_000; // Zwischenspeicher abgelaufen, die Pause nach dem 429 läuft noch
  const later = await (await handle(authed('/api/summary'), env(), deps)).json() as { source: { ok: boolean; stale: boolean; code: string } };
  assert.deepEqual(later.source, { ok: false, stale: true, code: 'rate_limit', status: 429 });
  resetStateForTests();
});

test('Übersicht: scheitert ein langsamer Abruf nach einem 429 der Auswahl, bleibt die längere Pause mit ihrem Grund', async () => {
  resetStateForTests();
  let nowMs = START.getTime();
  let release: (response: Response) => void = () => {};
  let started = false;
  let calls = 0;
  // Nur der erste Aufruf hängt; ein weiterer (den es nicht geben darf) antwortet sofort, damit der Test scheitert statt zu hängen.
  const slow = (async () => {
    calls += 1;
    if (started) return new Response('{}', { status: 500 });
    started = true;
    return new Promise<Response>((resolve) => { release = resolve; });
  }) as typeof fetch;
  const base = { now: () => new Date(nowMs), keyResolver: keys.resolver, sleep: async () => {} };
  const overview = handle(authed('/api/summary'), makeEnv().env, { ...base, fetchImpl: slow });
  // Nach Zeit warten, nicht nach Durchläufen: Die Prüfung der Anmeldung (Krypto) braucht auf einem langsamen Rechner länger.
  for (let i = 0; i < 400 && !started; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started, true);
  // Während die Übersicht noch liest, bekommt die Auswahl ein 429: Pause 35 Sekunden.
  const limited = (async () => new Response('{}', { status: 429 })) as typeof fetch;
  assert.equal((await handle(authed('/api/control/options'), makeEnv().env, { ...base, fetchImpl: limited })).status, 502);
  release(new Response('{}', { status: 500 })); // die Übersicht scheitert milder: 15 Sekunden
  // Schon diese Antwort nennt das Limit der laufenden Pause, nicht den eigenen, milderen Fehler.
  assert.equal(((await (await overview).json()) as { source: { code: string } }).source.code, 'rate_limit');
  nowMs += 20_000;
  const before = calls;
  const again = await handle(authed('/api/summary'), makeEnv().env, { ...base, fetchImpl: slow });
  assert.equal(calls, before); // keine neue Anfrage: die Pause nach dem 429 läuft noch
  assert.equal(((await again.json()) as { source: { code: string } }).source.code, 'rate_limit');
  resetStateForTests();
});

// ---- Übersicht: Fehlerantwort und Zeichenfehler wie auf den Seiten (#222) ----

test('Übersicht: eine Fehlerantwort ohne source zeigt „Seite nicht geladen“ mit dem Status, nicht „Keine Verbindung“', async () => {
  for (const [response, detail] of [
    [() => jsonResponse(500, { error: 'internal' }), '500, internal'],
    [() => new Response('Fehler.', { status: 500 }), '500'],
    [() => jsonResponse(400, { error: '<b>nicht als Code</b>' }), '400'],
  ] as const) {
    const ui = boot({ respond: (path) => (path.startsWith('/api/summary') ? response() : undefined) });
    await ui.settled();
    const text = ui.banners();
    assert.ok(text.includes('Seite nicht geladen.') && text.includes(`(${detail})`), text);
    assert.ok(!text.includes('Keine Verbindung') && !text.includes('<b>'), text);
  }
});

test('Übersicht: wirft das Zeichnen, steht der Fehler in der Konsole und es erscheint nicht „Keine Verbindung“', async () => {
  await withoutUnhandled(async () => {
    const ui = boot();
    await ui.settled();
    const summary = JSON.parse(ui.run('JSON.stringify(state.data)') as string);
    summary.lines = { configured: 1 }; // unvollständig: render() wirft
    summary.queue = null;
    ui.respondWith((path) => (path.startsWith('/api/summary') ? jsonResponse(200, summary) : undefined));
    await ui.run('load(LOAD_NOW)');
    const text = ui.banners();
    assert.ok(text.includes('Seite nicht vollständig dargestellt.'), text);
    assert.ok(!text.includes('Keine Verbindung'), text);
    assert.ok(ui.errors.some((args) => args[0] === 'render'), JSON.stringify(ui.errors));
    // Ein Sprachwechsel läuft trotzdem durch.
    ui.run("setLang('en', false)");
    assert.equal(ui.run('document.documentElement.lang'), 'en');
    // Nach einem gelungenen Abruf verschwindet die Meldung.
    ui.respondWith(undefined);
    await ui.run('load(LOAD_NOW)');
    assert.ok(!ui.banners().includes('not fully') && ui.run('state.overviewProblem') === null, ui.banners());
  });
});

test('Übersicht: ein Netzfehler zeigt wie bisher „Keine Verbindung“', async () => {
  const ui = boot({ respond: (path) => { if (path.startsWith('/api/summary')) throw new TypeError('fetch failed'); return undefined; } });
  await ui.settled();
  const text = ui.banners();
  assert.ok(text.includes('Keine Verbindung zum Dashboard.') && text.includes('Der Server antwortet nicht'), text);
  assert.ok(!text.includes('Seite nicht'), text);
});

test('Leads: Leerzeichen am Rand der Suche bleiben nach dem Laden im Feld stehen', async () => {
  const ui = boot({ hash: '#leads' });
  await ui.settled();
  ui.byId('leads-q').value = 'TEST ';
  ui.run('searchLeads(true)');
  await ui.settled();
  assert.equal(ui.run('view.query.q'), 'TEST');
  assert.equal(ui.byId('leads-q').value, 'TEST ');
  // Weicht der Inhalt wirklich ab, wird er ersetzt.
  ui.byId('leads-q').value = 'etwas anderes';
  ui.run("renderLeads(view.data.leads)");
  assert.equal(ui.byId('leads-q').value, 'TEST');
});

test('Übersicht: nach einem gelungenen Neuzeichnen (Sprachwechsel) verschwindet die Meldung zum Zeichenfehler', async () => {
  await withoutUnhandled(async () => {
    const ui = boot();
    await ui.settled();
    const good = ui.run('JSON.stringify(state.data)') as string;
    const broken = JSON.parse(good);
    broken.lines = { configured: 1 };
    broken.queue = null;
    ui.respondWith((path) => (path.startsWith('/api/summary') ? jsonResponse(200, broken) : undefined));
    await ui.run('load(LOAD_NOW)');
    assert.ok(ui.banners().includes('Seite nicht vollständig dargestellt.'), ui.banners());
    // Dieselbe Ansicht mit zeichenbaren Daten, ohne neuen Abruf: Der Sprachwechsel zeichnet neu.
    ui.run(`state.data = ${good}`);
    ui.run("setLang('en', false)");
    assert.equal(ui.run('state.overviewProblem'), null);
    ui.run("setLang('de', false)");
    assert.ok(!ui.banners().includes('Seite nicht vollständig dargestellt.'), ui.banners());
  });
});
