// Leads in Prüfung freigeben und ablehnen (#288, Schritt 2). Alle Daten fiktiv.
import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';

import { resetPacingForTests, TABLES } from '../src/airtable.ts';
import { parseControl } from '../src/control.ts';
import { handle, resetStateForTests } from '../src/index.ts';
import { COMPANIES_TABLE } from '../src/review.ts';
import { makeEnv, makeKeys, type Keys } from './helpers.ts';

const NOW = new Date('2026-12-22T10:00:00.000Z');
const ORIGIN = 'https://dashboard.example.com';
const LEAD = 'recTESTLEAD000001';
const COMPANY = 'recTESTFIRMA00001';
const CHECKED = '2026-12-22T06:00:00.000Z';
const REASONS = ['company_match_needs_review', 'large_legal_form_unknown_size'];
const PHONE = '+4930123456789';

let keys: Keys;
let tokens: Record<string, string>;
before(async () => {
  keys = await makeKeys();
  tokens = { denis: await keys.sign(), adel: await keys.sign({ email: 'adel@example.com' }), fremd: await keys.sign({ email: 'fremd@example.com' }) };
});
beforeEach(() => { resetStateForTests(); resetPacingForTests(); });

type Fields = Record<string, unknown>;
type Call = { method: string; path: string; body: any; auth: string | null };
interface Over {
  lead?: Fields;
  company?: Fields | null;
  /** Läuft vor der n-ten Anfrage dieser Art (ab 1), mit dem gespeicherten Lead. */
  before?: (kind: 'getLead' | 'getCompany' | 'patch' | 'log', n: number, lead: Fields, company: Fields) => void;
  /** Antwort statt der üblichen; 'timeout' = Netzfehler, 'late' = gespeichert, aber die Antwort kommt nicht an. */
  fail?: (kind: 'getLead' | 'getCompany' | 'patch' | 'log', n: number) => number | 'timeout' | 'late' | undefined;
}

function world(over: Over = {}) {
  const calls: Call[] = [];
  const slept: number[] = [];
  const count: Record<string, number> = {};
  const lead: Fields = {
    Firma: 'TEST Musterbau GmbH', Status: 'new', Telefon: PHONE, 'E-Mail': 'kontakt@example.com',
    'Eligibility Status': 'needs_review', 'Eligibility Gründe': REASONS.join('\n'), 'Geprüft am': CHECKED, 'Firma (Datensatz)': [COMPANY], ...over.lead,
  };
  const company = over.company === undefined ? {} : over.company;
  // Wie Airtable: Leere Felder und Häkchen ohne Haken fehlen in der Antwort.
  const shown = () => ({ id: LEAD, fields: Object.fromEntries(Object.entries(lead).filter(([, v]) => v !== null && v !== false && v !== '')) });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.split('/').slice(3).join('/');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body, auth: new Headers(init?.headers).get('authorization') });
    const kind = method === 'PATCH' ? 'patch' : path === TABLES.errors ? 'log' : path.startsWith(COMPANIES_TABLE) ? 'getCompany' : 'getLead';
    count[kind] = (count[kind] ?? 0) + 1;
    over.before?.(kind, count[kind], lead, company ?? {});
    const failure = over.fail?.(kind, count[kind]);
    if (failure === 'timeout') throw new Error('timeout');
    if (typeof failure === 'number') return new Response('{}', { status: failure });
    if (kind === 'getCompany') return company && path === `${COMPANIES_TABLE}/${COMPANY}` ? new Response(JSON.stringify({ id: COMPANY, fields: company })) : new Response('{}', { status: 404 });
    if (kind === 'log') return new Response(JSON.stringify({ records: [{ id: 'recLOG' }] }));
    if (kind === 'patch') {
      assert.equal(path, TABLES.leads);
      assert.equal(body.records.length, 1);
      Object.assign(lead, body.records[0].fields);
      if (failure === 'late') throw new Error('timeout');
      return new Response(JSON.stringify({ records: [shown()] }));
    }
    return path === `${TABLES.leads}/${LEAD}` ? new Response(JSON.stringify(shown())) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  const { env } = makeEnv({ AIRTABLE_WRITE_TOKEN: 'write-token-kein-echter' });
  const deps = { now: () => NOW, fetchImpl, keyResolver: keys.resolver, sleep: async (ms: number) => { slept.push(ms); } };
  const post = (body: unknown, { who = 'denis', headers = {}, envOver = {} }: { who?: string; headers?: Record<string, string>; envOver?: Fields } = {}) => handle(
    new Request(`${ORIGIN}/api/control`, {
      method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': tokens[who], Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), { ...env, ...envOver }, deps,
  );
  return {
    calls, lead, slept, post,
    patches: () => calls.filter((c) => c.method === 'PATCH').map((c) => c.body.records[0].fields as Fields),
    logs: () => calls.filter((c) => c.path === TABLES.errors).map((c) => c.body.records[0].fields as Fields),
  };
}

const approve = (over: Fields = {}) => ({ action: 'review', id: LEAD, value: 'freigegeben', seen: { reasons: REASONS, checkedAt: CHECKED }, confirm: true, ...over });
const reject = (over: Fields = {}) => approve({ value: 'abgelehnt', ...over });
const answer = async (response: Response) => ({ status: response.status, body: await response.json() as any });

test('Rumpf: ohne Bestätigung, mit fremder ID, fremdem Wert oder ohne gesehenen Stand abgelehnt', () => {
  assert.equal(parseControl(approve({ confirm: false })), 'confirm_missing');
  assert.equal(parseControl(approve({ id: '../Config' })), 'bad_id');
  assert.equal(parseControl(approve({ value: 'eligible' })), 'bad_value');
  for (const seen of [undefined, null, 'x', {}, { reasons: 'x', checkedAt: null }, { reasons: [1], checkedAt: null }, { reasons: [] }, { reasons: [], checkedAt: 'gestern' }]) {
    assert.equal(parseControl(approve({ seen })), 'bad_seen', JSON.stringify(seen));
  }
  assert.deepEqual(parseControl(approve({ mehr: 1 })), { action: 'review', id: LEAD, value: 'freigegeben', seen: { reasons: REASONS, checkedAt: CHECKED } });
});

test('Freigeben setzt Entscheidung, eligible und Wählbar, nennt die Person am Lead und protokolliert zuerst', async () => {
  const w = world({ lead: { 'Prüfung Notiz': 'TEST alte Notiz', Testdaten: true } });
  const { status, body } = await answer(await w.post(approve(), { who: 'adel' }));
  assert.deepEqual([status, body], [200, { ok: true, changed: true, action: 'review', old: '', new: 'freigegeben', logged: true }]);
  assert.deepEqual(w.patches(), [{
    'Prüfung Entscheidung': 'freigegeben', 'Eligibility Status': 'eligible', Wählbar: true,
    'Prüfung Voice Control': '2026-12-22T10:00:00.000Z: freigegeben (adel@example.com)',
  }]);
  const [log] = w.logs();
  assert.equal(w.logs().length, 1);
  assert.equal(log.Kurztext, `Voice Control: Leads.Prüfung Entscheidung (${LEAD}) "" → "freigegeben"`);
  assert.deepEqual([log['Lead-ID'], log.Stufe, log.Erledigt, log.Testdaten], [LEAD, 'info', true, true]);
  assert.deepEqual(JSON.parse(String(log.Meldung)), { wer: 'adel@example.com', wann: NOW.toISOString(), was: `Leads.Prüfung Entscheidung (${LEAD})`, alt: '', neu: 'freigegeben', gruende: REASONS });
  assert.ok(!JSON.stringify(w.logs()).includes('Musterbau') && !JSON.stringify(w.logs()).includes(PHONE));
  const order = w.calls.map((c) => (c.path === TABLES.errors ? 'log' : c.method));
  assert.deepEqual(order, ['GET', 'GET', 'log', 'GET', 'GET', 'PATCH', 'GET']); // Firma vor dem Protokoll, davor und nach dem Schreiben
  assert.ok(w.calls.every((c) => c.auth === 'Bearer write-token-kein-echter'));
  assert.deepEqual(w.slept, [350, 350, 350, 350, 350, 350]); // gemeinsamer Takt, unter fünf Anfragen je Sekunde
});

test('Ablehnen setzt die Entscheidung und Wählbar aus, nie an', async () => {
  const w = world({ lead: { Wählbar: true } });
  assert.equal((await w.post(reject())).status, 200);
  assert.deepEqual(w.patches(), [{ 'Prüfung Entscheidung': 'abgelehnt', Wählbar: false, 'Prüfung Voice Control': '2026-12-22T10:00:00.000Z: abgelehnt (denis@example.com)' }]);
  assert.equal(w.logs().length, 1);
});

test('gesperrte, erledigte oder nicht mehr offene Leads werden nicht freigegeben; nichts wird geschrieben', async () => {
  const cases: [Over, string][] = [
    [{ lead: { DNC: true } }, 'review_dnc'],
    [{ lead: { Status: 'dnc' } }, 'review_dnc'],
    [{ company: { DNC: true } }, 'review_dnc'],
    [{ lead: { 'Eligibility Status': 'blocked' } }, 'review_blocked'],
    [{ lead: { 'Eligibility Status': 'blocked', 'Eligibility Gründe': 'review_rejected' } }, 'review_blocked'],
    [{ lead: { Status: 'closed_lost' } }, 'review_settled'],
    [{ lead: { 'Eligibility Status': 'eligible' } }, 'review_not_open'],
    [{ lead: { 'Eligibility Status': null } }, 'review_not_open'],
    [{ lead: { 'Prüfung Entscheidung': 'abgelehnt' } }, 'review_decided'],
    [{ lead: { 'Eligibility Gründe': `${REASONS.join('\n')}\nad_age_unknown` } }, 'review_changed'],
    [{ lead: { 'Geprüft am': '2026-12-22T09:59:00.000Z' } }, 'review_changed'],
    [{ lead: { 'Firma (Datensatz)': null } }, 'review_company_unclear'],
    [{ company: null }, 'review_company_unclear'],
  ];
  for (const [over, code] of cases) {
    const w = world(over);
    assert.deepEqual(await answer(await w.post(approve())), { status: 409, body: { ok: false, code } }, JSON.stringify(over));
    assert.deepEqual([w.patches().length, w.logs().length], [0, 0], code);
  }
});

test('Ablehnen geht nur bei needs_review', async () => {
  const w = world({ lead: { 'Eligibility Status': 'eligible', 'Prüfung Entscheidung': 'freigegeben', Wählbar: true } });
  assert.deepEqual(await answer(await w.post(reject())), { status: 409, body: { ok: false, code: 'review_not_open' } });
  assert.equal(w.patches().length, 0);
});

test('zweiter Klick auf dieselbe Entscheidung ändert nichts', async () => {
  for (const body of [approve(), reject()]) {
    const w = world();
    assert.equal((await w.post(body)).status, 200);
    const before = w.calls.length;
    const second = await answer(await w.post(body));
    assert.deepEqual([second.status, second.body.changed], [200, false]);
    assert.equal(w.calls.length, before + 1); // nur gelesen
  }
});

test('kommt eine Sperre zwischen Prüfung und Schreiben, wird nichts geschrieben und das Protokoll richtiggestellt', async () => {
  const w = world({ before: (kind, n, lead) => { if (kind === 'getLead' && n === 2) lead.DNC = true; } });
  assert.deepEqual(await answer(await w.post(approve())), { status: 409, body: { ok: false, code: 'review_dnc' } });
  assert.equal(w.patches().length, 0);
  assert.match(String(w.logs()[1].Kurztext), /nicht ausgeführt/);
});

test('kommt dieselbe Entscheidung zwischen Prüfung und Schreiben an, gilt sie als unverändert', async () => {
  const w = world({ before: (kind, n, lead) => { if (kind === 'getLead' && n === 2) Object.assign(lead, { 'Prüfung Entscheidung': 'freigegeben', 'Eligibility Status': 'eligible', Wählbar: true }); } });
  const { status, body } = await answer(await w.post(approve()));
  assert.deepEqual([status, body.changed], [200, false]);
  assert.equal(w.patches().length, 0);
  assert.match(String(w.logs()[1].Kurztext), /nicht ausgeführt/);
});

test('Sperre oder neuer Lauf genau vor dem Schreiben: Freigabe zurück; eine Sperre wird nie wieder zur Freigabe angeboten', async () => {
  // Dritter Wert: `grund` im Fehler-Log
  const changes: [Fields, string, string][] = [
    [{ DNC: true }, 'blocked', 'review_dnc'],
    [{ Status: 'dnc' }, 'blocked', 'review_dnc'],
    [{ Status: 'paid' }, 'blocked', 'review_settled'],
    [{ 'Eligibility Status': 'blocked', 'Eligibility Gründe': 'dnc' }, 'blocked', 'review_changed'],
    [{ 'Eligibility Gründe': `${REASONS[0]}\nad_age_unknown` }, 'blocked', 'review_changed'],
    [{ 'Firma (Datensatz)': ['recTESTFIRMA00002'] }, 'needs_review', 'review_changed'],
    [{ 'Geprüft am': NOW.toISOString() }, 'needs_review', 'review_changed'],
  ];
  for (const [change, status, grund] of changes) {
    const w = world({ before: (kind, n, lead) => { if (kind === 'patch' && n === 1) Object.assign(lead, change); } });
    assert.deepEqual(await answer(await w.post(approve())), { status: 409, body: { ok: false, code: 'review_taken_back' } }, JSON.stringify(change));
    assert.deepEqual([w.lead['Prüfung Entscheidung'], w.lead['Eligibility Status'], w.lead.Wählbar], [null, status, false], JSON.stringify(change));
    if ('Eligibility Gründe' in change) assert.equal(w.lead['Eligibility Gründe'], change['Eligibility Gründe']);
    assert.match(String(w.logs()[1].Kurztext), /Freigabe zurückgenommen/);
    assert.equal(JSON.parse(String(w.logs()[1].Meldung)).grund, grund, JSON.stringify(change));
    assert.equal(w.lead['Prüfung Voice Control'], '2026-12-22T10:00:00.000Z: Freigabe zurückgenommen (denis@example.com)');
    if (status === 'blocked') assert.equal((await w.post(approve({ seen: { reasons: String(w.lead['Eligibility Gründe']).split('\n'), checkedAt: CHECKED } }))).status, 409);
  }
});

test('die Rücknahme lässt stehen, was inzwischen jemand anders geschrieben hat', async () => {
  const w = world({ before: (kind, n, lead) => {
    if (kind === 'patch' && n === 1) lead.DNC = true;
    if (kind === 'getLead' && n === 3) Object.assign(lead, { 'Prüfung Entscheidung': 'abgelehnt', 'Eligibility Status': 'blocked', 'Prüfung Voice Control': 'TEST andere Entscheidung' });
  } });
  assert.equal((await answer(await w.post(approve()))).body.code, 'review_taken_back');
  assert.deepEqual([w.lead['Prüfung Entscheidung'], w.lead['Eligibility Status'], w.lead.Wählbar], ['abgelehnt', 'blocked', false]);
  assert.equal(w.lead['Prüfung Voice Control'], 'TEST andere Entscheidung');
});

test('„Prüfung Notiz“ gehört den Menschen: Eine Zeile, die zu irgendeinem Zeitpunkt dazukommt, bleibt stehen', async () => {
  let seen = 0;
  for (const body of [approve(), reject()]) for (const revert of [false, true]) {
    for (const [kind, n] of [['getLead', 1], ['getCompany', 1], ['log', 1], ['getCompany', 2], ['getLead', 2], ['patch', 1], ['getCompany', 3], ['getLead', 3], ['patch', 2], ['log', 2]] as const) {
      let added = false;
      const w = world({ lead: { 'Prüfung Notiz': 'TEST alt' }, before: (k, c, lead) => {
        if (k === kind && c === n) { added = true; lead['Prüfung Notiz'] = `TEST neu\n${String(lead['Prüfung Notiz'])}`; }
        if (revert && k === 'patch' && c === 1) lead.DNC = true;
      } });
      await w.post(body);
      assert.equal(w.lead['Prüfung Notiz'], added ? 'TEST neu\nTEST alt' : 'TEST alt', `${body.value} ${kind} ${n}`);
      assert.ok(w.patches().every((p) => !('Prüfung Notiz' in p)));
      if (added) seen += 1;
    }
  }
  assert.ok(seen >= 20, String(seen));
});

test('DNC an der Firma während der Freigabe: vor dem Schreiben nichts geändert, danach zurückgenommen', async () => {
  const early = world({ before: (kind, n, _lead, company) => { if (kind === 'getCompany' && n === 2) company.DNC = true; } });
  assert.deepEqual(await answer(await early.post(approve())), { status: 409, body: { ok: false, code: 'review_dnc' } });
  assert.equal(early.patches().length, 0);
  const late = world({ before: (kind, n, _lead, company) => { if (kind === 'getCompany' && n === 3) company.DNC = true; } });
  assert.deepEqual(await answer(await late.post(approve())), { status: 409, body: { ok: false, code: 'review_taken_back' } });
  assert.equal(late.lead.Wählbar, false);
  assert.equal(JSON.parse(String(late.logs()[1].Meldung)).grund, 'review_dnc');
  const unreadable = world({ fail: (kind, n) => (kind === 'getCompany' && n === 3 ? 500 : undefined) });
  assert.equal((await answer(await unreadable.post(approve()))).body.code, 'review_taken_back');
  assert.equal(unreadable.lead.Wählbar, false);
  assert.equal(JSON.parse(String(unreadable.logs()[1].Meldung)).grund, 'review_company_unclear');
});

test('ist der Lead bei der Rücknahme nicht lesbar, ist nur Wählbar aus: „unklar“ statt „zurückgenommen“', async () => {
  const w = world({
    before: (kind, n, _lead, company) => { if (kind === 'getCompany' && n === 3) company.DNC = true; },
    fail: (kind, n) => (kind === 'getLead' && n === 3 ? 500 : undefined),
  });
  assert.deepEqual(await answer(await w.post(approve())), { status: 502, body: { ok: false, code: 'change_unclear' } });
  assert.deepEqual(w.patches()[1], { Wählbar: false });
  // Entscheidung und Status stehen noch am Lead: Das Fehler-Log darf die Freigabe nicht als zurückgenommen führen.
  assert.deepEqual([w.lead['Prüfung Entscheidung'], w.lead['Eligibility Status'], w.lead.Wählbar], ['freigegeben', 'eligible', false]);
  const log = w.logs()[1];
  assert.match(String(log.Kurztext), /nur Wählbar ausgeschaltet, bitte prüfen/);
  assert.equal(JSON.parse(String(log.Meldung)).zurueckgenommen, false);
});

test('scheitert die Rücknahme, sagt die Antwort das eigens', async () => {
  const w = world({ before: (kind, n, lead) => { if (kind === 'patch' && n === 1) lead.DNC = true; }, fail: (kind, n) => (kind === 'patch' && n === 2 ? 500 : undefined) });
  assert.deepEqual(await answer(await w.post(approve())), { status: 502, body: { ok: false, code: 'review_revert_failed' } });
  assert.match(String(w.logs()[1].Kurztext), /bitte prüfen/);
});

test('ohne Eintrag im Fehler-Log wird nichts geschrieben', async () => {
  for (const failure of [422, 'timeout'] as const) {
    const w = world({ fail: (kind, n) => (kind === 'log' && n === 1 ? failure : undefined) });
    assert.deepEqual(await answer(await w.post(approve())), { status: 502, body: { ok: false, code: 'log_failed_not_changed' } });
    assert.equal(w.patches().length, 0);
    assert.equal(w.logs().length, failure === 'timeout' ? 2 : 1);
  }
});

test('Fehler beim Lesen: nichts geschrieben', async () => {
  for (const [kind, status, code, http] of [['getLead', 404, 'record_not_found', 404], ['getLead', 429, 'rate_limit', 502], ['getCompany', 403, 'auth', 502], ['getCompany', 500, 'airtable_error', 502]] as const) {
    const w = world({ fail: (k) => (k === kind ? status : undefined) });
    assert.deepEqual(await answer(await w.post(approve())), { status: http, body: { ok: false, code } });
    assert.deepEqual([w.patches().length, w.logs().length], [0, 0]);
  }
});

test('Fehler beim Schreiben: Code des Fehlers und zweiter Eintrag „nicht ausgeführt“', async () => {
  const w = world({ fail: (kind) => (kind === 'patch' ? 403 : undefined) });
  assert.deepEqual(await answer(await w.post(approve())), { status: 502, body: { ok: false, code: 'auth' } });
  assert.equal(JSON.parse(String(w.logs()[1].Meldung)).ausgefuehrt, false);
  const stale = world({ fail: (kind, n) => (kind === 'patch' || (kind === 'log' && n === 2) ? 500 : undefined) });
  assert.equal((await answer(await stale.post(approve()))).body.code, 'not_changed_log_stale');
});

test('Zeitüberschreitung beim Schreiben: neu lesen; angekommen = gespeichert, unlesbar = Freigabe zurück', async () => {
  for (const body of [approve(), reject()]) {
    const late = world({ fail: (kind) => (kind === 'patch' ? 'late' : undefined) });
    assert.equal((await answer(await late.post(body))).body.changed, true);
  }
  const lostReject = world({ fail: (kind) => (kind === 'patch' ? 'timeout' : undefined) });
  assert.deepEqual(await answer(await lostReject.post(reject())), { status: 502, body: { ok: false, code: 'airtable_error' } });
  // Eine Freigabe, die beim Nachlesen fehlt, kann noch ankommen: Wählbar aus und „unklar“, nie „nicht gespeichert“.
  const lost = world({ fail: (kind, n) => (kind === 'patch' && n === 1 ? 'timeout' : undefined) });
  assert.deepEqual(await answer(await lost.post(approve())), { status: 502, body: { ok: false, code: 'change_unclear' } });
  assert.equal(lost.patches()[1].Wählbar, false);
  assert.match(String(lost.logs()[1].Kurztext), /Ausführung unklar/);
  // Scheitert auch die Rücknahme, verlangt die Antwort sofortiges Nachsehen; mit und ohne lesbaren Lead.
  for (const readable of [true, false]) {
    const stuck = world({ fail: (kind, n) => (kind === 'patch' ? 'timeout' : !readable && kind === 'getLead' && n >= 3 ? 500 : undefined) });
    assert.deepEqual(await answer(await stuck.post(approve())), { status: 502, body: { ok: false, code: 'review_revert_failed' } });
  }
  const unclear = world({ fail: (kind, n) => (kind === 'patch' && n === 1 ? 'late' : kind === 'getLead' && n >= 3 ? 500 : undefined) });
  assert.deepEqual(await answer(await unclear.post(approve())), { status: 502, body: { ok: false, code: 'change_unclear' } });
  assert.equal(unclear.lead.Wählbar, false);
  assert.deepEqual(unclear.patches()[1], { Wählbar: false }); // Stand unbekannt: nichts anderes anfassen
  assert.match(String(unclear.logs()[1].Kurztext), /Ausführung unklar/);
});

test('steht noch eine alte Freigabe am Lead, wird nichts geschrieben; eine frische hält die neue nicht auf', async () => {
  const decided = (at: string | null): Fields => ({ 'Prüfung Entscheidung': 'freigegeben', 'Prüfung am': at });
  for (const at of ['2026-12-20T08:00:00.000Z', CHECKED, null]) {
    const old = world({ lead: decided(at) });
    assert.deepEqual(await answer(await old.post(approve())), { status: 409, body: { ok: false, code: 'review_old_approval' } }, String(at));
    assert.deepEqual([old.patches().length, old.logs().length], [0, 0]);
    assert.equal((await old.post(reject())).status, 200); // Ablehnen geht weiter
  }
  // Kommt sie erst zwischen Prüfung und Schreiben: ebenso
  const late = world({ before: (kind, n, lead) => { if (kind === 'getLead' && n === 2) Object.assign(lead, decided('2026-12-20T08:00:00.000Z')); } });
  assert.equal((await answer(await late.post(approve()))).body.code, 'review_old_approval');
  assert.equal(late.patches().length, 0);
  const fresh = world({ lead: decided('2026-12-22T08:00:00.000Z') });
  assert.equal((await fresh.post(approve())).status, 200);
  assert.equal(fresh.patches().length, 1);
});

test('Schutz wie bei den Schaltern: Anmeldung, Adressliste, eigener Ursprung, JSON, Schreib-Token', async () => {
  const w = world();
  assert.equal((await w.post(approve(), { who: 'fremd' })).status, 403);
  assert.equal((await w.post(approve(), { headers: { 'Cf-Access-Jwt-Assertion': '' } })).status, 403);
  assert.equal((await w.post(approve(), { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await w.post(approve(), { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.deepEqual(await answer(await w.post(approve(), { envOver: { AIRTABLE_WRITE_TOKEN: '' } })), { status: 503, body: { ok: false, code: 'not_configured' } });
  assert.equal(w.calls.length, 0);
});

test('Antworten enthalten weder Telefonnummer noch E-Mail-Adresse', async () => {
  for (const over of [{}, { lead: { DNC: true } }]) {
    const text = await (await world(over).post(approve())).text();
    assert.ok(!text.includes(PHONE) && !text.includes('@') && !text.includes('Musterbau'));
  }
});
