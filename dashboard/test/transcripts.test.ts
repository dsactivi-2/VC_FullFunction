// Seite „Gespräche“ und Transkripte (#483): Ablage lesen, Worker-Adressen /api/calls und /api/transcript.
// Alle Daten sind fiktiv; die Ablage ist ein Nachbau im Speicher.
import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';

import { TABLES } from '../src/airtable.ts';
import { handle, resetStateForTests } from '../src/index.ts';
import {
  parseTranscript, readTranscript, TRANSCRIPT_ITEMS_LIMIT, TRANSCRIPT_MAX_BYTES, TRANSCRIPT_TEXT_LIMIT, transcriptKey, type TranscriptStore,
} from '../src/transcripts.ts';
import { makeEnv, makeKeys, mockAirtable, SECRET_MARKERS, type Keys } from './helpers.ts';

const START = new Date('2026-12-01T09:00:00.000Z');
const CALL_ID = 'call-TESTCALL1-abc1';
const KEY = `transkripte/v1/${CALL_ID}.json`;
const SPOKEN = 'TEST Wortlaut des Gesprächs';
const file = (over: Record<string, unknown> = {}) => JSON.stringify({
  version: 1, call_id: CALL_ID, agent: 'stepsales-gptlive', started_at: '2026-12-01T08:30:00.000Z', ended_at: '2026-12-01T08:33:04.000Z', test: true,
  items: [
    { role: 'agent', text: 'TEST Guten Tag, hier ist die Agentin.', at: '2026-12-01T08:30:02.000Z' },
    { role: 'user', text: SPOKEN, at: '2026-12-01T08:30:09.000Z' },
    { role: 'tool', text: 'save_call_result', at: null },
  ],
  ...over,
});

/** Ablage im Speicher; merkt sich jeden gelesenen Schlüssel. */
function fakeStore(objects: Record<string, string>, options: { fail?: boolean; size?: number } = {}) {
  const keys: string[] = [];
  const store: TranscriptStore = {
    get: async (key) => {
      keys.push(key);
      if (options.fail) throw new Error('TEST Ablage nicht erreichbar');
      const text = objects[key];
      return text === undefined ? null : { size: options.size ?? text.length, text: async () => text };
    },
  };
  return { store, keys };
}

// ---- Schlüssel und Prüfung der Datei ----

test('Schlüssel: nur aus einer Call-ID, die wie eine aussieht', () => {
  assert.equal(transcriptKey(CALL_ID), KEY);
  for (const bad of ['', 'ab', '../geheim', 'call/1', 'call 1', 'call-1.json', '-call-1', 'a'.repeat(121)]) assert.equal(transcriptKey(bad), null, bad);
});

test('Datei: Einträge mit bekannter Rolle und Text; alles andere fällt weg', () => {
  const parsed = parseTranscript(file({ items: [
    { role: 'agent', text: 'TEST eins', at: '2026-12-01T08:30:02.000Z' },
    { role: 'system', text: 'TEST Anweisung' }, { role: 'user', text: '   ' }, { role: 'user' }, null, 'text',
    { role: 'user', text: 'TEST zwei', at: 'kein Datum' },
  ] }), CALL_ID);
  assert.deepEqual(parsed, { items: [
    { role: 'agent', text: 'TEST eins', at: '2026-12-01T08:30:02.000Z' }, { role: 'user', text: 'TEST zwei', at: null },
  ], itemCount: 2 });
});

test('Datei: falsche Version, fremde Call-ID, kein JSON oder keine Liste gelten als nicht lesbar', () => {
  assert.equal(parseTranscript(file({ version: 2 }), CALL_ID), null);
  assert.equal(parseTranscript(file({ call_id: 'call-ANDERER-0001' }), CALL_ID), null);
  assert.equal(parseTranscript(file({ items: 'text' }), CALL_ID), null);
  for (const text of ['', 'kein json', '[]', 'null', '"text"']) assert.equal(parseTranscript(text, CALL_ID), null, text);
});

test('Datei: lange Texte und lange Gespräche werden gekürzt, die Zahl der Einträge bleibt', () => {
  const items = Array.from({ length: TRANSCRIPT_ITEMS_LIMIT + 5 }, () => ({ role: 'user', text: 'x'.repeat(TRANSCRIPT_TEXT_LIMIT + 10) }));
  const parsed = parseTranscript(file({ items }), CALL_ID);
  assert.equal(parsed?.items.length, TRANSCRIPT_ITEMS_LIMIT);
  assert.equal(parsed?.itemCount, TRANSCRIPT_ITEMS_LIMIT + 5);
  assert.equal(parsed?.items[0].text.length, TRANSCRIPT_TEXT_LIMIT);
});

test('Lesen: jeder Fall hat einen Zustand, und ohne gültige Call-ID wird die Ablage nicht gefragt', async () => {
  const ok = fakeStore({ [KEY]: file() });
  const read = await readTranscript(ok.store, CALL_ID);
  assert.deepEqual([read.state, read.items.length, read.itemCount], ['ok', 3, 3]);
  assert.deepEqual(ok.keys, [KEY]);

  assert.equal((await readTranscript(undefined, CALL_ID)).state, 'not_configured');
  assert.equal((await readTranscript(fakeStore({}).store, CALL_ID)).state, 'missing');
  assert.equal((await readTranscript(fakeStore({ [KEY]: 'kaputt' }).store, CALL_ID)).state, 'invalid');
  assert.equal((await readTranscript(fakeStore({ [KEY]: file() }, { size: TRANSCRIPT_MAX_BYTES + 1 }).store, CALL_ID)).state, 'invalid');
  assert.equal((await readTranscript(fakeStore({}, { fail: true }).store, CALL_ID)).state, 'error');

  const none = fakeStore({ [KEY]: file() });
  for (const bad of ['', '../x']) assert.equal((await readTranscript(none.store, bad)).state, 'no_call_id');
  assert.deepEqual(none.keys, []);
});

// ---- Worker ----

let keys: Keys;
let token: string;
before(async () => {
  keys = await makeKeys();
  token = await keys.sign();
});
beforeEach(() => resetStateForTests());


/** Nachbau mit Record-IDs in der Form von Airtable. */
function setupWithCalls(objects: Record<string, string> | null = { [KEY]: file() }, storeOptions: { fail?: boolean } = {}) {
  const airtable = mockAirtable(START, (data) => {
    data[TABLES.calls] = [[
      { id: 'recTESTCALL000001', fields: { Start: '2026-12-01T08:30:00.000Z', Ergebnis: 'offer_promised', Agent: 'stepsales-gptlive', Testdaten: true, Kampagne: ['recTESTKAMPAGNE1'], Lead: ['recTESTLEAD000001'], Typ: 'erstgespraech', 'Dauer Sek': 184, Zusammenfassung: 'TEST Gesprächsinhalt', 'Call-ID': CALL_ID } },
      { id: 'recTESTCALL000002', fields: { Start: '2026-12-01T08:40:00.000Z', Ergebnis: 'no_answer', Agent: 'stepsales-gptlive', Testdaten: true, Lead: ['recTESTLEAD000002'], Typ: 'erstgespraech', 'Anrufer-Nummer': '+4930123456789' } },
      { id: 'recTESTCALL000003', fields: { Start: '2026-12-01T08:50:00.000Z', Ergebnis: 'no_answer', Agent: 'stepsales-gptlive', Testdaten: false, Typ: 'erstgespraech', 'Call-ID': 'call-ECHT-0001' } },
    ]];
  });
  const fake = objects ? fakeStore(objects, storeOptions) : null;
  const { env } = makeEnv(fake ? { TRANSCRIPTS: fake.store } : {});
  const logs: string[] = [];
  const deps = { now: () => START, fetchImpl: airtable.fetchImpl, sleep: async () => {}, keyResolver: keys.resolver };
  const get = async (path: string, init: RequestInit = {}, withToken = true) => {
    const original = console.log;
    console.log = (line: unknown) => { logs.push(String(line)); };
    try {
      return await handle(new Request(`https://dashboard.example.com${path}`, { ...init, headers: withToken ? { 'Cf-Access-Jwt-Assertion': token } : {} }), env, deps);
    } finally {
      console.log = original;
    }
  };
  return { airtable, logs, get, body: async (path: string) => (await (await get(path)).json()) as any, storeKeys: () => fake?.keys ?? [] };
}
const TRANSCRIPT = '/api/transcript?id=recTESTCALL000001';

test('ohne Anmeldung gibt es weder die Liste noch ein Transkript; nur lesend', async () => {
  const t = setupWithCalls();
  for (const path of ['/api/calls', TRANSCRIPT]) {
    assert.equal((await t.get(path, {}, false)).status, 403, path);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await t.get(path, { method })).status, 405, `${method} ${path}`);
  }
  assert.equal(t.airtable.calls.length, 0);
  assert.deepEqual(t.storeKeys(), []);
});

test('Gespräche: Eckdaten der Anrufe, neueste zuerst, ohne Call-ID, Nummer und Zusammenfassung', async () => {
  const t = setupWithCalls();
  const response = await t.get('/api/calls');
  assert.equal(response.status, 200);
  const text = await response.text();
  const body = JSON.parse(text);
  assert.deepEqual([body.page, body.scope, body.total, body.storeConfigured, body.callsTruncated], ['calls', 'all', 3, true, false]);
  assert.deepEqual(body.calls.map((c: any) => [c.id, c.firma, c.campaignName, c.outcome, c.durationSec, c.hasCallId, c.test]), [
    ['recTESTCALL000003', '', '', 'no_answer', null, true, false],
    ['recTESTCALL000002', 'TEST Beispiel AG', '', 'no_answer', null, false, true],
    ['recTESTCALL000001', 'TEST Musterbau GmbH', 'TEST Kampagne Eins', 'offer_promised', 184, true, true],
  ]);
  for (const marker of [...SECRET_MARKERS, 'TEST Gesprächsinhalt', CALL_ID, 'call-ECHT-0001', SPOKEN]) assert.ok(!text.includes(marker), marker);
  // Die Liste liest die Ablage nicht.
  assert.deepEqual(t.storeKeys(), []);
});

test('Gespräche: eine Call-ID, aus der kein Schlüssel entsteht, bekommt kein „Lesen“', async () => {
  // Graphify, PR #484
  const airtable = mockAirtable(START, (data) => {
    data[TABLES.calls] = [[
      { id: 'recTESTCALL000001', fields: { Start: '2026-12-01T08:30:00.000Z', Ergebnis: 'no_answer', Testdaten: true, 'Call-ID': '../geheim' } },
      { id: 'recTESTCALL000002', fields: { Start: '2026-12-01T08:40:00.000Z', Ergebnis: 'no_answer', Testdaten: true, 'Call-ID': CALL_ID } },
    ]];
  });
  const { env } = makeEnv({ TRANSCRIPTS: fakeStore({}).store });
  const deps = { now: () => START, fetchImpl: airtable.fetchImpl, sleep: async () => {}, keyResolver: keys.resolver };
  const response = await handle(new Request('https://dashboard.example.com/api/calls', { headers: { 'Cf-Access-Jwt-Assertion': token } }), env, deps);
  const body = (await response.json()) as any;
  assert.deepEqual(body.calls.map((c: any) => [c.id, c.hasCallId]), [['recTESTCALL000002', true], ['recTESTCALL000001', false]]);
});

test('Gespräche folgen dem Filter Echtdaten, Testdaten', async () => {
  const t = setupWithCalls();
  assert.deepEqual((await t.body('/api/calls?scope=real')).calls.map((c: any) => c.id), ['recTESTCALL000003']);
  assert.deepEqual((await t.body('/api/calls?scope=test')).calls.map((c: any) => c.id), ['recTESTCALL000002', 'recTESTCALL000001']);
});

test('Gespräche ohne angeschlossene Ablage: die Liste bleibt, und sie sagt es', async () => {
  const t = setupWithCalls(null);
  const body = await t.body('/api/calls');
  assert.deepEqual([body.total, body.storeConfigured], [3, false]);
  assert.equal((await t.body(TRANSCRIPT)).state, 'not_configured');
});

test('Transkript: Einträge des Anrufs; der Schlüssel entsteht aus Anrufe.Call-ID', async () => {
  const t = setupWithCalls();
  const body = await t.body(TRANSCRIPT);
  assert.deepEqual([body.page, body.state, body.itemCount, body.call.id, body.call.firma], ['transcript', 'ok', 3, 'recTESTCALL000001', 'TEST Musterbau GmbH']);
  assert.deepEqual(body.items.map((i: any) => [i.role, i.text]), [
    ['agent', 'TEST Guten Tag, hier ist die Agentin.'], ['user', SPOKEN], ['tool', 'save_call_result'],
  ]);
  assert.deepEqual(t.storeKeys(), [KEY]);
});

test('Transkript: eine Anfrage kann keinen eigenen Schlüssel mitgeben', async () => {
  const t = setupWithCalls({ [KEY]: file(), 'transkripte/v1/call-FREMD-0001.json': file({ call_id: 'call-FREMD-0001' }) });
  for (const path of [`${TRANSCRIPT}&key=transkripte/v1/call-FREMD-0001.json`, `${TRANSCRIPT}&call_id=call-FREMD-0001`, `${TRANSCRIPT}&callId=call-FREMD-0001`]) {
    assert.equal((await t.body(path)).state, 'ok', path);
  }
  assert.deepEqual([...new Set(t.storeKeys())], [KEY]);
});

test('Transkript: ungültige ID 400, unbekannter Anruf 404, jeweils ohne Zugriff auf die Ablage', async () => {
  const t = setupWithCalls();
  for (const path of ['/api/transcript', '/api/transcript?id=', '/api/transcript?id=call-TESTCALL1-abc1', '/api/transcript?id=recTESTCALL1']) {
    assert.equal((await t.get(path)).status, 400, path);
  }
  assert.equal((await t.get('/api/transcript?id=recUNBEKANNT00001')).status, 404);
  assert.deepEqual(t.storeKeys(), []);
});

test('Transkript folgt dem Filter: ein Testgespräch ist unter „Echtdaten“ nicht lesbar', async () => {
  const t = setupWithCalls();
  assert.equal((await t.get(`${TRANSCRIPT}&scope=real`)).status, 404);
  assert.deepEqual(t.storeKeys(), []);
  assert.equal((await t.body(`${TRANSCRIPT}&scope=test`)).state, 'ok');
});

test('Transkript: kein Eintrag in der Ablage, Anruf ohne Call-ID, Ablage nicht erreichbar', async () => {
  assert.equal((await setupWithCalls({}).body(TRANSCRIPT)).state, 'missing');
  const noId = setupWithCalls();
  const body = await noId.body('/api/transcript?id=recTESTCALL000002');
  assert.deepEqual([body.state, body.items], ['no_call_id', []]);
  assert.deepEqual(noId.storeKeys(), []);
  const down = await setupWithCalls({}, { fail: true }).get(TRANSCRIPT);
  assert.equal(down.status, 200);
  assert.equal(((await down.json()) as any).state, 'error');
});

test('Transkript: das Log nennt, wer welchen Anruf geöffnet hat, aber nichts vom Inhalt und keine Call-ID', async () => {
  const t = setupWithCalls();
  await t.get(TRANSCRIPT);
  const line = t.logs.map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find((l) => l.message === 'transcript_read');
  assert.deepEqual([line?.call, line?.state, line?.items], ['recTESTCALL000001', 'ok', 3]);
  assert.ok(typeof line?.viewer === 'string' && line.viewer.includes('@'));
  const all = t.logs.join('\n');
  for (const marker of [SPOKEN, 'TEST Guten Tag', CALL_ID, KEY]) assert.ok(!all.includes(marker), marker);
});

test('Historie eines Leads: weiter ohne Call-ID', async () => {
  const t = setupWithCalls();
  const text = await (await t.get('/api/lead?id=recTESTLEAD000001')).text();
  assert.ok(!text.includes(CALL_ID) && !text.includes('callId'), text.slice(0, 200));
});
