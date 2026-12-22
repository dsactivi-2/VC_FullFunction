import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';

import { createClient, TABLES } from '../src/airtable.ts';
import { handle, resetStateForTests } from '../src/index.ts';
import { makeEnv, makeKeys, mockAirtable, SECRET_MARKERS, type Keys } from './helpers.ts';

const START = new Date('2026-12-01T09:00:00.000Z');

let keys: Keys;
let token: string;
before(async () => {
  keys = await makeKeys();
  token = await keys.sign();
});
beforeEach(() => resetStateForTests());

function setup(envOver: Record<string, unknown> = {}) {
  const airtable = mockAirtable(START);
  const { env, assetRequests } = makeEnv(envOver);
  const sleeps: number[] = [];
  let now = START;
  const deps = {
    now: () => now,
    fetchImpl: airtable.fetchImpl,
    sleep: async (ms: number) => { sleeps.push(ms); },
    keyResolver: keys.resolver,
  };
  const get = (path: string, init: RequestInit = {}, withToken = true) =>
    handle(
      new Request(`https://dashboard.example.com${path}`, { ...init, headers: withToken ? { 'Cf-Access-Jwt-Assertion': token } : {} }),
      env,
      deps,
    );
  return { airtable, assetRequests, sleeps, get, advance: (seconds: number) => { now = new Date(now.getTime() + seconds * 1000); } };
}

test('ohne Anmeldung gibt es weder Oberfläche noch Daten, und Airtable wird nicht gefragt', async () => {
  const t = setup();
  for (const path of ['/', '/app.js', '/api/summary', '/api/live']) {
    const response = await t.get(path, {}, false);
    assert.equal(response.status, 403, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(t.assetRequests.length, 0);
  assert.equal(t.airtable.calls.length, 0);
});

test('ohne eingerichtete Zugangsprüfung bleibt alles gesperrt', async () => {
  const t = setup({ POLICY_AUD: '' });
  assert.equal((await t.get('/')).status, 503);
  assert.equal(t.assetRequests.length, 0);
});

test('angemeldet: Oberfläche mit Sicherheits-Headern', async () => {
  const t = setup();
  const response = await t.get('/');
  assert.equal(response.status, 200);
  assert.deepEqual(t.assetRequests, ['/']);
  assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('nur lesend: andere Methoden werden abgelehnt', async () => {
  const t = setup();
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal((await t.get('/api/summary', { method })).status, 405, method);
  }
  assert.equal(t.airtable.calls.length, 0);
  assert.equal((await t.get('/api/unbekannt')).status, 404);
});

test('Zusammenfassung: lesende Anfragen nacheinander, mit Abstand und Token', async () => {
  const t = setup();
  const response = await t.get('/api/summary');
  assert.equal(response.status, 200);
  const body = (await response.json()) as any;

  // Config, Kanäle, Leads (2 Seiten), Anrufe, Angebote, Zahlungen, Fehler-Log, Kampagnen
  assert.deepEqual(t.airtable.calls.map((c) => c.table), [
    TABLES.config, TABLES.channels, TABLES.leads, TABLES.leads, TABLES.calls, TABLES.offers, TABLES.payments, TABLES.errors, TABLES.campaigns,
  ]);
  assert.ok(t.airtable.calls.every((c) => c.method === 'POST' && c.authorization === 'Bearer test-token-kein-echter'));
  assert.deepEqual(t.sleeps, Array(8).fill(350));
  assert.equal(t.airtable.calls[3].body.offset, '1');

  assert.equal(body.viewer, 'denis@example.com');
  assert.deepEqual(body.source, { ok: true, stale: false, code: '', status: 0 });
  assert.deepEqual(body.lines, { configured: 2, requested: 2, hardLimit: 3, busy: 1, free: 1 });
  assert.equal(body.mode.state, 'stopped');
  assert.equal(body.mode.testOnly, true);
  assert.equal(body.calls.today.total, 2);
  assert.equal(body.queue.dialableNow, 1);
  assert.equal(body.review.items[0].firma, 'TEST Gesperrt KG');
  assert.equal(body.errors.open.error, 1);
  assert.equal(body.airtable.base, 'https://airtable.com/appTESTBASE0000000');
  assert.equal(body.airtable.canReview, false); // #288: ohne Schreib-Token nur Anzeige
  assert.deepEqual(body.airtable.pages, { review: 'pagVCDEMO00000015' }); // #288: Seite „Leads in Prüfung“ im Interface
});

test('Antwort enthält keine Telefonnummern, E-Mail-Adressen oder Config-Geheimnisse', async () => {
  const t = setup();
  const text = await (await t.get('/api/summary')).text();
  for (const marker of SECRET_MARKERS) assert.ok(!text.includes(marker), marker);
  assert.ok(!text.includes('test-token-kein-echter'));
});

test('Zwischenspeicher: innerhalb von 60 Sekunden keine neue Airtable-Anfrage', async () => {
  const t = setup();
  await t.get('/api/summary');
  const first = t.airtable.calls.length;
  t.advance(59);
  await t.get('/api/summary?scope=test');
  await t.get('/api/summary?scope=real');
  assert.equal(t.airtable.calls.length, first);
  t.advance(2);
  await t.get('/api/summary');
  assert.equal(t.airtable.calls.length, first * 2);
});

test('Filter: scope wird ausgewertet, Unbekanntes fällt auf alle zurück', async () => {
  const t = setup();
  const scopeOf = async (query: string) => ((await (await t.get(`/api/summary${query}`)).json()) as any);
  assert.equal((await scopeOf('?scope=real')).calls.today.total, 0);
  assert.equal((await scopeOf('?scope=test')).calls.today.total, 2);
  assert.equal((await scopeOf('?scope=%27;drop')).scope, 'all');
});

test('Airtable-Ausfall ohne Daten: Fehler statt leerer Zahlen, danach Pause', async () => {
  const t = setup();
  t.airtable.failWith = 429;
  const response = await t.get('/api/summary');
  assert.equal(response.status, 502);
  const body = (await response.json()) as any;
  assert.deepEqual(body.source, { ok: false, stale: false, code: 'rate_limit', status: 429 });
  assert.equal(body.lines, undefined);
  assert.equal(t.airtable.calls.length, 1); // nach dem ersten Fehler abgebrochen, kein Wiederholversuch

  t.advance(30);
  await t.get('/api/summary');
  assert.equal(t.airtable.calls.length, 1); // Airtable sperrt 30 Sekunden: nicht erneut fragen
  t.airtable.failWith = null;
  t.advance(6);
  assert.equal((await t.get('/api/summary')).status, 200);
});

test('Airtable-Ausfall mit älteren Daten: alte Daten, klar als veraltet markiert', async () => {
  const t = setup();
  await t.get('/api/summary');
  t.airtable.failWith = 500;
  t.advance(61);
  const response = await t.get('/api/summary');
  assert.equal(response.status, 200);
  const body = (await response.json()) as any;
  assert.deepEqual(body.source, { ok: false, stale: true, code: 'error', status: 500 });
  assert.equal(body.dataAt, START.toISOString());
  assert.equal(body.calls.today.total, 2);
});

test('fehlendes Airtable-Token: klare Meldung, keine Anfrage', async () => {
  const t = setup({ AIRTABLE_TOKEN: '' });
  const response = await t.get('/api/summary');
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as any).source.code, 'not_configured');
  assert.equal(t.airtable.calls.length, 0);
});

test('Sprache: Voreinstellung je Person aus ALLOWED_EMAILS, sonst Deutsch', async () => {
  const me = async (env: Record<string, unknown>) => ((await (await setup(env).get('/api/me')).json()) as any);
  assert.deepEqual(await me({}), { email: 'denis@example.com', lang: 'de' });
  assert.equal((await me({ ALLOWED_EMAILS: 'adel@example.com=bs, Denis@Example.com = en' })).lang, 'en');
  assert.equal((await me({ ALLOWED_EMAILS: 'denis@example.com,adel@example.com=bs' })).lang, 'de');
  assert.equal((await me({ ALLOWED_EMAILS: 'denis@example.com=xx' })).lang, 'de');
  assert.equal((await me({ ALLOWED_EMAILS: 'kaputt,,=,denis@example.com' })).lang, 'de');
  const t = setup();
  assert.equal((await t.get('/api/me', {}, false)).status, 403);
  await t.get('/api/me');
  assert.equal(t.airtable.calls.length, 0); // fragt Airtable nicht
});

test('Airtable-Client: Seitengrenze wird als gekürzt gemeldet', async () => {
  const airtable = mockAirtable(START);
  const client = createClient({ token: 'x', baseId: 'appTEST', apiUrl: 'https://airtable.test', spacingMs: 0, fetchImpl: airtable.fetchImpl, sleep: async () => {} });
  const one = await client.list(TABLES.leads, 'Leads', { fields: ['Firma'], maxPages: 1 });
  assert.deepEqual([one.records.length, one.truncated], [2, true]);
  const two = await client.list(TABLES.leads, 'Leads', { fields: ['Firma'], maxPages: 2 });
  assert.deepEqual([two.records.length, two.truncated], [3, false]);
});
