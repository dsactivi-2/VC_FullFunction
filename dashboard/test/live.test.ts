// Tests für Stufe 2 (#67). Alle Antworten sind nachgestellt und fiktiv.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { loadLive, resetLiveForTests } from '../src/live.ts';

const NOW = new Date('2026-12-04T10:00:00.000Z');
beforeEach(() => resetLiveForTests());

function mock(routes: Record<string, unknown | number | 'throw'>) {
  const seen: { url: string; headers: Headers }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    seen.push({ url, headers: new Headers(init.headers) });
    const key = Object.keys(routes).find((k) => url.includes(k));
    const r = key ? routes[key] : 404;
    if (r === 'throw') throw new Error('offline');
    if (typeof r === 'number') return new Response('nein', { status: r });
    return new Response(JSON.stringify(r), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

// Erfundener Wert, zur Laufzeit gebaut: kein Schlüssel im Quelltext.
const FAKE_SECRET = ['nur', 'fuer', 'tests'].join('-').repeat(3);
const ENV = { LIVEKIT_URL: 'wss://lk.test', LIVEKIT_API_KEY: 'APITEST', LIVEKIT_API_SECRET: FAKE_SECRET, N8N_NAME_PREFIX: 'TEST', N8N_API_URL: 'https://n8n.test/', N8N_API_KEY: 'n8n-test', APIFY_TOKEN: 'apify-test', STRIPE_API_KEY: 'rk_test_x' };
const ROUTES = {
  'ListRooms': { rooms: [{ name: 'TEST-call-1', numParticipants: 2, creationTime: '1796378400' }] },
  '/api/v1/workflows': { data: [
    { id: 'w1', name: 'TEST Dispatcher', active: true },
    { id: 'w2', name: 'TEST Alt', active: false },
    { id: 'w3', name: 'TEST Archiv', active: false, isArchived: true },
    { id: 'w4', name: 'Fremd – Projekt', active: true },
  ] },
  '/api/v1/executions': { data: [
    { id: 'e3', workflowId: 'w1', status: 'success', startedAt: '2026-12-04T09:50:00.000Z' },
    { id: 'e2', workflowId: 'w1', status: 'error', startedAt: '2026-12-04T08:00:00.000Z' },
    { id: 'e1', workflowId: 'w1', status: 'error', startedAt: '2026-12-02T08:00:00.000Z' },
  ] },
  'api.apify.com': { data: { current: { monthlyUsageUsd: 4.2 }, limits: { maxMonthlyUsageUsd: 29 }, monthlyUsageCycle: { endAt: '2026-12-20T00:00:00.000Z' } } },
  'status=open': { data: [
    { amount_remaining: 99000, currency: 'eur', due_date: Date.parse('2026-12-01T00:00:00Z') / 1000 },
    { amount_remaining: 49000, currency: 'eur', due_date: Date.parse('2026-12-10T00:00:00Z') / 1000 },
  ] },
  'status=paid': { data: [{ id: 'in_1', amount_paid: 179000, currency: 'eur', status_transitions: { paid_at: Date.parse('2026-12-02T00:00:00Z') / 1000 } }] },
};

test('alle Quellen OK: Zahlen werden richtig verdichtet', async () => {
  const { fetchImpl, seen } = mock(ROUTES);
  const live = await loadLive(ENV, fetchImpl, NOW, 60_000);
  assert.equal(live.livekit.code, 'ok');
  assert.deepEqual([live.livekit.data!.activeRooms, live.livekit.data!.participants], [1, 2]);
  const lk = seen.find((s) => s.url.includes('ListRooms'))!;
  assert.ok(lk.url.startsWith('https://lk.test/twirp/'));
  assert.match(lk.headers.get('Authorization') ?? '', /^Bearer ey/);
  assert.ok(!JSON.stringify(live).includes(FAKE_SECRET));
  assert.equal(live.n8n.code, 'ok');
  assert.deepEqual([live.n8n.data!.active, live.n8n.data!.inactive, live.n8n.data!.errors24h], [1, 1, 1]);
  assert.equal(live.n8n.data!.workflows[0].lastStatus, 'success');
  assert.equal(live.apify.data!.usedUsd, 4.2);
  assert.equal(live.apify.data!.limitUsd, 29);
  assert.deepEqual(live.stripe.data!.open, { count: 2, amount: 1480 });
  assert.deepEqual(live.stripe.data!.overdue, { count: 1, amount: 990 });
  assert.deepEqual(live.stripe.data!.paidThisMonth, { count: 1, amount: 1790, partial: false });
  assert.equal(live.stripe.data!.testMode, true);
  assert.equal(seen.find((s) => s.url.includes('n8n.test'))!.headers.get('X-N8N-API-KEY'), 'n8n-test');
  assert.ok(!JSON.stringify(live).includes('apify-test') && !JSON.stringify(live).includes('rk_test_x'), 'keine Schlüssel in der Antwort');
});

test('fehlende Schlüssel: nicht eingerichtet, kein Aufruf', async () => {
  const { fetchImpl, seen } = mock(ROUTES);
  const live = await loadLive({}, fetchImpl, NOW, 60_000);
  assert.deepEqual([live.livekit.code, live.n8n.code, live.apify.code, live.stripe.code], ['not_configured', 'not_configured', 'not_configured', 'not_configured']);
  assert.equal(seen.length, 0);
});

test('Ausfall einer Quelle wird als Ausfall gezeigt, die anderen bleiben OK', async () => {
  const { fetchImpl } = mock({ ...ROUTES, 'api.apify.com': 'throw', 'status=open': 401 });
  const live = await loadLive(ENV, fetchImpl, NOW, 60_000);
  assert.equal(live.n8n.code, 'ok');
  assert.equal(live.apify.code, 'unreachable');
  assert.equal(live.apify.data, null);
  assert.equal(live.stripe.code, 'auth');
  assert.equal(live.stripe.status, 401);
});

test('Zwischenspeicher: innerhalb der TTL kein neuer Abruf', async () => {
  const { fetchImpl, seen } = mock(ROUTES);
  await loadLive(ENV, fetchImpl, NOW, 60_000);
  const n = seen.length;
  await loadLive(ENV, fetchImpl, new Date(NOW.getTime() + 30_000), 60_000);
  assert.equal(seen.length, n);
  await loadLive(ENV, fetchImpl, new Date(NOW.getTime() + 61_000), 60_000);
  assert.ok(seen.length > n);
});

/** n8n nachgestellt: filtert nach status, neueste zuerst, 250 je Seite. */
function n8nFetch(executions: { id: string; status: string }[], crashed: 'exact' | 'ignored' | 'rejected', seen: string[] = []) {
  return (async (raw: string) => {
    seen.push(raw);
    const url = new URL(raw);
    if (url.pathname.endsWith('/workflows')) return Response.json(ROUTES['/api/v1/workflows']);
    const status = url.searchParams.get('status');
    if (status === 'crashed' && crashed === 'rejected') return new Response('nein', { status: 400 });
    const list = executions.filter((e) => !status || (status === 'crashed' && crashed === 'ignored')
      || e.status === status || (status === 'error' && crashed !== 'exact' && e.status === 'crashed'));
    const from = Number(url.searchParams.get('cursor') ?? 0);
    return Response.json({ data: list.slice(from, from + 250), nextCursor: from + 250 < list.length ? String(from + 250) : null });
  }) as unknown as typeof fetch;
}
const N8N_ENV = { N8N_API_URL: ENV.N8N_API_URL, N8N_API_KEY: ENV.N8N_API_KEY, N8N_NAME_PREFIX: 'TEST' };
/** Ausführung Nr. i, je Minute eine, vom fremden Projekt w4, wenn nicht anders angegeben. */
const execution = (i: number, over: object = {}) => ({ id: String(100_000 - i), workflowId: 'w4', status: 'success', startedAt: new Date(NOW.getTime() - i * 60_000).toISOString(), ...over });

for (const crashed of ['exact', 'ignored', 'rejected'] as const) {
  test(`n8n: Fehler hinter Platz 250 zählen, jeder einmal (Filter crashed: ${crashed}, #640)`, async () => {
    const list = Array.from({ length: 1800 }, (_, i) => execution(i));
    list[300] = execution(300, { workflowId: 'w1', status: 'error' });
    list[700] = execution(700, { workflowId: 'w1', status: 'crashed' });
    list[1500] = execution(1500, { workflowId: 'w1', status: 'error' }); // älter als 24 Stunden
    const { n8n } = await loadLive(N8N_ENV, n8nFetch(list, crashed), NOW, 60_000);
    assert.deepEqual([n8n.code, n8n.data!.errors24h, n8n.data!.errorsPartial], ['ok', 2, false]);
    assert.equal(n8n.data!.workflows[0].lastRun, list[300].startedAt);
  });
}

test('n8n: blättert Fehler nur, bis 24 Stunden abgedeckt sind, und nennt den Deckel (#640)', async () => {
  const seen: string[] = [];
  const hourly = Array.from({ length: 1000 }, (_, i) => execution(i * 5, { workflowId: 'w1', status: 'error' }));
  const covered = await loadLive(N8N_ENV, n8nFetch(hourly, 'exact', seen), NOW, 60_000);
  assert.deepEqual([covered.n8n.data!.errors24h, covered.n8n.data!.errorsPartial], [289, false]);
  assert.equal(seen.filter((u) => u.includes('status=error')).length, 2);

  resetLiveForTests();
  const flood = Array.from({ length: 3000 }, (_, i) => execution(i / 10, { id: `f${i}`, workflowId: 'w1', status: 'error' }));
  const capped = await loadLive(N8N_ENV, n8nFetch(flood, 'exact'), NOW, 60_000);
  assert.deepEqual([capped.n8n.data!.errors24h, capped.n8n.data!.errorsPartial], [2500, true]);
});

/** Stripe nachgestellt: neueste Erstellung zuerst, 100 je Seite, Filter created[gte] wie in der API. */
function stripeFetch(paid: { id: string; created: number }[]) {
  return (async (raw: string) => {
    const query = new URL(raw).searchParams;
    if (query.get('status') !== 'paid') return Response.json({ data: [], has_more: false });
    const list = paid.filter((i) => i.created >= Number(query.get('created[gte]') ?? 0));
    const from = query.has('starting_after') ? list.findIndex((i) => i.id === query.get('starting_after')) + 1 : 0;
    return Response.json({ data: list.slice(from, from + 100), has_more: from + 100 < list.length });
  }) as unknown as typeof fetch;
}
const invoice = (i: number, created: string, paidAt: string) => ({ id: `in_${i}`, amount_paid: 1000, currency: 'eur', created: Date.parse(created) / 1000, status_transitions: { paid_at: Date.parse(paidAt) / 1000 } });

test('Stripe: „bezahlt diesen Monat“ zählt nach Zahlungsdatum und über 100 Rechnungen hinaus (#640)', async () => {
  const env = { STRIPE_API_KEY: ENV.STRIPE_API_KEY };
  const list = [
    ...Array.from({ length: 120 }, (_, i) => invoice(i, '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z')),
    invoice(200, '2026-11-20T00:00:00Z', '2026-12-01T00:00:00Z'), // im Vormonat erstellt, in diesem Monat bezahlt
    invoice(201, '2026-11-19T00:00:00Z', '2026-11-30T23:59:59Z'), // im Vormonat bezahlt
  ];
  const { stripe } = await loadLive(env, stripeFetch(list), NOW, 60_000);
  assert.deepEqual(stripe.data!.paidThisMonth, { count: 121, amount: 1210, partial: false });

  resetLiveForTests();
  const many = Array.from({ length: 1001 }, (_, i) => invoice(i, '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z'));
  const capped = await loadLive(env, stripeFetch(many), NOW, 60_000);
  assert.deepEqual(capped.stripe.data!.paidThisMonth, { count: 1000, amount: 10_000, partial: true });
});
