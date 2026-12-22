import { SignJWT } from 'jose';

// Stufe 2 (Issue #67): Live-Zustand direkt aus n8n, Apify und Stripe.
// Jede Quelle hat ihren eigenen Zustand. Fällt eine aus, zeigt das Dashboard genau das
// und nie "alles in Ordnung". Schlüssel bleiben im Worker; der Browser sieht nur Zahlen.

export type LiveCode = 'ok' | 'not_configured' | 'auth' | 'unreachable' | 'error';

export interface SourceState<T> {
  code: LiveCode;
  status: number;
  at: string;
  data: T | null;
}

export interface N8nData {
  active: number;
  inactive: number;
  errors24h: number;
  /** Seitendeckel erreicht: errors24h ist eine Untergrenze (#640). */
  errorsPartial: boolean;
  workflows: { id: string; name: string; active: boolean; lastRun: string | null; lastStatus: string; errors24h: number }[];
}
export interface ApifyData { usedUsd: number; limitUsd: number | null; cycleEnd: string | null }
export interface StripeData {
  testMode: boolean;
  open: { count: number; amount: number };
  overdue: { count: number; amount: number };
  /** partial: Seitendeckel erreicht, Zahl und Summe sind Untergrenzen (#640). */
  paidThisMonth: { count: number; amount: number; partial: boolean };
  currency: string;
}

export interface LivekitData {
  activeRooms: number;
  participants: number;
  rooms: { name: string; since: string | null; participants: number }[];
}

export interface Live {
  livekit: SourceState<LivekitData>;
  n8n: SourceState<N8nData>;
  apify: SourceState<ApifyData>;
  stripe: SourceState<StripeData>;
}

export interface LiveEnv {
  N8N_API_URL?: string;
  N8N_API_KEY?: string;
  /** Nur Workflows, deren Name so beginnt (z. B. "StepSales"); leer = alle. */
  N8N_NAME_PREFIX?: string;
  APIFY_TOKEN?: string;
  STRIPE_API_KEY?: string;
  LIVEKIT_URL?: string;
  LIVEKIT_API_KEY?: string;
  LIVEKIT_API_SECRET?: string;
}

const TIMEOUT_MS = 8000;
// Höchstens drei Listen je Abruf (n8n error und crashed, Stripe paid) plus fünf Einzelanfragen: 35 Subrequests, unter
// den 50 je Aufruf im kleinsten Cloudflare-Tarif (#640).
const MAX_PAGES = 10;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

async function getJson(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body?: string): Promise<any> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: body === undefined ? 'GET' : 'POST',
      body,
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(0);
  }
  if (!response.ok) {
    // Zur Fehlersuche: Pfad, Status, Server und Anfang der Antwort. Nie Header oder Schlüssel.
    const body = (await response.text().catch(() => '')).slice(0, 200);
    console.error(JSON.stringify({ message: 'live_http', path: new URL(url).host + new URL(url).pathname, status: response.status, server: response.headers.get('server'), body }));
    throw new HttpError(response.status);
  }
  return response.json();
}

/** Liest Seite für Seite, bis `next` keine Adresse mehr liefert. partial: Deckel erreicht, es gäbe noch mehr. */
async function getPages(fetchImpl: typeof fetch, first: string, headers: Record<string, string>, next: (body: any, rows: any[]) => string | null): Promise<{ rows: any[]; partial: boolean }> {
  const rows: any[] = [];
  let url: string | null = first;
  for (let page = 0; url && page < MAX_PAGES; page += 1) {
    const body = await getJson(fetchImpl, url, headers);
    const data: any[] = Array.isArray(body?.data) ? body.data : [];
    rows.push(...data);
    url = data.length ? next(body, data) : null;
  }
  return { rows, partial: url !== null };
}

async function run<T>(configured: boolean, now: Date, load: () => Promise<T>): Promise<SourceState<T>> {
  const at = now.toISOString();
  if (!configured) return { code: 'not_configured', status: 0, at, data: null };
  try {
    return { code: 'ok', status: 200, at, data: await load() };
  } catch (error) {
    const status = error instanceof HttpError ? error.status : -1;
    const code: LiveCode = status === 401 || status === 403 ? 'auth' : status === 0 ? 'unreachable' : 'error';
    console.error(JSON.stringify({ message: 'live_source', ok: false, status, error: error instanceof Error ? error.message : String(error) }));
    return { code, status: Math.max(0, status), at, data: null };
  }
}

const N8N_KEY_HEADER = 'X-N8N-API-KEY'; // gitleaks:allow (Header-Name, kein Schlüssel)
const FAILED = new Set(['error', 'crashed']);

export async function loadN8n(env: LiveEnv, fetchImpl: typeof fetch, now: Date): Promise<N8nData> {
  const base = (env.N8N_API_URL ?? '').replace(/\/+$/, '');
  // Header-Name laut n8n-API; der Wert kommt aus dem Worker-Secret, nie aus dem Code.
  const headers: Record<string, string> = {};
  headers[N8N_KEY_HEADER] = env.N8N_API_KEY ?? '';
  const since = now.getTime() - 24 * 3600_000;
  // startedAt fehlt, wenn eine Ausführung nie aus der Warteschlange kam.
  const time = (e: any) => Date.parse(e.startedAt ?? e.stoppedAt);
  // n8n liefert die neuesten zuerst: Ist die letzte Zeile einer Seite älter als 24 Stunden, ist der Zeitraum abgedeckt.
  const failedWith = (status: string) => {
    const first = `${base}/api/v1/executions?limit=250&includeData=false&status=${status}`;
    return getPages(fetchImpl, first, headers, (body, rows) =>
      (body.nextCursor && !(time(rows[rows.length - 1]) < since) ? `${first}&cursor=${encodeURIComponent(body.nextCursor)}` : null));
  };
  const [wf, ex, errors, crashed] = await Promise.all([
    getJson(fetchImpl, `${base}/api/v1/workflows?limit=250`, headers),
    getJson(fetchImpl, `${base}/api/v1/executions?limit=250&includeData=false`, headers),
    failedWith('error'),
    // Ältere n8n-Versionen lehnen "crashed" mit 400 ab; dort stecken Abstürze schon in status=error.
    failedWith('crashed').catch((error) => {
      if (error instanceof HttpError && error.status === 400) return { rows: [], partial: false };
      throw error;
    }),
  ]);
  // Nach id zusammenführen: Je nach n8n-Version liefern beide Abfragen dieselben Ausführungen.
  const failed = [...new Map([...errors.rows, ...crashed.rows].filter((e) => FAILED.has(e.status) && time(e) >= since).map((e) => [e.id, e])).values()];
  const executions: any[] = [...(Array.isArray(ex?.data) ? ex.data : []), ...failed];
  const workflows = (Array.isArray(wf?.data) ? wf.data : [])
    .filter((w: any) => !w.isArchived && String(w.name ?? '').startsWith(env.N8N_NAME_PREFIX ?? ''))
    .map((w: any) => {
      const mine = executions.filter((e) => e.workflowId === w.id);
      const last = mine.reduce<any>((a, e) => (!a || String(e.startedAt) > String(a.startedAt) ? e : a), null);
      const errors24h = failed.filter((e) => e.workflowId === w.id).length;
      return { id: String(w.id), name: String(w.name ?? ''), active: !!w.active, lastRun: last?.startedAt ?? null, lastStatus: String(last?.status ?? ''), errors24h };
    })
    .sort((a: any, b: any) => b.errors24h - a.errors24h || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  return {
    active: workflows.filter((w: any) => w.active).length,
    inactive: workflows.filter((w: any) => !w.active).length,
    errors24h: workflows.reduce((s: number, w: any) => s + w.errors24h, 0),
    errorsPartial: errors.partial || crashed.partial,
    workflows,
  };
}

export async function loadApify(env: LiveEnv, fetchImpl: typeof fetch): Promise<ApifyData> {
  const body = await getJson(fetchImpl, 'https://api.apify.com/v2/users/me/limits', { Authorization: `Bearer ${env.APIFY_TOKEN}` });
  const d = body?.data ?? {};
  const limit = Number(d.limits?.maxMonthlyUsageUsd);
  return {
    usedUsd: Number(d.current?.monthlyUsageUsd) || 0,
    limitUsd: Number.isFinite(limit) && limit > 0 ? limit : null,
    cycleEnd: d.monthlyUsageCycle?.endAt ?? null,
  };
}

export async function loadStripe(env: LiveEnv, fetchImpl: typeof fetch, now: Date): Promise<StripeData> {
  const headers = { Authorization: `Bearer ${env.STRIPE_API_KEY}` };
  const monthStart = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000);
  const paidUrl = 'https://api.stripe.com/v1/invoices?status=paid&limit=100';
  const [open, paid] = await Promise.all([
    getJson(fetchImpl, 'https://api.stripe.com/v1/invoices?status=open&limit=100', headers),
    // Stripe kann nicht nach dem Zahlungsdatum filtern, nur nach dem Erstellungsdatum: alle bezahlten lesen.
    // shortcut: die 1.000 zuletzt erstellten (MAX_PAGES), darüber "mindestens"; dann auf Events invoice.paid umstellen.
    getPages(fetchImpl, paidUrl, headers, (body, rows) => (body.has_more ? `${paidUrl}&starting_after=${rows[rows.length - 1].id}` : null)),
  ]);
  const openList: any[] = open?.data ?? [];
  const paidList = paid.rows.filter((i) => i.status_transitions?.paid_at >= monthStart);
  const nowSec = now.getTime() / 1000;
  const sum = (list: any[], field: string) => list.reduce((s, i) => s + (Number(i[field]) || 0), 0) / 100;
  const overdue = openList.filter((i) => i.due_date && i.due_date < nowSec);
  return {
    testMode: String(env.STRIPE_API_KEY).includes('_test_'),
    open: { count: openList.length, amount: sum(openList, 'amount_remaining') },
    overdue: { count: overdue.length, amount: sum(overdue, 'amount_remaining') },
    paidThisMonth: { count: paidList.length, amount: sum(paidList, 'amount_paid'), partial: paid.partial },
    currency: String(openList[0]?.currency ?? paidList[0]?.currency ?? 'eur').toUpperCase(),
  };
}

/**
 * Laufende Gespräche = aktive Räume (RoomService.ListRooms). Das Token ist 60 s gültig und darf
 * nur Räume auflisten (roomList), nicht beitreten oder ändern.
 */
export async function loadLivekit(env: LiveEnv, fetchImpl: typeof fetch): Promise<LivekitData> {
  const host = (env.LIVEKIT_URL ?? '').replace(/^wss:/, 'https:').replace(/\/+$/, '');
  const token = await new SignJWT({ video: { roomList: true } })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(env.LIVEKIT_API_KEY ?? '')
    .setSubject('stepsales-dashboard')
    .setNotBefore('0s')
    .setExpirationTime('60s')
    .sign(new TextEncoder().encode(env.LIVEKIT_API_SECRET ?? ''));
  const body = await getJson(fetchImpl, `${host}/twirp/livekit.RoomService/ListRooms`, { Authorization: `Bearer ${token}` }, '{}');
  const rooms = (Array.isArray(body?.rooms) ? body.rooms : [])
    .map((r: any) => {
      const sec = Number(r.creationTime ?? r.creation_time);
      return { name: String(r.name ?? ''), since: sec > 0 ? new Date(sec * 1000).toISOString() : null, participants: Number(r.numParticipants ?? r.num_participants) || 0 };
    })
    .sort((a: any, b: any) => String(a.since).localeCompare(String(b.since)));
  return { activeRooms: rooms.length, participants: rooms.reduce((s: number, r: any) => s + r.participants, 0), rooms };
}

let cache: { live: Live; at: number } | null = null;
export function resetLiveForTests(): void { cache = null; }

export async function loadLive(env: LiveEnv, fetchImpl: typeof fetch, now: Date, ttlMs: number): Promise<Live> {
  if (cache && now.getTime() - cache.at < ttlMs) return cache.live;
  const [livekit, n8n, apify, stripe] = await Promise.all([
    run(!!(env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET), now, () => loadLivekit(env, fetchImpl)),
    run(!!(env.N8N_API_URL && env.N8N_API_KEY), now, () => loadN8n(env, fetchImpl, now)),
    run(!!env.APIFY_TOKEN, now, () => loadApify(env, fetchImpl)),
    run(!!env.STRIPE_API_KEY, now, () => loadStripe(env, fetchImpl, now)),
  ]);
  const live = { livekit, n8n, apify, stripe };
  cache = { live, at: now.getTime() };
  return live;
}
