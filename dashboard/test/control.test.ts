// Voice Control (#221). Alle Daten fiktiv.
import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';

import { TABLES } from '../src/airtable.ts';
import { LEAD_RULES_TABLE, parseControl } from '../src/control.ts';
import { handle, resetStateForTests } from '../src/index.ts';
import { makeEnv, makeKeys, type Keys } from './helpers.ts';

const NOW = new Date('2026-12-10T10:00:00.000Z');
const ORIGIN = 'https://dashboard.example.com';
const CAMPAIGN = 'recTESTKAMPAGNE01';
const RULE = 'recTESTREGEL00001';

let keys: Keys;
let token: string;
before(async () => {
  keys = await makeKeys();
  token = await keys.sign();
});
beforeEach(() => resetStateForTests());

type Call = { method: string; path: string; body: any; auth: string | null };

function world(over: { config?: [string, string][]; campaign?: Record<string, unknown>; rule?: Record<string, unknown>; failPatch?: number; failPatchFrom?: number; patchTimeout?: boolean; rereadReversed?: boolean; failPatchOnly?: number; lateRow?: boolean; failListFrom?: number; restoreBeforeReread?: boolean; patchTimeoutFrom?: number; pageRows?: number; failLog?: boolean; failLogFrom?: number; offEntries?: number; descAfterWrite?: string; valueAfterWrite?: string } = {}) {
  let logCalls = 0;
  let patchCalls = 0;
  let listCalls = 0;
  const calls: Call[] = [];
  const config = (over.config ?? [['dial_enabled', 'false'], ['max_parallel_calls', '1'], ['max_parallel_hard_limit', '3']])
    .map(([k, v], i) => ({ id: `recCFG${i}`, fields: { Schlüssel: k, Wert: v } }));
  const records: Record<string, any> = {
    [`${TABLES.campaigns}/${CAMPAIGN}`]: { id: CAMPAIGN, fields: { 'Kampagnen-ID': 'TEST-K1', Status: 'Aktiv', ...over.campaign } },
    [`${LEAD_RULES_TABLE}/${RULE}`]: { id: RULE, fields: { Regel: 'TEST Regel', Aktiv: true, ...over.rule } },
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.split('/').slice(3).join('/');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body, auth: new Headers(init?.headers).get('authorization') });
    if (path === `${TABLES.config}/listRecords`) {
      // pageRows: Airtable liefert seitenweise und nennt mit `offset`, dass noch Zeilen folgen.
      // rereadReversed: ab der zweiten Abfrage kommen die Zeilen in umgekehrter Reihenfolge.
      listCalls += 1;
      // restoreBeforeReread: jemand anders schaltet vor jeder Prüfung alle Zeilen wieder ein.
      if (over.restoreBeforeReread && listCalls > 1) for (const c of config) c.fields.Wert = 'true';
      // failListFrom: ab dieser Abfrage ist Config nicht mehr lesbar.
      if (over.failListFrom && listCalls >= over.failListFrom) return new Response('{}', { status: 500 });
      // lateRow: nach der ersten Abfrage legt jemand eine weitere Zeile des Schlüssels an, sie steht auf an.
      if (over.lateRow && listCalls === 2) config.push({ id: 'recCFGLATE', fields: { Schlüssel: 'dial_enabled', Wert: 'true' } });
      if (over.rereadReversed && listCalls > 1) return new Response(JSON.stringify({ records: [...config].reverse() }));
      if (!over.pageRows) return new Response(JSON.stringify({ records: config }));
      const from = Number(body?.offset ?? 0);
      const to = from + over.pageRows;
      return new Response(JSON.stringify({ records: config.slice(from, to), ...(to < config.length ? { offset: String(to) } : {}) }));
    }
    // #510: Fehler-Log nach einem Ausschalten seit dem Einschalten durchsuchen
    if (path === `${TABLES.errors}/listRecords`) {
      const n = over.offEntries ?? 0;
      return new Response(JSON.stringify({ records: Array.from({ length: n }, (_, i) => ({ id: `recOFF${i}`, fields: { Kurztext: 'Voice Control: Config.dial_enabled true → false' } })) }));
    }
    if (method === 'GET') {
      const rec = records[path];
      return rec ? new Response(JSON.stringify(rec)) : new Response('{}', { status: 404 });
    }
    if (method === 'PATCH') {
      patchCalls += 1;
      // patchTimeout: der Aufruf kommt nicht an und der Client bricht ab (Netzfehler = Status 0 im Worker).
      if (over.patchTimeout || (over.patchTimeoutFrom && patchCalls >= over.patchTimeoutFrom)) throw new Error('timeout');
      if (over.failPatch && patchCalls >= (over.failPatchFrom ?? 1)) return new Response('{}', { status: over.failPatch });
      // failPatchOnly: genau dieser eine Aufruf scheitert, die übrigen kommen durch.
      if (over.failPatchOnly === patchCalls) return new Response('{}', { status: 500 });
      // Gespeicherten Stand nachführen, damit erneutes Lesen den neuen Wert sieht.
      for (const r of body.records) {
        const row = config.find((c) => c.id === r.id);
        if (row) Object.assign(row.fields, r.fields);
        // #510: gleichzeitige Änderung durch jemand anderen nachstellen (nur beim Einschalten)
        if (row && r.fields.Wert === 'true') {
          if (over.descAfterWrite !== undefined) (row.fields as any).Beschreibung = over.descAfterWrite;
          if (over.valueAfterWrite !== undefined) row.fields.Wert = over.valueAfterWrite;
        }
        const rec = records[`${path}/${r.id}`];
        if (rec) Object.assign(rec.fields, r.fields);
      }
      return new Response(JSON.stringify({ records: body.records }));
    }
    if (method === 'POST' && path === TABLES.errors) {
      logCalls += 1;
      // failLogFrom = 2: der erste Eintrag klappt, ab dem zweiten schlägt das Protokoll fehl.
      if (over.failLog || (over.failLogFrom && logCalls >= over.failLogFrom)) return new Response('{}', { status: 422 });
      return new Response(JSON.stringify({ records: [{ id: 'recLOG' }] }));
    }
    return new Response('{}', { status: 400 });
  }) as typeof fetch;
  const { env } = makeEnv({ AIRTABLE_WRITE_TOKEN: 'write-token-kein-echter' });
  const deps = { now: () => NOW, fetchImpl, keyResolver: keys.resolver, sleep: async () => {} };
  const post = (body: unknown, headers: Record<string, string> = {}, envOver: Record<string, unknown> = {}) =>
    handle(
      new Request(`${ORIGIN}/api/control`, {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': token, Origin: ORIGIN, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      { ...env, ...envOver },
      deps,
    );
  return { calls, post, writes: () => calls.filter((c) => c.method === 'PATCH'), logs: () => calls.filter((c) => c.method === 'POST' && c.path === TABLES.errors) };
}

test('parseControl: ohne Bestätigung, falsche Werte und fremde IDs werden abgelehnt', () => {
  assert.equal(parseControl({ action: 'dial_enabled', value: true }), 'confirm_missing');
  assert.equal(parseControl({ action: 'dial_enabled', value: 'true', confirm: true }), 'bad_value');
  // #510: Einschalten ist erlaubt
  assert.deepEqual(parseControl({ action: 'dial_enabled', value: true, confirm: true }), { action: 'dial_enabled', value: true });
  assert.equal(parseControl({ action: 'max_parallel_calls', value: 21, confirm: true }), 'bad_value');
  assert.equal(parseControl({ action: 'max_parallel_calls', value: 1.5, confirm: true }), 'bad_value');
  assert.equal(parseControl({ action: 'campaign_status', id: 'x', value: 'Aktiv', confirm: true }), 'bad_id');
  assert.equal(parseControl({ action: 'campaign_status', id: CAMPAIGN, value: 'Beendet', confirm: true }), 'bad_value');
  assert.equal(parseControl({ action: 'delete_all', confirm: true }), 'bad_action');
});

test('ohne Anmeldung, fremden Ursprung oder ohne JSON wird nichts geschrieben', async () => {
  const w = world();
  const body = { action: 'max_parallel_calls', value: 2, confirm: true };
  const anon = await handle(new Request(`${ORIGIN}/api/control`, { method: 'POST', body: JSON.stringify(body) }), makeEnv().env, { keyResolver: keys.resolver });
  assert.equal(anon.status, 403);
  assert.equal((await w.post(body, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await w.post(body, { Origin: '' })).status, 403);
  assert.equal((await w.post(body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(w.calls.length, 0);
});

test('GET auf /api/control ist nicht erlaubt; andere Pfade bleiben nur lesend', async () => {
  const w = world();
  const get = await handle(new Request(`${ORIGIN}/api/control`, { headers: { 'Cf-Access-Jwt-Assertion': token } }), makeEnv().env, { keyResolver: keys.resolver });
  assert.equal(get.status, 405);
  const post = await handle(
    new Request(`${ORIGIN}/api/summary`, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token } }),
    makeEnv().env,
    { keyResolver: keys.resolver },
  );
  assert.equal(post.status, 405);
  assert.equal(w.calls.length, 0);
});

test('ohne Schreib-Token: 503, kein Zugriff mit dem Lese-Token', async () => {
  const w = world();
  const response = await w.post({ action: 'max_parallel_calls', value: 2, confirm: true }, {}, { AIRTABLE_WRITE_TOKEN: '' });
  assert.equal(response.status, 503);
  assert.equal(w.calls.length, 0);
});

test('Wählbetrieb ausschalten: schreibt nur Config.dial_enabled mit dem Schreib-Token und protokolliert', async () => {
  const w = world({ config: [['dial_enabled', 'true']] });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual([result.changed, result.old, result.new, result.logged], [true, true, false, true]);
  assert.deepEqual(w.writes()[0].body, { records: [{ id: 'recCFG0', fields: { Wert: 'false' } }] });
  assert.ok(w.calls.every((c) => c.auth === 'Bearer write-token-kein-echter'));
  const log = w.logs()[0].body.records[0].fields;
  assert.equal(log.Stufe, 'info');
  assert.equal(log.Erledigt, true);
  assert.deepEqual(JSON.parse(log.Meldung), { wer: 'denis@example.com', wann: NOW.toISOString(), was: 'Config.dial_enabled', alt: true, neu: false });
});

test('gleicher Wert: nichts schreiben, nichts protokollieren', async () => {
  const w = world();
  const result = await (await w.post({ action: 'max_parallel_calls', value: 1, confirm: true })).json();
  assert.equal(result.changed, false);
  assert.equal(w.writes().length, 0);
  assert.equal(w.logs().length, 0);
});

test('doppelter oder fehlender Config-Schlüssel: nicht schreiben (außer Ausschalten des Wählbetriebs)', async () => {
  // Einschalten bei doppeltem dial_enabled bleibt gesperrt, mit eigenem Code (#524, G14).
  const dup = world({ config: [['dial_enabled', 'false'], ['dial_enabled', 'false']] });
  const on = await dup.post({ action: 'dial_enabled', value: true, confirm: true });
  assert.equal(on.status, 409);
  assert.deepEqual(await on.json(), { ok: false, code: 'config_key_duplicate' });
  const missing = world({ config: [] });
  const none = await missing.post({ action: 'max_parallel_calls', value: 2, confirm: true });
  assert.equal(none.status, 409);
  assert.deepEqual(await none.json(), { ok: false, code: 'config_key_missing' });
  // Auch der Kill-Switch kann nichts schreiben, wenn der Schlüssel ganz fehlt.
  assert.equal((await missing.post({ action: 'dial_enabled', value: false, confirm: true })).status, 409);
  const dupLines = world({ config: [['max_parallel_calls', '1'], ['max_parallel_calls', '2'], ['max_parallel_hard_limit', '3']] });
  assert.equal((await dupLines.post({ action: 'max_parallel_calls', value: 2, confirm: true })).status, 409);
  assert.equal(dup.writes().length + missing.writes().length + dupLines.writes().length, 0);
});

test('#524 (G14): Kill-Switch bei doppeltem dial_enabled schaltet jede Zeile aus und protokolliert', async () => {
  // Der Dispatcher nimmt die letzte gelesene Zeile: hier „true“. Vorher antwortete der Kill-Switch mit 409.
  const w = world({ config: [['dial_enabled', 'false'], ['dial_enabled', 'true'], ['max_parallel_calls', '1']] });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, changed: true, action: 'dial_enabled', old: true, new: false, logged: true });
  assert.equal(w.writes().length, 1);
  // Die letzte Zeile (sie gilt im Dispatcher) steht vorn.
  assert.deepEqual(w.writes()[0].body.records, [{ id: 'recCFG1', fields: { Wert: 'false' } }, { id: 'recCFG0', fields: { Wert: 'false' } }]);
  // Erst schreiben, dann protokollieren; der Kurztext passt zur Suche nach einem Ausschalten (#510).
  const order = w.calls.filter((c) => c.method === 'PATCH' || (c.method === 'POST' && c.path === TABLES.errors)).map((c) => c.method);
  assert.deepEqual(order, ['PATCH', 'POST']);
  const kurz = String(w.logs()[0].body.records[0].fields.Kurztext);
  assert.ok(kurz.includes('Config.dial_enabled') && kurz.includes('→ false') && kurz.includes('2-mal'), kurz);
});

test('#524 (G14): Kill-Switch bei doppeltem Schlüssel: Schreibfehler wird gemeldet, fehlender Eintrag hält nicht auf', async () => {
  const failed = world({ config: [['dial_enabled', 'true'], ['dial_enabled', 'true']], failPatch: 403 });
  const response = await failed.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, code: 'auth' });
  assert.ok(String(failed.logs()[0].body.records[0].fields.Kurztext).includes('nicht ausgeführt'));
  const noLog = world({ config: [['dial_enabled', 'true'], ['dial_enabled', 'true']], failLog: true });
  const ok = await noLog.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.deepEqual(await ok.json(), { ok: true, changed: true, action: 'dial_enabled', old: true, new: false, logged: false });
  assert.equal(noLog.writes().length, 1);
});

test('Leitungen: bis max_parallel_hard_limit, darüber abgelehnt; ohne Grenze gilt 3', async () => {
  const w = world();
  assert.equal((await w.post({ action: 'max_parallel_calls', value: 3, confirm: true })).status, 200);
  assert.equal((await w.post({ action: 'max_parallel_calls', value: 4, confirm: true })).status, 422);
  const noLimit = world({ config: [['max_parallel_calls', '1']] });
  assert.equal((await noLimit.post({ action: 'max_parallel_calls', value: 2, confirm: true })).status, 409);
  const dupLimit = world({ config: [['max_parallel_calls', '1'], ['max_parallel_hard_limit', '3'], ['max_parallel_hard_limit', '9']] });
  assert.equal((await dupLimit.post({ action: 'max_parallel_calls', value: 2, confirm: true })).status, 409);
  assert.equal(noLimit.writes().length + dupLimit.writes().length, 0);
  const high = world({ config: [['max_parallel_calls', '1'], ['max_parallel_hard_limit', '50']] });
  assert.equal((await high.post({ action: 'max_parallel_calls', value: 20, confirm: true })).status, 200);
  assert.equal(w.writes().length, 1);
});

test('Kampagne: nur Aktiv ↔ Pausiert', async () => {
  const w = world();
  const paused = await (await w.post({ action: 'campaign_status', id: CAMPAIGN, value: 'Pausiert', confirm: true })).json();
  assert.equal(paused.old, 'Aktiv');
  assert.deepEqual(w.writes()[0].body.records[0].fields, { Status: 'Pausiert' });
  const draft = world({ campaign: { Status: 'Entwurf' } });
  assert.equal((await draft.post({ action: 'campaign_status', id: CAMPAIGN, value: 'Aktiv', confirm: true })).status, 409);
  assert.equal(draft.writes().length, 0);
  const unknown = world();
  assert.equal((await unknown.post({ action: 'campaign_status', id: 'recUNBEKANNT00001', value: 'Aktiv', confirm: true })).status, 404);
});

test('Scraping: nur bei aktiver Regel einschalten; ausschalten geht immer', async () => {
  const off = world({ rule: { Aktiv: false } });
  assert.equal((await off.post({ action: 'scraping', id: RULE, value: true, confirm: true })).status, 409);
  const on = world({ rule: { 'Scraping aktiv': true, Aktiv: false } });
  assert.equal((await on.post({ action: 'scraping', id: RULE, value: false, confirm: true })).status, 200);
  assert.deepEqual(on.writes()[0].body.records[0].fields, { 'Scraping aktiv': false });
});

test('Protokoll vor der Änderung (#364): ohne Eintrag wird nichts geschrieben, Ausschalten des Wählbetriebs schon', async () => {
  const noLog = world({ failLog: true });
  const on = await noLog.post({ action: 'max_parallel_calls', value: 2, confirm: true });
  assert.equal(on.status, 502);
  assert.equal((await on.json()).code, 'log_failed_not_changed');
  assert.equal(noLog.writes().length, 0);
  // Reihenfolge im Normalfall: erst der Eintrag, dann die Änderung.
  const ok = world();
  assert.equal((await ok.post({ action: 'max_parallel_calls', value: 2, confirm: true })).status, 200);
  const order = ok.calls.filter((c) => c.method === 'PATCH' || c.path === TABLES.errors).map((c) => c.method);
  assert.deepEqual(order, ['POST', 'PATCH']);
  // Ausnahme: Ausschalten schreibt zuerst den Wert, dann den Eintrag, und bleibt auch ohne Eintrag stehen.
  const offOk = world({ config: [['dial_enabled', 'true']] });
  assert.equal((await offOk.post({ action: 'dial_enabled', value: false, confirm: true })).status, 200);
  assert.deepEqual(offOk.calls.filter((c) => c.method === 'PATCH' || c.path === TABLES.errors).map((c) => c.method), ['PATCH', 'POST']);
  const offNoLog = world({ failLog: true, config: [['dial_enabled', 'true']] });
  const off = await (await offNoLog.post({ action: 'dial_enabled', value: false, confirm: true })).json();
  assert.deepEqual([off.changed, off.logged], [true, false]);
  assert.deepEqual(offNoLog.writes().map((c) => c.body.records[0].fields.Wert), ['false']);
  // Ausschalten scheitert: Fehlercode, und ein Eintrag sagt, dass der Kill-Switch nicht gegriffen hat (Graphify-Fund zu #377).
  const offBroken = world({ failPatch: 403, config: [['dial_enabled', 'true']] });
  const broken = await offBroken.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal((await broken.json()).code, 'auth');
  assert.deepEqual(offBroken.logs().map((c) => c.body.records[0].fields.Kurztext), ['Voice Control: nicht ausgeführt: Config.dial_enabled true → false']);
  // Scheitert auch dieser Eintrag, bleibt der Fehlercode des Schreibens.
  const offBoth = world({ failPatch: 403, failLog: true, config: [['dial_enabled', 'true']] });
  assert.equal((await (await offBoth.post({ action: 'dial_enabled', value: false, confirm: true })).json()).code, 'auth');
});

test('Schreibfehler nach dem Eintrag (#364): zweiter Eintrag „nicht ausgeführt“; fehlt auch der, eigener Fehlercode', async () => {
  const w = world({ failPatch: 403 });
  const response = await w.post({ action: 'max_parallel_calls', value: 2, confirm: true });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'auth');
  const texts = w.logs().map((c) => c.body.records[0].fields.Kurztext);
  assert.deepEqual(texts, ['Voice Control: Config.max_parallel_calls 1 → 2', 'Voice Control: nicht ausgeführt: Config.max_parallel_calls 1 → 2']);
  const second = w.logs()[1].body.records[0].fields;
  assert.deepEqual([second.Stufe, second.Erledigt], ['info', true]);
  assert.deepEqual(JSON.parse(second.Meldung), {
    wer: 'denis@example.com', wann: NOW.toISOString(), was: 'Config.max_parallel_calls', alt: 1, neu: 2, ausgefuehrt: false, grund: 'auth',
  });
  // Alle Schalter mit Eintrag vor der Änderung teilen den Weg: Code des Schreibfehlers bleibt, der zweite Eintrag steht.
  for (const [body, label] of [
    [{ action: 'campaign_status', id: CAMPAIGN, value: 'Pausiert', confirm: true }, 'Kampagnen.Status (TEST-K1)'],
    [{ action: 'scraping', id: RULE, value: true, confirm: true }, 'Lead-Regeln.Scraping aktiv (TEST Regel)'],
    [{ action: 'hormones_enabled', value: true, confirm: true }, 'Config.hormones_enabled'],
  ] as const) {
    const gone = world({ failPatch: 404, config: [['hormones_enabled', 'false']] });
    const r = await gone.post(body);
    assert.equal(r.status, 404, label);
    assert.equal(gone.logs().length, 2, label);
    assert.ok(gone.logs()[1].body.records[0].fields.Kurztext.startsWith(`Voice Control: nicht ausgeführt: ${label} `), label);
  }

  // Eintrag steht, Änderung scheitert, zweiter Eintrag scheitert auch: Der Wert ist unverändert,
  // im Fehler-Log steht nur der erste Eintrag, und die Antwort sagt das mit eigenem Code.
  const stale = world({ failPatch: 500, failLogFrom: 2, config: [['hormones_enabled', 'false']] });
  const r = await stale.post({ action: 'hormones_enabled', value: true, confirm: true });
  assert.equal(r.status, 502);
  assert.equal((await r.json()).code, 'not_changed_log_stale');
  assert.equal(stale.logs().length, 2);
  assert.equal(stale.logs()[0].body.records[0].fields.Kurztext, 'Voice Control: Config.hormones_enabled false → true');
  // Der Schreibversuch ist gescheitert: in Airtable steht weiter der alte Wert.
  const after = await (await stale.post({ action: 'hormones_enabled', value: false, confirm: true })).json();
  assert.equal(after.changed, false);
});

test('Auswahl: Kampagnen und Regeln mit dem Lese-Token, ohne Schreib-Token writable = false', async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const table = new URL(String(input)).pathname.split('/')[3];
    seen.push(`${table} ${new Headers(init?.headers).get('authorization')}`);
    const records = table === TABLES.config
      ? [{ id: 'recCFG0', fields: { Schlüssel: 'dial_enabled', Wert: 'true' } }, { id: 'recCFG1', fields: { Schlüssel: 'max_parallel_calls', Wert: '2' } }]
      : table === TABLES.campaigns
      ? [{ id: CAMPAIGN, fields: { Kampagne: 'TEST Kampagne', Status: 'Pausiert' } }]
      : [{ id: RULE, fields: { Regel: 'TEST Regel', Aktiv: true } }];
    return new Response(JSON.stringify({ records }));
  }) as typeof fetch;
  const response = await handle(
    new Request(`${ORIGIN}/api/control/options`, { headers: { 'Cf-Access-Jwt-Assertion': token } }),
    makeEnv().env,
    { fetchImpl, keyResolver: keys.resolver, sleep: async () => {} },
  );
  const body = await response.json();
  assert.equal(body.writable, false);
  assert.deepEqual([body.dialEnabled, body.lines, body.hardLimit], [true, 2, 3]);
  assert.deepEqual(body.campaigns, [{ id: CAMPAIGN, name: 'TEST Kampagne', status: 'Pausiert' }]);
  assert.deepEqual(body.rules, [{ id: RULE, name: 'TEST Regel', active: true, scraping: false }]);
  assert.ok(seen.every((s) => s.endsWith('Bearer test-token-kein-echter')));
});

test('Grenze 0 gilt für Anzeige und Schreiben gleich', async () => {
  const { hardLimitOf } = await import('../src/control.ts');
  assert.deepEqual([hardLimitOf('0'), hardLimitOf(''), hardLimitOf('x'), hardLimitOf('50')], [0, 3, 3, 20]);
  const w = world({ config: [['max_parallel_calls', '0'], ['max_parallel_hard_limit', '0']] });
  assert.equal((await w.post({ action: 'max_parallel_calls', value: 1, confirm: true })).status, 422);
});

test('Ausschalten wird auch bei gleichem Wert geschrieben', async () => {
  const w = world();
  const result = await (await w.post({ action: 'dial_enabled', value: false, confirm: true })).json();
  assert.equal(result.changed, true);
  assert.deepEqual(w.writes()[0].body.records[0].fields, { Wert: 'false' });
});

test('Zeitüberschreitung beim Schreiben: neu lesen; angekommen = geändert, nicht angekommen = zweiter Eintrag, Lesen scheitert = unklar', async () => {
  for (const arrived of [true, false, null]) {
    const calls: string[] = [];
    const logTexts: string[] = [];
    let patched = false;
    let campaignStatus = 'Aktiv';
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.split('/').slice(3).join('/');
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${path}`);
      if (method === 'GET') {
        // arrived = null: das erneute Lesen nach der Zeitüberschreitung scheitert auch.
        if (patched && arrived === null) return new Response('{}', { status: 500 });
        return new Response(JSON.stringify({ id: CAMPAIGN, fields: { Status: campaignStatus } }));
      }
      if (method === 'PATCH') {
        patched = true;
        if (arrived) campaignStatus = 'Pausiert';
        throw new DOMException('timeout', 'TimeoutError');
      }
      logTexts.push(JSON.parse(String(init?.body)).records[0].fields.Kurztext);
      return new Response(JSON.stringify({ records: [{ id: 'recLOG' }] }));
    }) as typeof fetch;
    const { env } = makeEnv({ AIRTABLE_WRITE_TOKEN: 'write-token-kein-echter' });
    const response = await handle(
      new Request(`${ORIGIN}/api/control`, {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': token, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'campaign_status', id: CAMPAIGN, value: 'Pausiert', confirm: true }),
      }),
      env,
      { now: () => NOW, fetchImpl, keyResolver: keys.resolver },
    );
    if (arrived) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).logged, true);
      assert.equal(logTexts.length, 1);
    } else {
      assert.equal(response.status, 502);
      assert.equal((await response.json()).code, arrived === null ? 'change_unclear' : 'airtable_error');
      assert.equal(logTexts.length, 2);
      assert.ok(logTexts[1].startsWith(`Voice Control: ${arrived === null ? 'Ausführung unklar' : 'nicht ausgeführt'}: Kampagnen.Status`));
    }
    // Der Eintrag steht immer vor dem Schreibversuch.
    assert.ok(calls.indexOf(`POST ${TABLES.errors}`) < calls.indexOf(`PATCH ${TABLES.campaigns}`));
  }
});

test('Auswahl: nach einem 429 wird Airtable 35 s nicht gefragt', async () => {
  let n = 0;
  const fetchImpl = (async () => { n += 1; return new Response('{}', { status: 429 }); }) as typeof fetch;
  const ask = () => handle(
    new Request(`${ORIGIN}/api/control/options`, { headers: { 'Cf-Access-Jwt-Assertion': token } }),
    makeEnv().env,
    { now: () => NOW, fetchImpl, keyResolver: keys.resolver, sleep: async () => {} },
  );
  assert.equal((await ask()).status, 502);
  assert.equal((await ask()).status, 503);
  assert.equal(n, 1);
});

test('Hormon-Modul (#360): ein- und ausschalten schreibt nur Config.hormones_enabled und protokolliert', async () => {
  const on = world({ config: [['hormones_enabled', 'false']] });
  const r1 = await (await on.post({ action: 'hormones_enabled', value: true, confirm: true })).json();
  assert.deepEqual([r1.changed, r1.old, r1.new, r1.logged], [true, false, true, true]);
  assert.equal(on.writes().length, 1);
  assert.equal(on.logs().length, 1);
  assert.deepEqual(on.writes()[0].body, { records: [{ id: 'recCFG0', fields: { Wert: 'true' } }] });
  assert.equal(JSON.parse(on.logs()[0].body.records[0].fields.Meldung).was, 'Config.hormones_enabled');

  const off = world({ config: [['hormones_enabled', 'true']] });
  const r2 = await (await off.post({ action: 'hormones_enabled', value: false, confirm: true })).json();
  assert.deepEqual([r2.changed, r2.old, r2.new], [true, true, false]);
  assert.equal(off.writes().length, 1);
  assert.equal(off.logs().length, 1);
  assert.deepEqual(off.writes()[0].body, { records: [{ id: 'recCFG0', fields: { Wert: 'false' } }] });
});

test('Hormon-Modul: gleicher Wert, fehlender oder doppelter Schlüssel, falscher Wert', async () => {
  // unklarer Wert wird beim Ausschalten auf genau 'false' gestellt
  const odd = world({ config: [['hormones_enabled', '1']] });
  const r = await (await odd.post({ action: 'hormones_enabled', value: false, confirm: true })).json();
  assert.equal(r.changed, true);
  assert.equal(r.old, '1');
  assert.deepEqual(JSON.parse(odd.logs()[0].body.records[0].fields.Meldung).alt, '1');
  assert.deepEqual(odd.writes()[0].body, { records: [{ id: 'recCFG0', fields: { Wert: 'false' } }] });
  const same = world({ config: [['hormones_enabled', 'true']] });
  assert.equal((await (await same.post({ action: 'hormones_enabled', value: true, confirm: true })).json()).changed, false);
  const missing = world({ config: [['dial_enabled', 'false']] });
  assert.equal((await missing.post({ action: 'hormones_enabled', value: true, confirm: true })).status, 409);
  const dup = world({ config: [['hormones_enabled', 'false'], ['hormones_enabled', 'true']] });
  assert.equal((await dup.post({ action: 'hormones_enabled', value: true, confirm: true })).status, 409);
  assert.equal(same.writes().length + missing.writes().length + dup.writes().length, 0);
  assert.equal(parseControl({ action: 'hormones_enabled', value: 'true', confirm: true }), 'bad_value');
  assert.equal(parseControl({ action: 'hormones_enabled', value: true }), 'confirm_missing');
});

test('Hormon-Modul: ohne Eintrag im Fehler-Log wird nichts geschrieben (#364)', async () => {
  for (const value of [true, false]) {
    const w = world({ config: [['hormones_enabled', String(!value)]], failLog: true });
    const response = await w.post({ action: 'hormones_enabled', value, confirm: true });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).code, 'log_failed_not_changed');
    assert.equal(w.writes().length, 0);
  }
});

test('Auswahl: Hormon-Modul nur bekannt, wenn der Schlüssel in Airtable steht', async () => {
  const options = async (config: { Schlüssel: string; Wert: string }[]) => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const table = new URL(String(input)).pathname.split('/')[3];
      const records = table === TABLES.config ? config.map((fields, i) => ({ id: `recCFG${i}`, fields })) : [];
      return new Response(JSON.stringify({ records }));
    }) as typeof fetch;
    resetStateForTests();
    const response = await handle(
      new Request(`${ORIGIN}/api/control/options`, { headers: { 'Cf-Access-Jwt-Assertion': token } }),
      makeEnv().env,
      { fetchImpl, keyResolver: keys.resolver, sleep: async () => {} },
    );
    const body = await response.json();
    return [body.hormonesKnown, body.hormones];
  };
  assert.deepEqual(await options([]), [false, false]);
  assert.deepEqual(await options([{ Schlüssel: 'hormones_enabled', Wert: 'false' }]), [true, false]);
  assert.deepEqual(await options([{ Schlüssel: 'hormones_enabled', Wert: 'true' }]), [true, true]);
  // doppelt: nicht eindeutig, wie beim Schreiben; kein Knopf
  assert.equal((await options([
    { Schlüssel: 'hormones_enabled', Wert: 'false' }, { Schlüssel: 'hormones_enabled', Wert: 'true' },
  ]))[0], false);
});

test('#364: zwei verschränkte Anfragen mit gleichem Wert; ein Protokollfehler nimmt die fremde, protokollierte Änderung nicht zurück', async () => {
  // Alle Schalter, die sich den Weg der Rücknahme teilen (Ausschalten des Wählbetriebs nimmt nie zurück).
  const cases: { body: Record<string, unknown>; field: string; start: unknown; want: unknown }[] = [
    { body: { action: 'hormones_enabled', value: true }, field: 'Wert', start: 'false', want: 'true' },
    { body: { action: 'max_parallel_calls', value: 2 }, field: 'Wert', start: '1', want: '2' },
    { body: { action: 'campaign_status', id: CAMPAIGN, value: 'Pausiert' }, field: 'Status', start: 'Aktiv', want: 'Pausiert' },
    { body: { action: 'scraping', id: RULE, value: true }, field: 'Scraping aktiv', start: false, want: true },
  ];
  for (const c of cases) {
    resetStateForTests();
    const key = String(c.body.action);
    const config = [
      { id: 'recCFG0', fields: { Schlüssel: key, Wert: c.field === 'Wert' ? c.start : 'x' } as Record<string, unknown> },
      { id: 'recCFG1', fields: { Schlüssel: 'max_parallel_hard_limit', Wert: '3' } as Record<string, unknown> },
    ];
    const record = { id: String(c.body.id ?? ''), fields: { 'Kampagnen-ID': 'TEST-K1', Regel: 'TEST Regel', Aktiv: true, Status: 'Aktiv', 'Scraping aktiv': false } as Record<string, unknown> };
    const stored = () => (c.field === 'Wert' ? config[0].fields.Wert : record.fields[c.field]);
    const writes: unknown[] = [];
    const logs: string[] = [];
    let release = (_: void) => {};
    const gate = (): Promise<void> => new Promise((resolve) => { release = resolve; });
    const bHasRead = gate();
    const releaseBRead = release;
    const aHasLogged = gate();
    const releaseALog = release;
    // who: 'A' protokolliert erfolgreich, bei 'B' schlägt das Protokoll fehl.
    const fetchFor = (who: 'A' | 'B') => (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.split('/').slice(3).join('/');
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (path === `${TABLES.config}/listRecords` || method === 'GET') {
        const answer = JSON.stringify(method === 'GET' ? record : { records: config });
        if (who === 'B') releaseBRead();
        return new Response(answer);
      }
      if (method === 'PATCH') {
        // A schreibt erst, nachdem B den alten Wert gelesen hat; B schreibt (falls überhaupt) erst, nachdem A protokolliert hat.
        // Vor #364 schrieb B hier denselben Wert, las ihn als den eigenen und nahm ihn zurück.
        await (who === 'A' ? bHasRead : aHasLogged);
        const fields = body.records[0].fields;
        writes.push(fields[c.field]);
        Object.assign(c.field === 'Wert' ? config[0].fields : record.fields, fields);
        return new Response(JSON.stringify({ records: body.records }));
      }
      if (method === 'POST' && path === TABLES.errors) {
        if (who === 'B') return new Response('{}', { status: 422 });
        logs.push(body.records[0].fields.Kurztext);
        releaseALog();
        return new Response(JSON.stringify({ records: [{ id: 'recLOG' }] }));
      }
      return new Response('{}', { status: 400 });
    }) as typeof fetch;
    const { env } = makeEnv({ AIRTABLE_WRITE_TOKEN: 'write-token-kein-echter' });
    const send = (who: 'A' | 'B') => handle(
      new Request(`${ORIGIN}/api/control`, {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': token, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...c.body, confirm: true }),
      }),
      env,
      { now: () => NOW, fetchImpl: fetchFor(who), keyResolver: keys.resolver },
    );
    const [a, b] = await Promise.all([send('A'), send('B')]);
    assert.equal(a.status, 200, key);
    assert.equal((await a.json()).logged, true, key);
    assert.equal(logs.length, 1, key);
    assert.equal(b.status, 502, key);
    assert.equal((await b.json()).code, 'log_failed_not_changed', key);
    // As protokollierte Änderung steht noch; niemand hat den alten Wert zurückgeschrieben.
    assert.equal(stored(), c.want, key);
    assert.ok(!writes.includes(c.start), `${key}: alter Wert zurückgeschrieben (${JSON.stringify(writes)})`);
  }
});

test('Graphify-Funde zu #377: Häkchen ohne Haken nach Zeitüberschreitung; Eintrag mit unklarem Ausgang', async () => {
  // Scraping aus, Zeitüberschreitung beim Schreiben, Wert ist angekommen: Airtable lässt das Feld dann weg.
  const fields: Record<string, unknown> = { Regel: 'TEST Regel', Aktiv: true, 'Scraping aktiv': true };
  const logTexts: string[] = [];
  const timeoutFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') return new Response(JSON.stringify({ id: RULE, fields }));
    if (method === 'PATCH') {
      delete fields['Scraping aktiv'];
      throw new DOMException('timeout', 'TimeoutError');
    }
    logTexts.push(JSON.parse(String(init?.body)).records[0].fields.Kurztext);
    return new Response(JSON.stringify({ records: [{ id: 'recLOG' }] }));
  }) as typeof fetch;
  const { env } = makeEnv({ AIRTABLE_WRITE_TOKEN: 'write-token-kein-echter' });
  const send = (body: unknown, fetchImpl: typeof fetch) => handle(
    new Request(`${ORIGIN}/api/control`, {
      method: 'POST',
      headers: { 'Cf-Access-Jwt-Assertion': token, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
    { now: () => NOW, fetchImpl, keyResolver: keys.resolver },
  );
  const off = await send({ action: 'scraping', id: RULE, value: false, confirm: true }, timeoutFetch);
  assert.equal(off.status, 200);
  assert.deepEqual(logTexts, ['Voice Control: Lead-Regeln.Scraping aktiv (TEST Regel) true → false']);

  // Der erste Eintrag läuft in eine Zeitüberschreitung: Er kann angekommen sein. Nichts wird geschrieben,
  // und ein zweiter Eintrag sagt „nicht ausgeführt“.
  resetStateForTests();
  const seen: string[] = [];
  let logCalls = 0;
  const lostLog = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.split('/').slice(3).join('/');
    const method = init?.method ?? 'GET';
    if (path === `${TABLES.config}/listRecords`) return new Response(JSON.stringify({ records: [{ id: 'recCFG0', fields: { Schlüssel: 'hormones_enabled', Wert: 'false' } }] }));
    if (method === 'PATCH') { seen.push('PATCH'); return new Response('{}'); }
    logCalls += 1;
    seen.push(JSON.parse(String(init?.body)).records[0].fields.Kurztext);
    if (logCalls === 1) throw new DOMException('timeout', 'TimeoutError');
    return new Response(JSON.stringify({ records: [{ id: 'recLOG' }] }));
  }) as typeof fetch;
  const lost = await send({ action: 'hormones_enabled', value: true, confirm: true }, lostLog);
  assert.equal((await lost.json()).code, 'log_failed_not_changed');
  assert.deepEqual(seen, ['Voice Control: Config.hormones_enabled false → true', 'Voice Control: nicht ausgeführt: Config.hormones_enabled false → true']);
});

// ---------- #510: Wählbetrieb einschalten ----------

test('Wählbetrieb einschalten: protokolliert zuerst, schreibt true und prüft danach', async () => {
  const w = world({ config: [['dial_enabled', 'false']] });
  const response = await w.post({ action: 'dial_enabled', value: true, confirm: true });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.changed, true);
  assert.deepEqual(w.writes().map((c) => c.body.records[0].fields), [{ Wert: 'true' }]);
  assert.equal(w.logs().length, 1);
  // Reihenfolge wie #364: Eintrag vor dem Schreiben
  const iLog = w.calls.findIndex((c) => c.method === 'POST' && c.path === TABLES.errors);
  const iPatch = w.calls.findIndex((c) => c.method === 'PATCH');
  assert.ok(iLog < iPatch);
  assert.ok(w.calls.some((c) => c.path === `${TABLES.errors}/listRecords`), 'Fehler-Log wird nach dem Schreiben geprüft');
});

test('Wählbetrieb einschalten: schon an → nichts geschrieben', async () => {
  const w = world({ config: [['dial_enabled', 'true']] });
  const response = await w.post({ action: 'dial_enabled', value: true, confirm: true });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).changed, false);
  assert.equal(w.writes().length, 0);
  assert.equal(w.logs().length, 0);
});

test('Wählbetrieb einschalten: gleichzeitiges Ausschalten im Fehler-Log gewinnt', async () => {
  const w = world({ config: [['dial_enabled', 'false']], offEntries: 1 });
  const response = await w.post({ action: 'dial_enabled', value: true, confirm: true });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'stopped_concurrently');
  assert.deepEqual(w.writes().map((c) => c.body.records[0].fields.Wert), ['true', 'false']);
  const last = w.logs().at(-1)!.body.records[0].fields;
  assert.match(last.Kurztext, /zurückgenommen \(switched_off\)/);
  // Eigene Rücknahme darf die Suche nach einem Ausschalten nicht treffen und nennt den Endstand false.
  assert.ok(!last.Kurztext.includes('→ false'));
  assert.equal(JSON.parse(last.Meldung).neu, false);
});

test('Wählbetrieb einschalten: Fehler-Stopp ändert die Beschreibung → wieder aus', async () => {
  const w = world({ config: [['dial_enabled', 'false']], descAfterWrite: 'Fehler-Stopp 2026-12-17T10:00Z' });
  const response = await w.post({ action: 'dial_enabled', value: true, confirm: true });
  assert.equal(response.status, 409);
  assert.deepEqual(w.writes().map((c) => c.body.records[0].fields.Wert), ['true', 'false']);
});

test('Wählbetrieb einschalten: Wert steht danach nicht auf true → wieder aus', async () => {
  const w = world({ config: [['dial_enabled', 'false']], valueAfterWrite: 'false' });
  const response = await w.post({ action: 'dial_enabled', value: true, confirm: true });
  assert.equal(response.status, 409);
  assert.equal(w.writes().at(-1)!.body.records[0].fields.Wert, 'false');
});

test('Wählbetrieb einschalten: ohne Eintrag im Fehler-Log wird nichts geschrieben', async () => {
  const w = world({ config: [['dial_enabled', 'false']], failLog: true });
  const response = await w.post({ action: 'dial_enabled', value: true, confirm: true });
  assert.equal(response.status, 502);
  assert.equal(w.writes().length, 0);
});

test('Wählbetrieb einschalten: Beschreibung kommt aus dem ersten Lesen (ein Fehler-Stopp danach gilt als Änderung)', async () => {
  const w = world({ config: [['dial_enabled', 'false']], descAfterWrite: 'Fehler-Stopp' });
  await w.post({ action: 'dial_enabled', value: true, confirm: true });
  const reads = w.calls.filter((c) => c.path === `${TABLES.config}/listRecords`);
  assert.ok(reads[0].body.fields.includes('Beschreibung'));
  assert.equal(reads.length, 2, 'ein Lesen vor dem Schreiben, eines in der Prüfung');
});

test('Wählbetrieb ausschalten bleibt sofort: erst schreiben, dann protokollieren', async () => {
  const w = world({ config: [['dial_enabled', 'true']] });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 200);
  const iLog = w.calls.findIndex((c) => c.method === 'POST' && c.path === TABLES.errors);
  const iPatch = w.calls.findIndex((c) => c.method === 'PATCH');
  assert.ok(iPatch < iLog);
});

test('Wählbetrieb einschalten: unklarer Ausgang (Zeitüberschreitung, Lesen scheitert) → sofort wieder aus', async () => {
  const patches: string[] = [];
  let configReads = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.split('/').slice(3).join('/');
    const method = init?.method ?? 'GET';
    if (path === `${TABLES.config}/listRecords`) {
      configReads += 1;
      // Erstes Lesen klappt; das Nachlesen nach der Zeitüberschreitung scheitert.
      if (configReads > 1) return new Response('{}', { status: 500 });
      return new Response(JSON.stringify({ records: [{ id: 'recCFG0', fields: { Schlüssel: 'dial_enabled', Wert: 'false' } }] }));
    }
    if (method === 'PATCH') {
      const wert = JSON.parse(String(init?.body)).records[0].fields.Wert;
      patches.push(wert);
      if (wert === 'true') throw new DOMException('timeout', 'TimeoutError');
      return new Response(JSON.stringify({ records: [] }));
    }
    if (method === 'POST' && path === TABLES.errors) return new Response(JSON.stringify({ records: [{ id: 'recLOG' }] }));
    return new Response('{}', { status: 400 });
  }) as typeof fetch;
  const { env } = makeEnv({ AIRTABLE_WRITE_TOKEN: 'write-token-kein-echter' });
  const response = await handle(
    new Request(`${ORIGIN}/api/control`, {
      method: 'POST',
      headers: { 'Cf-Access-Jwt-Assertion': token, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dial_enabled', value: true, confirm: true }),
    }),
    env,
    { now: () => NOW, fetchImpl, keyResolver: keys.resolver, sleep: async () => {} },
  );
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'change_unclear');
  assert.deepEqual(patches, ['true', 'false']);
});

test('#524 (G14, Graphify PR #566): über 10 doppelte Zeilen: scheitert ein Aufruf, laufen die übrigen; die geltende Zeile zuerst', async () => {
  const config: [string, string][] = Array.from({ length: 11 }, () => ['dial_enabled', 'true']);
  // Der zweite Aufruf scheitert: Die letzte Zeile (recCFG10) war im ersten und ist aus; gemeldet wird der Fehler.
  const late = world({ config, failPatch: 500, failPatchFrom: 2 });
  const response = await late.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 502);
  // Eigener Code für den Teilstand: die Karte fordert dann zum erneuten Ausschalten auf.
  assert.deepEqual(await response.json(), { ok: false, code: 'change_partial' });
  // Zwei Aufrufe in der ersten Runde, einer in der zweiten für die noch offene Zeile.
  assert.equal(late.writes().length, 3);
  assert.equal(late.writes()[0].body.records[0].id, 'recCFG10');
  assert.equal(late.writes()[0].body.records.length, 10);
  // Ein Aufruf kam durch: der Eintrag sagt „nur zum Teil“, nicht „nicht ausgeführt“.
  const lateFields = late.logs()[0].body.records[0].fields;
  assert.ok(String(lateFields.Kurztext).includes('nur zum Teil ausgeführt'));
  assert.equal(JSON.parse(String(lateFields.Meldung)).ausgefuehrt, 'teilweise');
  assert.equal(lateFields && JSON.parse(String(lateFields.Meldung)).grund, 'change_partial');
  // Der erste Aufruf scheitert: der zweite läuft trotzdem.
  const early = world({ config, failPatch: 500 });
  assert.equal((await early.post({ action: 'dial_enabled', value: false, confirm: true })).status, 502);
  // Zwei Aufrufe je Runde, zwei Runden.
  assert.equal(early.writes().length, 4);
});

test('#524 (G14, Graphify PR #566): Zeitüberschreitung beim Ausschalten mit doppeltem Schlüssel heißt „unklar“, nicht „nicht ausgeführt“', async () => {
  const w = world({ config: [['dial_enabled', 'true'], ['dial_enabled', 'true']], patchTimeout: true });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, code: 'change_unclear' });
  const fields = w.logs()[0].body.records[0].fields;
  assert.ok(String(fields.Kurztext).includes('Ausführung unklar'));
  assert.equal(JSON.parse(String(fields.Meldung)).ausgefuehrt, null);
});

test('#524 (G14, Graphify PR #566): Zeitüberschreitung in einem späteren Aufruf nach einem anderen Fehler heißt „unklar“', async () => {
  const config: [string, string][] = Array.from({ length: 20 }, () => ['dial_enabled', 'true']);
  // Erster Aufruf 429 (nicht geschrieben), zweiter läuft in die Zeitüberschreitung (kann noch ankommen).
  const w = world({ config, failPatch: 429, patchTimeoutFrom: 2 });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.deepEqual(await response.json(), { ok: false, code: 'change_unclear' });
  const fields = w.logs()[0].body.records[0].fields;
  assert.ok(String(fields.Kurztext).includes('Ausführung unklar'));
  assert.equal(JSON.parse(String(fields.Meldung)).ausgefuehrt, null);
});

test('#524 (G14, Graphify PR #566): doppelter Schlüssel über mehr als eine Seite: alle Seiten werden gelesen und ausgeschaltet', async () => {
  const config: [string, string][] = Array.from({ length: 5 }, () => ['dial_enabled', 'true']);
  const w = world({ config, pageRows: 2 });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 200);
  assert.deepEqual(w.writes()[0].body.records.map((r: { id: string }) => r.id), ['recCFG4', 'recCFG3', 'recCFG2', 'recCFG1', 'recCFG0']);
});

test('#524 (G14, Graphify PR #566): „zum Teil“ wird je Zeile (Record-ID) erkannt, nicht nach Position der zweiten Abfrage', async () => {
  // Zeile 0 war schon aus, Zeile 1 an. Das Schreiben scheitert ganz; die zweite Abfrage kommt umgekehrt zurück.
  // Nach Position verglichen sähe Zeile 0 („false“ an Position 1, dort stand vorher „true“) wie frisch ausgeschaltet aus.
  const w = world({ config: [['dial_enabled', 'false'], ['dial_enabled', 'true']], failPatch: 500, rereadReversed: true });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 502);
  const fields = w.logs()[0].body.records[0].fields;
  assert.ok(String(fields.Kurztext).includes('nicht ausgeführt'));
  assert.equal(JSON.parse(String(fields.Meldung)).ausgefuehrt, false);
});

test('#524 (G14, Graphify PR #566): scheitert ein Aufruf, schreibt die zweite Runde die noch offenen Zeilen und das Ausschalten gelingt', async () => {
  const config: [string, string][] = Array.from({ length: 11 }, () => ['dial_enabled', 'true']);
  // Der zweite Aufruf (die elfte Zeile, recCFG0) scheitert einmal. Die Prüfung sieht sie noch auf an und schreibt sie erneut.
  const w = world({ config, failPatchOnly: 2 });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 200);
  assert.equal(w.writes().length, 3);
  assert.deepEqual(w.writes()[2].body.records, [{ id: 'recCFG0', fields: { Wert: 'false' } }]);
  assert.ok(!String(w.logs()[0].body.records[0].fields.Kurztext).includes('ausgeführt:'));
});

test('#524 (G14, Graphify PR #566): eine Zeile, die erst nach dem Lesen dazukommt, wird in der zweiten Runde ausgeschaltet', async () => {
  const w = world({ config: [['dial_enabled', 'true'], ['dial_enabled', 'true']], lateRow: true });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 200);
  assert.deepEqual(w.writes()[1].body.records, [{ id: 'recCFGLATE', fields: { Wert: 'false' } }]);
});

test('#524 (G14, Graphify PR #566): gelingt die zweite Runde, ist aber der Stand danach nicht lesbar, heißt das „unklar“', async () => {
  const config: [string, string][] = Array.from({ length: 11 }, () => ['dial_enabled', 'true']);
  // Erste Runde: zweiter Aufruf scheitert. Zweite Runde: der Aufruf kommt durch. Die Prüfung danach scheitert.
  const w = world({ config, failPatchOnly: 2, failListFrom: 3 });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, code: 'change_unclear' });
  assert.equal(w.writes().length, 3);
  const fields = w.logs()[0].body.records[0].fields;
  assert.ok(String(fields.Kurztext).includes('Ausführung unklar'));
  assert.equal(JSON.parse(String(fields.Meldung)).ausgefuehrt, null);
});

test('#524 (G14, Graphify PR #566): angenommener Aufruf über Zeilen, die schon aus waren, ist kein Teilstand; „nicht ausgeführt“ ohne „→ false“', async () => {
  // Schreibreihenfolge ist umgekehrt: die zehn Zeilen recCFG10..recCFG1 sind schon aus, recCFG0 steht auf an.
  const config: [string, string][] = Array.from({ length: 11 }, (_, i) => ['dial_enabled', i === 0 ? 'true' : 'false']);
  // Der erste Aufruf (zehn Zeilen, ändert nichts) kommt durch, alle weiteren (die Zeile auf an) scheitern.
  const w = world({ config, failPatch: 500, failPatchFrom: 2 });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, code: 'airtable_error' });
  const fields = w.logs()[0].body.records[0].fields;
  assert.ok(String(fields.Kurztext).includes('nicht ausgeführt'));
  // Kein „→ false“: sonst zählte die Prüfung nach einem Einschalten (dialOffSince) diesen Eintrag als Ausschalten.
  assert.ok(!String(fields.Kurztext).includes('→ false'));
  assert.equal(JSON.parse(String(fields.Meldung)).ausgefuehrt, false);
});

test('#524 (G14, Graphify PR #566): schaltet jemand die Zeilen vor der Prüfung wieder ein, bleibt das Ausschalten im Eintrag sichtbar', async () => {
  const config: [string, string][] = Array.from({ length: 11 }, () => ['dial_enabled', 'true']);
  // Der erste Aufruf schaltet zehn Zeilen aus, alle weiteren scheitern; vor dem Lesen stehen alle wieder auf an.
  const w = world({ config, failPatch: 500, failPatchFrom: 2, restoreBeforeReread: true });
  const response = await w.post({ action: 'dial_enabled', value: false, confirm: true });
  assert.deepEqual(await response.json(), { ok: false, code: 'change_partial' });
  const fields = w.logs()[0].body.records[0].fields;
  // Mit „→ false“: so findet die Prüfung nach einem Einschalten (dialOffSince) dieses Ausschalten.
  assert.ok(String(fields.Kurztext).includes('nur zum Teil ausgeführt'));
  assert.ok(String(fields.Kurztext).includes('→ false'));
});
