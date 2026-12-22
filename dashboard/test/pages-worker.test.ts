// Seiten Kampagnen, Leads, Scraping, Fehler und Alerts über den Worker (#222). Alle Daten sind fiktiv.
import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';

import { TABLES } from '../src/airtable.ts';
import { handle, resetStateForTests } from '../src/index.ts';
import { CONTENT_MARKERS, makeEnv, makeKeys, mockAirtable, SECRET_MARKERS, type Keys } from './helpers.ts';

const START = new Date('2026-12-01T09:00:00.000Z');
const PAGE_PATHS = ['/api/campaigns', '/api/leads', '/api/scraping', '/api/alerts', '/api/jobgroups', '/api/calls'];
const LEAD_PATH = '/api/lead?id=recTESTLEAD000001';
// Config, Kanäle, Leads (2 Seiten), Anrufe, Angebote, Zahlungen, Fehler-Log, Kampagnen: der Grundstand der Übersicht.
const BASE = [TABLES.config, TABLES.channels, TABLES.leads, TABLES.leads, TABLES.calls, TABLES.offers, TABLES.payments, TABLES.errors, TABLES.campaigns];

let keys: Keys;
let token: string;
before(async () => {
  keys = await makeKeys();
  token = await keys.sign();
});
beforeEach(() => resetStateForTests());

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
/** Wartet, bis die Bedingung gilt (höchstens zwei Sekunden), und lässt den übrigen Anfragen danach kurz Zeit. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) await pause(5);
  assert.ok(condition(), 'Bedingung nicht erreicht');
  await pause(25);
}

function setup(envOver: Record<string, unknown> = {}, adjust?: Parameters<typeof mockAirtable>[1]) {
  const airtable = mockAirtable(START, adjust);
  const { env } = makeEnv(envOver);
  const sleeps: number[] = [];
  let now = START;
  const deps = { now: () => now, fetchImpl: airtable.fetchImpl, sleep: async (ms: number) => { sleeps.push(ms); }, keyResolver: keys.resolver };
  const use = (fetchImpl: typeof fetch) => { deps.fetchImpl = fetchImpl; };
  const get = (path: string, init: RequestInit = {}, withToken = true) =>
    handle(new Request(`https://dashboard.example.com${path}`, { ...init, headers: withToken ? { 'Cf-Access-Jwt-Assertion': token } : {} }), env, deps);
  const body = async (path: string) => (await (await get(path)).json()) as any;
  return { airtable, sleeps, get, body, use, tables: () => airtable.calls.map((c) => c.table), advance: (seconds: number) => { now = new Date(now.getTime() + seconds * 1000); } };
}

test('ohne Anmeldung gibt es keine Seite, und Airtable wird nicht gefragt', async () => {
  const t = setup();
  for (const path of [...PAGE_PATHS, LEAD_PATH]) {
    const response = await t.get(path, {}, false);
    assert.equal(response.status, 403, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(t.airtable.calls.length, 0);
});

test('nur lesend: andere Methoden werden auf jeder Seite abgelehnt', async () => {
  const t = setup();
  for (const path of [...PAGE_PATHS, LEAD_PATH]) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await t.get(path, { method })).status, 405, `${method} ${path}`);
  }
  assert.equal(t.airtable.calls.length, 0);
});

test('Kampagnen: Grundstand, dann alle Anrufe und Aktionen, nacheinander und mit Abstand', async () => {
  const t = setup();
  const response = await t.get('/api/campaigns');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const body = (await response.json()) as any;

  assert.deepEqual(t.tables(), [...BASE, TABLES.calls, TABLES.actions, TABLES.runs]);
  assert.ok(t.airtable.calls.every((c) => c.method === 'POST' && c.authorization === 'Bearer test-token-kein-echter'));
  // Vor jeder Anfrage außer der allerersten liegt die Pause, auch zwischen Grundstand und Zusatztabellen.
  assert.deepEqual(t.sleeps, Array(t.airtable.calls.length - 1).fill(350));
  // Alle Anrufe, nicht nur die letzten Tage: kein Filter, neueste zuerst.
  const allCalls = t.airtable.calls[BASE.length].body;
  assert.equal(allCalls.filterByFormula, undefined);
  assert.deepEqual(allCalls.sort, [{ field: 'Start', direction: 'desc' }]);

  assert.equal(body.page, 'campaigns');
  assert.equal(body.viewer, 'denis@example.com');
  assert.deepEqual(body.source, { ok: true, stale: false, code: '', status: 0 });
  assert.deepEqual(body.campaigns.map((c: any) => [c.key, c.status, c.phase]), [['TEST_K1', 'Aktiv', 'running'], ['TEST_K2', 'Entwurf', 'draft']]);
  const k1 = body.campaigns[0];
  assert.deepEqual([k1.leads, k1.calls.total, k1.calls.answered, k1.offers.total, k1.payments.total, k1.dailyLimit], [1, 1, 1, 1, 1, 20]);
  assert.deepEqual(k1.actions.map((a: any) => [a.name, a.validToday]), [['TEST Aktion', true]]);
  assert.deepEqual([body.unassigned.leads, body.unassigned.calls.total], [2, 1]);
  // #233: Quell-Läufe nur mit Kostenfeldern; Kosten je Lead aus dem TheirStack-Lauf der Kampagne.
  assert.deepEqual(t.airtable.calls.at(-1)?.body.fields, ['Provider', 'Gestartet', 'Kosten USD', 'Credits verbraucht', 'Kampagne', 'Testdaten']);
  assert.deepEqual([k1.costs.leads.theirstackCredits, k1.costs.leads.perLeadCredits, k1.costs.calls.totalUsd], [134, 134, null]);
  assert.equal(body.budget.items.length, 6);
  assert.equal(body.airtable.tables.campaigns, TABLES.campaigns);
});

test('Zwischenspeicher: Seiten und Historie fragen innerhalb von 60 Sekunden nicht erneut', async () => {
  const t = setup();
  await t.get('/api/campaigns');
  const first = t.airtable.calls.length;
  t.advance(30);
  await t.get('/api/campaigns?scope=test');
  await t.get('/api/leads?q=test');
  await t.get(LEAD_PATH); // die Historie nimmt die Anrufe der Seite „Kampagnen“
  await t.get('/api/summary');
  assert.equal(t.airtable.calls.length, first);
  t.advance(31);
  await t.get('/api/campaigns');
  assert.equal(t.airtable.calls.length, first * 2);
});

test('die Übersicht liest die Tabellen der Seiten nicht mit', async () => {
  const t = setup();
  await t.get('/api/summary');
  assert.deepEqual(t.tables(), BASE);
  const campaigns = t.airtable.calls[BASE.length - 1].body;
  assert.equal(campaigns.filterByFormula, undefined); // alle Kampagnen, auch Entwurf: die Seite „Kampagnen“ zeigt sie
});

/** Viele Kampagnen: `others` beendete, dazu die laufende Kampagne der Test-Leads ganz am Ende (Seiten zu je 100). */
const manyCampaigns = (others: number): Parameters<typeof mockAirtable>[1] => (data) => {
  const running = data[TABLES.campaigns][0][0];
  const rows = Array.from({ length: others }, (_, i) => ({
    id: `recTESTALT${String(i).padStart(7, '0')}`,
    fields: { Kampagne: `TEST Alte Kampagne ${i}`, 'Kampagnen-ID': `TEST_ALT_${String(i).padStart(4, '0')}`, Status: 'Beendet' },
  }));
  const all = [...rows, running];
  data[TABLES.campaigns] = Array.from({ length: Math.ceil(all.length / 100) }, (_, page) => all.slice(page * 100, page * 100 + 100));
};

test('Kampagnen über der Seitengrenze: die laufende Kampagne fehlt nie, die Kürzung wird gemeldet', async () => {
  // 350 beendete Kampagnen, die laufende steht auf der vierten Seite; gelesen werden höchstens drei.
  const t = setup({}, manyCampaigns(350));
  const body = await t.body('/api/summary');
  const kampagnen = t.airtable.calls.filter((c) => c.table === TABLES.campaigns);
  assert.deepEqual(kampagnen.map((c) => c.body.filterByFormula ?? ''), ['', '', '', "OR({Status}='Aktiv', {Status}='Test')"]);
  assert.ok(kampagnen.every((c) => JSON.stringify(c.body.sort) === JSON.stringify([{ field: 'Kampagnen-ID', direction: 'asc' }])));
  assert.deepEqual(body.truncated, ['Kampagnen']);
  assert.equal(body.queue.dialableNow, 1); // der Lead der laufenden Kampagne bleibt wählbar

  const page = await t.body('/api/campaigns');
  assert.equal(page.campaigns.length, 301);
  assert.equal(page.campaigns.filter((c: any) => c.key === 'TEST_K1' && c.phase === 'running').length, 1);
  assert.ok(page.truncated.includes('Kampagnen'));
});

test('Kampagnen unter der Seitengrenze: weiter blättern, keine zweite Abfrage, nichts gekürzt', async () => {
  const t = setup({}, manyCampaigns(150));
  const body = await t.body('/api/summary');
  const kampagnen = t.airtable.calls.filter((c) => c.table === TABLES.campaigns);
  assert.deepEqual(kampagnen.map((c) => c.body.filterByFormula ?? ''), ['', '']);
  assert.deepEqual(body.truncated, []);
  assert.equal(body.queue.dialableNow, 1);
  assert.equal((await t.body('/api/campaigns')).campaigns.length, 151);
});

test('zwei Abrufe zur selben Zeit: der gemeldete Fehler gehört zur längsten laufenden Pause', async () => {
  const t = setup();
  await t.get('/api/summary'); // Grundstand liegt vor; danach lesen die Seiten nur ihre Zusatztabellen
  let release = (): void => {};
  let reached = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.use((async (input: RequestInfo | URL) => {
    const table = new URL(String(input)).pathname.split('/')[3];
    if (table === TABLES.runs) {
      reached = true;
      await gate; // Scraping wartet, bis die Seite „Kampagnen“ gescheitert ist
      return new Response(JSON.stringify({ error: { type: 'SERVER_ERROR' } }), { status: 500 });
    }
    return new Response(JSON.stringify({ error: { type: 'RATE_LIMIT' } }), { status: 429 });
  }) as typeof fetch);

  const scraping = t.get('/api/scraping'); // unterwegs, noch ohne Antwort
  await until(() => reached);
  assert.deepEqual(((await (await t.get('/api/campaigns')).json()) as any).source, { ok: false, stale: false, code: 'rate_limit', status: 429 });
  release();
  assert.equal(((await (await scraping).json()) as any).source.code, 'error'); // der eigene Fehler dieses Abrufs: 15 Sekunden
  t.advance(20); // die Pause nach dem 500 wäre vorbei, die nach dem 429 läuft noch 15 Sekunden
  for (const path of ['/api/campaigns', '/api/scraping']) {
    assert.deepEqual(((await (await t.get(path)).json()) as any).source, { ok: false, stale: false, code: 'rate_limit', status: 429 }, path);
  }
});

test('Historie eines Leads: fehlender Betrag kommt als null an, nicht als 0', async () => {
  const t = setup();
  const body = await t.body('/api/lead?id=recTESTLEAD000002');
  assert.deepEqual(body.offers.map((o: any) => [o.status, o.finalPrice]), [['sent', null]]);
  assert.deepEqual(body.payments.map((p: any) => [p.status, p.expected, p.received]), [['paid', 490, null]]);
  assert.deepEqual([body.page, body.scope, body.truncated], ['lead', 'all', []]);
  // Auf der Seite „Kampagnen“ zählen beide unter „Ohne Kampagne“ als Datensätze ohne Betrag.
  assert.equal((await t.body('/api/campaigns')).unassigned.missingAmounts, 2);
});

/** Antwortet für eine Tabelle erst nach release(), mit dem Status aus `status()`; alle anderen Tabellen wie der Nachbau. */
function gated(t: ReturnType<typeof setup>, table: string, status: () => number) {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let waiting = 0;
  t.use((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname.split('/')[3] !== table) return t.airtable.fetchImpl(input, init);
    waiting += 1;
    await gate;
    return status() === 200 ? t.airtable.fetchImpl(input, init) : new Response(JSON.stringify({ error: { type: 'TEST' } }), { status: status() });
  }) as typeof fetch);
  return { release, waiting: () => waiting };
}
test('gleichzeitige Anfragen an dieselbe Seite: ein Abruf, alle warten auf dasselbe Ergebnis', async () => {
  const t = setup();
  await t.get('/api/summary');
  const before = t.airtable.calls.length;
  const gate = gated(t, TABLES.runs, () => 200);
  const requests = [t.get('/api/scraping'), t.get('/api/scraping?scope=test'), t.get('/api/scraping')];
  await until(() => gate.waiting() >= 1);
  assert.equal(gate.waiting(), 1); // nur die erste Anfrage liest, die anderen warten auf sie
  gate.release();
  const bodies = await Promise.all(requests.map(async (r) => (await r).json() as Promise<any>));
  assert.deepEqual(bodies.map((b) => [b.page, b.source.ok, b.runCount]), [['scraping', true, 2], ['scraping', true, 2], ['scraping', true, 2]]);
  assert.deepEqual(t.tables().slice(before), [TABLES.runs, TABLES.rules]);
});

test('gleichzeitige Anfragen, der Abruf scheitert: alle bekommen den Fehler, danach ist aufgeräumt', async () => {
  const t = setup();
  await t.get('/api/summary');
  const before = t.airtable.calls.length;
  let status = 500;
  const gate = gated(t, TABLES.runs, () => status);
  const requests = [t.get('/api/scraping'), t.get('/api/scraping')];
  await until(() => gate.waiting() >= 1);
  gate.release();
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map((r) => r.status), [502, 502]);
  for (const r of responses) assert.deepEqual(((await r.json()) as any).source, { ok: false, stale: false, code: 'error', status: 500 });
  assert.equal(gate.waiting(), 1);
  // Nach der Pause liest die nächste Anfrage wieder selbst: kein hängender Eintrag vom gescheiterten Abruf.
  status = 200;
  t.advance(16);
  assert.equal((await t.get('/api/scraping')).status, 200);
  assert.deepEqual(t.tables().slice(before), [TABLES.runs, TABLES.rules]); // der gescheiterte Versuch erreichte den Nachbau nicht
  assert.equal(gate.waiting(), 2);
});

/** Jede Airtable-Antwort braucht einen Moment, wie im Netz: nur so überlappen sich gleichzeitige Anfragen an den Worker wirklich. */
const slowAirtable = (t: ReturnType<typeof setup>): void => t.use((async (input: RequestInfo | URL, init?: RequestInit) => {
  await pause(2);
  return t.airtable.fetchImpl(input, init);
}) as typeof fetch);

test('gleichzeitige Anfragen bei leerem Zwischenspeicher: der Grundstand wird einmal gelesen, auch für die Übersicht', async () => {
  const t = setup();
  slowAirtable(t);
  const responses = await Promise.all([t.get('/api/summary'), t.get('/api/summary?scope=test'), t.get('/api/leads'), t.get('/api/scraping'), t.get('/api/alerts')]);
  assert.deepEqual(responses.map((r) => r.status), [200, 200, 200, 200, 200]);
  const tables = t.tables();
  assert.equal(tables.filter((table) => table === TABLES.config).length, 1);
  assert.equal(tables.filter((table) => table === TABLES.leads).length, 2); // zwei Seiten Leads, einmal gelesen
  // Grundstand einmal, dazu je einmal die Zusatztabellen von Scraping (2) und Fehler und Alerts (1).
  assert.equal(tables.length, BASE.length + 3);
  // Alle Anfragen im gemeinsamen Takt: jede außer der ersten wartet, gleichzeitige warten entsprechend länger (350, 700 …).
  assert.equal(t.sleeps.length, tables.length - 1);
  assert.ok(t.sleeps.every((ms) => ms >= 350 && ms % 350 === 0), JSON.stringify(t.sleeps));
});

test('gleichzeitige Anfragen, der Grundstand scheitert: alle bekommen den Fehler, ein einziger Versuch', async () => {
  const t = setup();
  slowAirtable(t);
  t.airtable.failWith = 429;
  const responses = await Promise.all([t.get('/api/summary'), t.get('/api/campaigns'), t.get('/api/summary')]);
  assert.deepEqual(responses.map((r) => r.status), [502, 502, 502]);
  for (const r of responses) assert.deepEqual(((await r.json()) as any).source, { ok: false, stale: false, code: 'rate_limit', status: 429 });
  assert.equal(t.airtable.calls.length, 1);
  // Kein hängender Eintrag: nach der Pause liest die nächste Anfrage wieder.
  t.airtable.failWith = null;
  t.advance(36);
  assert.equal((await t.get('/api/summary')).status, 200);
  assert.equal(t.airtable.calls.length, 1 + BASE.length);
});

test('hängt der Abruf einer anderen Anfrage, liest die nächste nach der Wartezeit selbst', async () => {
  const airtable = mockAirtable(START);
  const { env } = makeEnv();
  let hang = true;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // Die erste Abfrage der Quell-Läufe wird nie fertig: wie eine Anfrage, deren Fenster geschlossen wurde.
    if (hang && new URL(String(input)).pathname.split('/')[3] === TABLES.runs) { hang = false; return new Promise<Response>(() => {}); }
    return airtable.fetchImpl(input, init);
  }) as typeof fetch;
  const deps = { now: () => START, fetchImpl, sleep: async () => {}, keyResolver: keys.resolver, inflightWaitMs: 150 };
  const get = (path: string) => handle(new Request(`https://dashboard.example.com${path}`, { headers: { 'Cf-Access-Jwt-Assertion': token } }), env, deps);
  const runsCalls = () => airtable.calls.filter((c) => c.table === TABLES.runs).length;
  await get('/api/summary');
  void get('/api/scraping'); // bleibt für immer unterwegs
  await until(() => !hang);
  const started = Date.now();
  // Zwei Anfragen warten gleichzeitig auf den hängenden Abruf: nach der Wartezeit liest genau eine, die andere wartet auf sie.
  const responses = await Promise.all([get('/api/scraping'), get('/api/scraping')]);
  assert.deepEqual(responses.map((r) => r.status), [200, 200]);
  assert.equal(((await responses[0].json()) as any).runCount, 2);
  assert.ok(Date.now() - started >= 60, 'hat auf den laufenden Abruf gewartet');
  assert.equal(runsCalls(), 1); // der hängende Abruf erreichte den Nachbau nicht; danach genau ein Abruf
  assert.equal((await get('/api/scraping')).status, 200); // aus dem Zwischenspeicher, ohne Warten
  assert.equal(runsCalls(), 1);
});

test('zwei Fehler mit demselben Pausenende: der erste bleibt der gemeldete', async () => {
  const t = setup();
  await t.get('/api/summary');
  let release = (): void => {};
  let reached = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.use((async (input: RequestInfo | URL) => {
    const table = new URL(String(input)).pathname.split('/')[3];
    if (table === TABLES.runs) {
      reached = true;
      await gate;
      return new Response(JSON.stringify({ error: { type: 'TEST' } }), { status: 503 });
    }
    return new Response(JSON.stringify({ error: { type: 'TEST' } }), { status: 500 });
  }) as typeof fetch);
  const scraping = t.get('/api/scraping');
  await until(() => reached); // erst wenn Scraping unterwegs ist, scheitert die Seite „Kampagnen“
  assert.equal(((await (await t.get('/api/campaigns')).json()) as any).source.status, 500); // Pause bis +15 s
  release();
  assert.equal(((await (await scraping).json()) as any).source.status, 503); // gleiches Ende: +15 s
  t.advance(5);
  for (const path of ['/api/campaigns', '/api/scraping', '/api/alerts']) {
    assert.deepEqual(((await (await t.get(path)).json()) as any).source, { ok: false, stale: false, code: 'error', status: 500 }, path);
  }
});

test('Leads: Suche, Status und Kampagne aus dem Grundstand, ohne weitere Anfrage und ohne Formel aus der Eingabe', async () => {
  const t = setup();
  const all = await t.body('/api/leads');
  assert.deepEqual(t.tables(), BASE);
  assert.deepEqual([all.page, all.total, all.matches], ['leads', 3, 3]);
  assert.deepEqual(all.campaigns, [{ id: 'recTESTKAMPAGNE1', name: 'TEST Kampagne Eins' }, { id: 'recTESTKAMPAGNE2', name: 'TEST Kampagne Zwei' }]);

  const hit = await t.body("/api/leads?q=gesperrt%27)%2C%7BTelefon%7D");
  assert.equal(hit.matches, 0);
  assert.deepEqual((await t.body('/api/leads?q=GESPERRT')).items.map((l: any) => l.firma), ['TEST Gesperrt KG']);
  assert.deepEqual((await t.body('/api/leads?status=reached')).items.map((l: any) => l.firma), ['TEST Beispiel AG']);
  assert.deepEqual((await t.body('/api/leads?campaign=recTESTKAMPAGNE1')).items.map((l: any) => l.firma), ['TEST Musterbau GmbH']);
  assert.equal((await t.body('/api/leads?campaign=none')).matches, 2);
  assert.equal((await t.body('/api/leads?scope=real')).total, 0);
  assert.deepEqual(t.tables(), BASE); // alles aus dem Zwischenspeicher
  assert.ok(t.airtable.calls.every((c) => !JSON.stringify(c.body).includes('gesperrt')));
});

test('Historie eines Leads: Eckdaten der Anrufe, Angebote und Zahlungen', async () => {
  const t = setup();
  const response = await t.get(LEAD_PATH);
  assert.equal(response.status, 200);
  const body = (await response.json()) as any;
  assert.deepEqual(t.tables(), [...BASE, TABLES.calls, TABLES.actions, TABLES.runs]);
  assert.equal(body.page, 'lead');
  assert.equal(body.lead.firma, 'TEST Musterbau GmbH');
  assert.equal(body.campaignName, 'TEST Kampagne Eins');
  assert.deepEqual(body.calls.map((c: any) => [c.outcome, c.type, c.durationSec, c.agent]), [['offer_promised', 'erstgespraech', 184, 'stepsales-gemini']]);
  assert.deepEqual(body.offers.map((o: any) => [o.status, o.finalPrice]), [['sent', 790]]);
  assert.deepEqual(body.payments.map((p: any) => [p.status, p.expected]), [['pending', 790]]);
});

test('Historie eines Leads folgt dem Filter: Lead außerhalb des Filters 404 ohne Abfrage der Anrufe', async () => {
  const t = setup();
  // Alle Leads des Nachbaus sind Testdaten.
  assert.equal((await t.get(`${LEAD_PATH}&scope=real`)).status, 404);
  assert.deepEqual(t.tables(), BASE);
  const inTest = await t.body(`${LEAD_PATH}&scope=test`);
  assert.deepEqual([inTest.page, inTest.scope, inTest.calls.length, inTest.offers.length, inTest.payments.length], ['lead', 'test', 1, 1, 1]);
  assert.equal((await t.body(`${LEAD_PATH}&scope=unsinn`)).scope, 'all');
});

test('Historie eines Leads: ungültige ID 400, unbekannter Lead 404 ohne Abfrage der Anrufe', async () => {
  const t = setup();
  for (const query of ['', '?id=', '?id=x', "?id=rec'%20OR%201=1", '?id=recTESTLEAD00000', '?id=recTESTLEAD0000011']) {
    assert.equal((await t.get(`/api/lead${query}`)).status, 400, query);
  }
  assert.equal(t.airtable.calls.length, 0);
  assert.equal((await t.get('/api/lead?id=recUNBEKANNT00001')).status, 404);
  assert.deepEqual(t.tables(), BASE);
});

test('Scraping: Quell-Läufe und Lead-Regeln', async () => {
  const t = setup();
  const body = await t.body('/api/scraping');
  assert.deepEqual(t.tables(), [...BASE, TABLES.runs, TABLES.rules]);
  assert.deepEqual(t.airtable.calls[BASE.length].body.sort, [{ field: 'Gestartet', direction: 'desc' }]);
  assert.equal(body.page, 'scraping');
  assert.equal(body.month, '2026-12');
  assert.deepEqual(body.totals.month, { runs: 2, failed: 1, read: 134, valid: 90, costUsd: null, creditsUsed: 134 });
  assert.deepEqual(body.runs.map((r: any) => [r.source, r.provider, r.status, r.campaignName, r.costUsd, r.capUsd]), [
    ['indeed', 'theirstack', 'succeeded', 'TEST Kampagne Eins', null, null],
    ['stepstone', 'apify', 'failed', '', null, 1],
  ]);
  assert.deepEqual(body.rules.map((r: any) => [r.name, r.campaignName, r.supplier, r.limitPerRun, r.scraping]), [['TEST Regel', 'TEST Kampagne Eins', 'theirstack', 134, true]]);
  assert.equal((await t.body('/api/scraping?scope=real')).runCount, 0);
});

test('Berufsgruppen: Berichte, Vorschläge und Suchbegriffe je Regel, drei Anfragen, nur Anzeige', async () => {
  const t = setup();
  const body = await t.body('/api/jobgroups');
  assert.deepEqual(t.tables(), [...BASE, TABLES.reports, TABLES.proposals, TABLES.rules]);
  const [reports, proposals, rules] = t.airtable.calls.slice(BASE.length);
  assert.deepEqual(reports.body.sort, [{ field: 'Erstellt am', direction: 'desc' }]);
  // Über der Seitengrenze bleiben die Vorschläge, die am spätesten verfallen: die neuesten.
  assert.deepEqual(proposals.body.sort, [{ field: 'Verfällt am', direction: 'desc' }]);
  // Wer entschieden hat, die Notiz und die Kennzahlen je Sektor werden nicht einmal gelesen.
  for (const call of [reports, proposals, rules]) {
    for (const field of ['Entschieden von', 'Notiz', 'Kennzahlen je Sektor']) assert.ok(!(call.body.fields as string[]).includes(field), field);
    assert.equal(call.method, 'POST'); // listRecords: lesen
    assert.equal(call.body.filterByFormula, undefined);
  }
  assert.equal(body.page, 'jobgroups');
  assert.deepEqual([body.report.name, body.report.dataDate, body.report.stale, body.report.credits, body.reportCount], ['TEST Bericht 2026-12', '2026-11-28', false, 12, 2]);
  assert.equal(body.report.summary, 'TEST Kurzfassung\nzweite Zeile');
  assert.deepEqual(body.counts, { vorgeschlagen: 2, angenommen: 0, abgelehnt: 1, verfallen: 0, umgesetzt: 1, other: 0 });
  // Offene: der früher verfallende zuerst; am 2026-12-01 ist der vom 15.11. abgelaufen.
  assert.deepEqual(body.open.map((p: any) => [p.term, p.kind, p.ruleName, p.campaignName, p.expires, p.expired]), [
    ['TEST Vorschlag Alt', 'streichen', 'TEST Regel', 'TEST Kampagne Eins', '2026-11-15', true],
    ['TEST Vorschlag Dachdecker', 'aufnehmen', 'TEST Regel', 'TEST Kampagne Eins', '2026-12-31', false],
  ]);
  assert.deepEqual(body.history.map((p: any) => [p.term, p.status, p.ruleName]), [['TEST Vorschlag Abgelehnt', 'abgelehnt', ''], ['TEST Vorschlag Umgesetzt', 'umgesetzt', 'TEST Regel']]);
  assert.deepEqual(body.rules, [{ id: 'recTESTREGEL0001', name: 'TEST Regel', campaignName: 'TEST Kampagne Eins', terms: ['TEST Suchbegriff'], termCount: 1, fromRepo: false }]);
  assert.deepEqual([body.airtable.tables.proposals, body.airtable.tables.reports], [TABLES.proposals, TABLES.reports]);
  // Die Tabellen haben kein Feld „Testdaten“: Der Filter ändert die Seite nicht.
  assert.equal((await t.body('/api/jobgroups?scope=real')).openCount, 2);
  // Zwischenspeicher: innerhalb von 60 Sekunden keine weitere Anfrage.
  assert.equal(t.tables().length, BASE.length + 3);
});

test('Berufsgruppen über der Seitengrenze: höchstens drei Seiten Vorschläge, die Kürzung wird gemeldet', async () => {
  const page = (n: number) => Array.from({ length: 2 }, (_, i) => ({ id: `recTESTVIELE${n}${i}00`, fields: { Begriff: `TEST viele ${n}${i}`, Status: 'vorgeschlagen' } }));
  const t = setup({}, (data) => { data[TABLES.proposals] = [page(1), page(2), page(3), page(4)]; });
  const body = await t.body('/api/jobgroups');
  assert.equal(t.tables().filter((table) => table === TABLES.proposals).length, 3);
  assert.equal(body.openCount, 6);
  assert.ok(body.truncated.includes('Suchbegriff-Vorschläge'), JSON.stringify(body.truncated));
});

test('Berufsgruppen ohne Bericht und ohne Vorschläge: klarer Leerzustand statt Fehler', async () => {
  const t = setup({}, (data) => {
    data[TABLES.reports] = [[]];
    data[TABLES.proposals] = [[]];
    data[TABLES.rules][0][0].fields.Suchbegriffe = '';
  });
  const body = await t.body('/api/jobgroups');
  assert.equal(body.source.ok, true);
  assert.deepEqual([body.report, body.reportCount, body.openCount, body.historyCount, body.open, body.history], [null, 0, 0, 0, [], []]);
  assert.deepEqual(body.rules.map((r: any) => [r.terms, r.termCount, r.fromRepo]), [[[], 0, true]]);
});

test('Fehler und Alerts: offene Einträge aus dem Grundstand, erledigte der letzten 7 Tage eigens gelesen', async () => {
  const t = setup();
  const body = await t.body('/api/alerts');
  assert.deepEqual(t.tables(), [...BASE, TABLES.errors]);
  assert.equal(t.airtable.calls[BASE.length - 2].body.filterByFormula, 'NOT({Erledigt})');
  assert.equal(t.airtable.calls[BASE.length].body.filterByFormula, "AND({Erledigt}, IS_AFTER({Zeit}, DATEADD(NOW(), -7, 'days')))");
  assert.equal(body.page, 'alerts');
  assert.deepEqual(body.open, { critical: 0, error: 1, warn: 0, info: 0, other: 0 });
  assert.deepEqual([body.alertPending, body.alertSent, body.openCount, body.resolvedCount], [1, 0, 1, 1]);
  assert.deepEqual(body.resolved.map((e: any) => [e.short, e.level, e.alertSent]), [['TEST erledigter Fehler', 'critical', true]]);
});

test('keine Seite gibt Telefonnummern, E-Mail-Adressen, Gesprächsinhalte oder Config-Geheimnisse heraus', async () => {
  const t = setup();
  for (const path of [...PAGE_PATHS, LEAD_PATH, '/api/lead?id=recTESTLEAD000002']) {
    const text = await (await t.get(path)).text();
    // Suchbegriffe zeigt nur die Seite „Berufsgruppen“ (#284, Entscheidung von Denis: Stufe 1 mit den aktiven Suchbegriffen je Lead-Regel).
    const allowed = path === '/api/jobgroups' ? ['TEST Suchbegriff'] : [];
    for (const marker of [...SECRET_MARKERS, ...CONTENT_MARKERS]) {
      if (!allowed.includes(marker)) assert.ok(!text.includes(marker), `${path}: ${marker}`);
    }
    assert.ok(!text.includes('test-token-kein-echter'), path);
  }
});

test('Airtable-Ausfall bei den Zusatztabellen: Fehler statt leerer Zahlen, danach Pause für alle Seiten', async () => {
  const t = setup();
  await t.get('/api/summary');
  t.airtable.failWith = 429;
  const response = await t.get('/api/campaigns');
  assert.equal(response.status, 502);
  const body = (await response.json()) as any;
  assert.deepEqual(body.source, { ok: false, stale: false, code: 'rate_limit', status: 429 });
  assert.equal(body.campaigns, undefined);
  const after = t.airtable.calls.length;
  assert.equal(after, BASE.length + 1); // nach dem ersten Fehler abgebrochen, kein Wiederholversuch

  t.advance(30);
  assert.equal((await t.get('/api/scraping')).status, 502);
  assert.equal((await t.get('/api/campaigns')).status, 502);
  assert.equal(t.airtable.calls.length, after); // Airtable sperrt 30 Sekunden: keine Seite fragt
  assert.equal((await t.get('/api/leads')).status, 200); // braucht nur den Grundstand
  t.airtable.failWith = null;
  t.advance(6);
  assert.equal((await t.get('/api/campaigns')).status, 200);
});

test('Pause nach einem Fehler auf einer Seite gilt auch für die Übersicht', async () => {
  const t = setup();
  await t.get('/api/summary');
  t.advance(40);
  t.airtable.failWith = 429;
  assert.equal((await t.get('/api/campaigns')).status, 502);
  const after = t.airtable.calls.length;
  t.airtable.failWith = null;
  t.advance(25); // der Grundstand ist jetzt älter als 60 Sekunden, die Sperre von Airtable läuft noch
  const response = await t.get('/api/summary');
  assert.equal(response.status, 200);
  assert.deepEqual(((await response.json()) as any).source, { ok: false, stale: true, code: 'rate_limit', status: 429 });
  assert.equal(t.airtable.calls.length, after);
  t.advance(11);
  assert.deepEqual(((await (await t.get('/api/summary')).json()) as any).source, { ok: true, stale: false, code: '', status: 0 });
});

test('Airtable-Ausfall mit älteren Daten: alte Daten, klar als veraltet markiert', async () => {
  const t = setup();
  await t.get('/api/scraping');
  const first = t.airtable.calls.length;
  t.airtable.failWith = 500;
  t.advance(61);
  const response = await t.get('/api/scraping');
  assert.equal(response.status, 200);
  const body = (await response.json()) as any;
  assert.deepEqual(body.source, { ok: false, stale: true, code: 'error', status: 500 });
  assert.equal(body.dataAt, START.toISOString());
  assert.equal(body.runCount, 2);
  // Der Grundstand ist gescheitert: die Zusatztabellen werden dann gar nicht erst gefragt.
  assert.equal(t.airtable.calls.length, first + 1);
});

test('Airtable-Ausfall ohne Daten: Fehler, keine Seite', async () => {
  const t = setup();
  t.airtable.failWith = 403;
  for (const path of [...PAGE_PATHS, LEAD_PATH]) {
    const response = await t.get(path);
    assert.equal(response.status, 502, path);
    assert.equal(((await response.json()) as any).source.code, 'auth');
  }
  assert.equal(t.airtable.calls.length, 1);
});

test('fehlendes Airtable-Token: klare Meldung, keine Anfrage', async () => {
  const t = setup({ AIRTABLE_TOKEN: '' });
  for (const path of [...PAGE_PATHS, LEAD_PATH]) {
    const response = await t.get(path);
    assert.equal(response.status, 503, path);
    assert.equal(((await response.json()) as any).source.code, 'not_configured');
  }
  assert.equal(t.airtable.calls.length, 0);
});

test('#233: Quell-Läufe für die Kosten nicht lesbar: Kampagnen-Seite und Lead-Historie laden trotzdem, Kosten ohne Wert', async () => {
  const t = setup();
  const inner = t.airtable.fetchImpl;
  // Nur die Abfrage der Kosten scheitert (sie fragt nach „Provider“, die Seite „Scraping“ nicht).
  t.use((async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { fields?: string[] };
    if (String(input).includes(TABLES.runs) && body.fields?.[0] === 'Provider') {
      return new Response(JSON.stringify({ error: { type: 'SERVER_ERROR' } }), { status: 500 });
    }
    return inner(input, init);
  }) as typeof fetch);
  const page = await t.get('/api/campaigns');
  assert.equal(page.status, 200);
  const body = (await page.json()) as any;
  assert.equal(body.campaigns[0].costs.leads.theirstackCredits, null);
  assert.equal(body.costRunsReadable, false);
  const ts = body.budget.items.find((i: any) => i.provider === 'theirstack');
  assert.equal(ts.used, null);
  const lead = await t.get(LEAD_PATH);
  assert.equal(lead.status, 200);
});

test('#233: Netzfehler bei den Kosten-Läufen (kein Airtable-Fehler) hält die Seite nicht auf', async () => {
  const t = setup();
  const inner = t.airtable.fetchImpl;
  t.use((async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { fields?: string[] };
    if (String(input).includes(TABLES.runs) && body.fields?.[0] === 'Provider') throw new TypeError('network down');
    return inner(input, init);
  }) as typeof fetch);
  const page = await t.get('/api/campaigns');
  assert.equal(page.status, 200);
  assert.equal(((await page.json()) as any).costRunsReadable, false);
});

// ---- Zahl der offenen Vorschläge für die Übersicht (#284) ----

const OPEN_PATH = '/api/jobgroups/open';
const openCalls = (t: ReturnType<typeof setup>) => t.airtable.calls.filter((c) => c.table === TABLES.proposals);

test('offene Vorschläge: eine lesende Anfrage, nur das Feld Status, Zahl wie auf der Seite „Berufsgruppen“', async () => {
  const t = setup();
  const response = await t.get(OPEN_PATH);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, open: 2, capped: false, at: START.toISOString(), stale: false });
  // Genau eine Anfrage, ohne den Grundstand der Übersicht: Die Adresse hängt nicht an /api/summary.
  assert.deepEqual(t.tables(), [TABLES.proposals]);
  const [call] = t.airtable.calls;
  assert.equal(call.method, 'POST'); // listRecords: lesen
  assert.deepEqual(call.body.fields, ['Status']);
  assert.equal(call.body.filterByFormula, "{Status}='vorgeschlagen'");
  assert.equal(call.authorization, 'Bearer test-token-kein-echter');
  assert.equal((await t.body('/api/jobgroups')).openCount, 2);
});

test('offene Vorschläge: ohne Anmeldung keine Zahl, andere Methoden abgelehnt, ohne Token keine Anfrage', async () => {
  const t = setup();
  assert.equal((await t.get(OPEN_PATH, {}, false)).status, 403);
  assert.equal((await t.get(OPEN_PATH, { method: 'POST' })).status, 405);
  assert.equal(t.airtable.calls.length, 0);
  const none = setup({ AIRTABLE_TOKEN: '' });
  const response = await none.get(OPEN_PATH);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, code: 'not_configured' });
  assert.equal(none.airtable.calls.length, 0);
});

test('offene Vorschläge: höchstens alle 3 Stunden eine Anfrage, auch wenn die Übersicht jede Minute lädt', async () => {
  const t = setup();
  await t.get(OPEN_PATH);
  for (let minute = 1; minute < 180; minute += 1) {
    t.advance(60);
    await t.get('/api/summary');
    assert.equal(((await t.body(OPEN_PATH)).at), START.toISOString());
  }
  assert.equal(openCalls(t).length, 1);
  t.advance(60); // 3 Stunden nach dem ersten Lesen
  assert.equal((await t.body(OPEN_PATH)).at, new Date(START.getTime() + 3 * 60 * 60_000).toISOString());
  assert.equal(openCalls(t).length, 2);
});

test('offene Vorschläge: ohne Vorschläge 0, über 100 als Untergrenze gemeldet', async () => {
  const empty = setup({}, (data) => { data[TABLES.proposals] = [[]]; });
  assert.deepEqual([(await empty.body(OPEN_PATH)).open, (await empty.body(OPEN_PATH)).capped], [0, false]);
  resetStateForTests(); // der Zwischenspeicher gilt je Worker-Instanz, nicht je Nachbau
  const rows = (n: number) => Array.from({ length: 3 }, (_, i) => ({ id: `recTESTOFFEN${n}${i}00`, fields: { Status: 'vorgeschlagen' } }));
  const many = setup({}, (data) => { data[TABLES.proposals] = [rows(1), rows(2)]; });
  const body = await many.body(OPEN_PATH);
  assert.deepEqual([body.open, body.capped], [3, true]); // nur die erste Seite wird gelesen
  assert.equal(openCalls(many).length, 1);
});

test('offene Vorschläge: die Seite „Berufsgruppen“ liefert die Zahl ohne weitere Anfrage', async () => {
  const t = setup();
  await t.get('/api/jobgroups');
  const before = t.airtable.calls.length;
  assert.deepEqual(await t.body(OPEN_PATH), { ok: true, open: 2, capped: false, at: START.toISOString(), stale: false });
  assert.equal(t.airtable.calls.length, before);
});

test('offene Vorschläge: nach einem Fehler 3 Stunden keine neue Anfrage; ein älterer Stand bleibt und heißt veraltet', async () => {
  const t = setup();
  t.airtable.failWith = 500;
  const failed = await t.get(OPEN_PATH);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { ok: false, code: 'error' });
  t.airtable.failWith = null;
  t.advance(3 * 60 * 60 - 60);
  const waiting = await t.get(OPEN_PATH);
  assert.equal(waiting.status, 503);
  assert.deepEqual(await waiting.json(), { ok: false, code: 'backoff' });
  assert.equal(openCalls(t).length, 1);
  // Der Fehler hier hält die Übersicht nicht auf.
  assert.equal((await t.get('/api/summary')).status, 200);
  t.advance(60);
  assert.equal((await t.body(OPEN_PATH)).open, 2);
  const readAt = new Date(START.getTime() + 3 * 60 * 60_000).toISOString();

  // Mit einem älteren Stand: Ein Fehler beim nächsten Lesen lässt die Zahl stehen und meldet sie als veraltet.
  t.advance(3 * 60 * 60);
  t.airtable.failWith = 403;
  assert.deepEqual(await t.body(OPEN_PATH), { ok: true, open: 2, capped: false, at: readAt, stale: true });
  assert.equal(openCalls(t).length, 3);
  assert.equal((await t.body(OPEN_PATH)).stale, true);
  assert.equal(openCalls(t).length, 3);
});

test('offene Vorschläge: ein 429 sperrt auch die Übersicht 35 Sekunden; während einer Pause wird nicht gelesen', async () => {
  const t = setup();
  await t.get('/api/summary');
  t.advance(61);
  t.airtable.failWith = 429;
  const limited = await t.get(OPEN_PATH);
  assert.equal(limited.status, 502);
  assert.deepEqual(await limited.json(), { ok: false, code: 'rate_limit' });
  const after = t.airtable.calls.length;
  t.airtable.failWith = null;
  const summary = await t.body('/api/summary');
  assert.deepEqual(summary.source, { ok: false, stale: true, code: 'rate_limit', status: 429 });
  assert.equal(t.airtable.calls.length, after);

  // Umgekehrt: Läuft eine Pause der Übersicht, fragt die Zahl Airtable nicht.
  resetStateForTests();
  const other = setup();
  other.airtable.failWith = 429;
  assert.equal((await other.get('/api/summary')).status, 502);
  other.airtable.failWith = null;
  const paused = await other.get(OPEN_PATH);
  assert.equal(paused.status, 503);
  assert.equal(openCalls(other).length, 0);
});

test('offene Vorschläge: die Antwort enthält nur Zahl und Zeit, keine Inhalte der Vorschläge', async () => {
  const t = setup();
  const text = await (await t.get(OPEN_PATH)).text();
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['at', 'capped', 'ok', 'open', 'stale']);
  for (const marker of [...SECRET_MARKERS, ...CONTENT_MARKERS, 'TEST Vorschlag', 'TEST Notiz']) assert.ok(!text.includes(marker), marker);
});

// ---- Offene Punkte der Merge-Notiz zu PR #300 (#222) ----

test('Kampagnen über der Seitengrenze: ist auch die Abfrage der wählbaren Kampagnen gekürzt, wird das gemeldet', async () => {
  const t = setup({}, manyCampaigns(350));
  const inner = t.airtable.fetchImpl;
  // Die Abfrage der wählbaren Kampagnen liefert auf jeder Seite eine Fortsetzung: Sie stößt an ihre Seitengrenze.
  t.use((async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const dialable = new URL(String(input)).pathname.split('/')[3] === TABLES.campaigns && String(body.filterByFormula ?? '').includes("{Status}='Aktiv'");
    return dialable ? new Response(JSON.stringify({ records: [], offset: 'weiter' }), { status: 200 }) : inner(input, init);
  }) as typeof fetch);
  const body = await t.body('/api/summary');
  assert.deepEqual(body.truncated, ['Kampagnen', 'Kampagnen (wählbar)']);
});

test('Grundstand: wer sich an einen laufenden Abruf hängt, verlängert die Frische des Zwischenspeichers nicht', async () => {
  const airtable = mockAirtable(START);
  const { env } = makeEnv();
  let nowMs = START.getTime();
  let release: () => void = () => {};
  let held = false;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // Die erste Anfrage des ersten Abrufs wartet, bis der Test sie freigibt.
    if (!held) { held = true; await new Promise<void>((resolve) => { release = resolve; }); }
    return airtable.fetchImpl(input, init);
  }) as typeof fetch;
  const logs: string[] = [];
  const original = console.log;
  console.log = (line: unknown) => { logs.push(String(line)); };
  try {
    const get = () => handle(new Request('https://dashboard.example.com/api/summary', { headers: { 'Cf-Access-Jwt-Assertion': token } }), env,
      { now: () => new Date(nowMs), fetchImpl, sleep: async () => {}, keyResolver: keys.resolver });
    const first = get(); // beginnt um 09:00:00
    await until(() => held);
    nowMs += 15_000;
    const second = get(); // hängt sich um 09:00:15 an
    await pause(25);
    release();
    assert.deepEqual([(await first).status, (await second).status], [200, 200]);
    const reads = airtable.calls.length;
    assert.equal(logs.filter((line) => line.includes('airtable_refresh')).length, 1); // eine Zeile, nicht eine zweite mit requests: 0
    // 61 Sekunden nach dem Beginn des Abrufs ist der Stand alt, auch wenn die zweite Anfrage erst 46 Sekunden her ist.
    nowMs = START.getTime() + 61_000;
    await get();
    assert.ok(airtable.calls.length > reads, 'nach Ablauf der 60 Sekunden wird neu gelesen');
  } finally {
    console.log = original;
  }
});

test('Grundstand: eine Pause, die während des Wartens begann und endete, wird danach nicht mehr gemeldet', async () => {
  const airtable = mockAirtable(START);
  const { env } = makeEnv();
  let nowMs = START.getTime();
  let hang = true;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (hang) { hang = false; return new Promise<Response>(() => {}); } // der erste Abruf des Grundstands hängt
    return airtable.fetchImpl(input, init);
  }) as typeof fetch;
  const deps = { now: () => new Date(nowMs), fetchImpl, sleep: async () => {}, keyResolver: keys.resolver, inflightWaitMs: 150 };
  const get = (path: string) => handle(new Request(`https://dashboard.example.com${path}`, { headers: { 'Cf-Access-Jwt-Assertion': token } }), env, deps);
  void get('/api/summary'); // bleibt für immer unterwegs
  await until(() => !hang);
  const waiting = get('/api/summary'); // wartet auf den hängenden Abruf
  await pause(20);
  // Während des Wartens setzt ein 429 der Auswahl eine Pause ...
  airtable.failWith = 429;
  assert.equal(((await (await get('/api/control/options')).json()) as any).code, 'rate_limit');
  airtable.failWith = null;
  // ... und sie läuft ab, bevor die Wartezeit endet.
  nowMs += 10 * 60_000;
  const body = (await (await waiting).json()) as any;
  assert.equal(body.source.ok, true, JSON.stringify(body.source));
});

// ---- Sperre nach einem Fehler zählt ab der Antwort (#221), auch auf den Seiten ----

/** Eine Tabelle antwortet erst nach 20 Sekunden mit 429; alles andere kommt aus dem Nachbau. */
function slow429(table: string) {
  const airtable = mockAirtable(START);
  const { env } = makeEnv();
  const state = { nowMs: START.getTime(), fail: true };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (state.fail && new URL(String(input)).pathname.split('/')[3] === table) {
      state.nowMs += 20_000;
      return new Response('{}', { status: 429 });
    }
    return airtable.fetchImpl(input, init);
  }) as typeof fetch;
  const deps = { now: () => new Date(state.nowMs), fetchImpl, sleep: async () => {}, keyResolver: keys.resolver };
  const get = (path: string) => handle(new Request(`https://dashboard.example.com${path}`, { headers: { 'Cf-Access-Jwt-Assertion': token } }), env, deps);
  const count = (id: string) => airtable.calls.filter((c) => c.table === id).length;
  return { state, get, count };
}

test('Seite: die Sperre nach einem 429 zählt ab der Antwort, nicht ab dem Beginn der Anfrage', async () => {
  const t = slow429(TABLES.runs);
  assert.equal((await t.get('/api/summary')).status, 200); // Grundstand liegt im Zwischenspeicher
  const first = (await (await t.get('/api/scraping')).json()) as any; // 429 nach 20 Sekunden
  assert.equal(first.source.code, 'rate_limit');
  t.state.fail = false;
  // 30 Sekunden nach der Antwort (50 nach dem Beginn) sperrt Airtable noch: keine neue Anfrage.
  t.state.nowMs = START.getTime() + 20_000 + 30_000;
  assert.equal(((await (await t.get('/api/scraping')).json()) as any).source.code, 'rate_limit');
  assert.equal(t.count(TABLES.runs), 0);
  // 36 Sekunden nach der Antwort ist die Sperre vorbei.
  t.state.nowMs = START.getTime() + 20_000 + 36_000;
  assert.equal(((await (await t.get('/api/scraping')).json()) as any).source.ok, true);
  assert.ok(t.count(TABLES.runs) > 0);
});

test('offene Vorschläge: ein 429 sperrt die Base ab der Antwort, nicht ab dem Beginn der Anfrage', async () => {
  const t = slow429(TABLES.proposals);
  assert.equal((await t.get('/api/summary')).status, 200);
  assert.equal((await t.get('/api/jobgroups/open')).status, 502); // 429 nach 20 Sekunden
  t.state.fail = false;
  // 30 Sekunden nach der Antwort gilt die Sperre der Base noch: Auch die Seite „Scraping“ liest nichts.
  t.state.nowMs = START.getTime() + 20_000 + 30_000;
  assert.equal(((await (await t.get('/api/scraping')).json()) as any).source.code, 'rate_limit');
  assert.equal(t.count(TABLES.runs), 0);
});
