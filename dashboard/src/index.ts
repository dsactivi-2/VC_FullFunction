// StepSales Kommandozentrale, Stufe 1 (ADR-0019, Issue #63).
// Der Worker läuft vor jeder Datei (run_worker_first): ohne gültiges
// Access-Token gibt es weder Daten noch die Oberfläche.

import { authenticate, type AccessEnv } from './access.ts';
import { AirtableError, createClient, INTERFACE_PAGES, loadRaw, TABLES } from './airtable.ts';
import { loadLive, resetLiveForTests, type LiveEnv } from './live.ts';
import { hardLimitOf, LEAD_RULES_TABLE, parseControl, runControl } from './control.ts';
import { isStaleReview, runReview } from './review.ts';
import { buildSummary } from './summary.ts';
import type { Lang, Raw, Scope } from './types.ts';
import { handleOpenProposals, handlePage, resetPagesForTests, type PageEnv, type PageSource } from './page-routes.ts';
import { INFLIGHT_WAIT_MS, shareInflight } from './inflight.ts';

// Wrangler models the config defaults as string literals. The entry point accepts
// runtime overrides but deliberately forwards only the local fixture bindings.
type AssetBinding = Pick<Env['ASSETS'], 'fetch'>;
interface DemoBindings {
  ASSETS: AssetBinding;
  DEV_NO_AUTH?: string;
  AIRTABLE_API_URL?: string;
}
interface HandlerEnv extends AccessEnv, PageEnv, LiveEnv {
  ASSETS: AssetBinding;
  AIRTABLE_WRITE_TOKEN?: string;
}

type KeyResolver = Parameters<typeof authenticate>[2];

export interface Deps {
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  keyResolver?: KeyResolver;
  /** Nur für Tests: wie lange eine Anfrage höchstens auf den laufenden Abruf einer anderen wartet. */
  inflightWaitMs?: number;
}

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  // Betriebsdaten: nirgends zwischenspeichern, auch nicht im Browser.
  'Cache-Control': 'no-store',
};

/** Abstand zwischen Airtable-Anfragen: höchstens 3 pro Sekunde, damit dem Dispatcher Luft bleibt. */
const SPACING_MS = 350;
/** Nach einem 429 sperrt Airtable die Base 30 Sekunden; so lange fragt das Dashboard nicht erneut. */
const BACKOFF_429_MS = 35_000;
const BACKOFF_ERROR_MS = 15_000;

// Zwischenspeicher je Worker-Instanz. Enthält nur die bereits reduzierten Daten und ist für
// alle angemeldeten Personen gleich; ohne Anmeldung kommt niemand an diese Stelle.
let cache: { raw: Raw; at: number } | null = null;
let retryNotBefore = 0;
let lastError: SourceError = { code: '', status: 0 };
/** Eigene Sperre für die Auswahl der Steuerung, damit ein Fehler dort die Übersicht nicht aufhält. */
let optionsNotBefore = 0;
/**
 * Bis wann die Auswahl `auth` meldet: nach 401/403 bleibt ein abgelehnter Lese-Token sichtbar, auch wenn zur selben
 * Zeit eine längere Sperre aus einem anderen Grund läuft (#221).
 */
let optionsAuthUntil = 0;

/** Fehler als Code; die Oberfläche übersetzt ihn (public/i18n.js, Schlüssel source.*). */
type SourceError = { code: '' | 'rate_limit' | 'auth' | 'unreachable' | 'error' | 'not_configured'; status: number };
const NO_ERROR: SourceError = { code: '', status: 0 };
const LANGS: readonly Lang[] = ['de', 'en', 'bs'];

/** Für page-routes.ts (#222): derselbe Grundstand und dieselbe Pause nach einem Fehler wie die Übersicht. */
const pageSource = (env: HandlerEnv, deps: Deps): PageSource => ({
  raw: (now) => currentRaw(env, deps, now),
  pausedBy: (nowMs) => (nowMs < retryNotBefore ? lastError : null),
  // Der gemeldete Fehler gehört zur längsten laufenden Pause: Eine kürzere oder gleich lange Pause (zwei Abrufe
  // zur selben Zeit, der zweite scheitert milder oder gleich) ändert weder das Ende noch den Fehler.
  pause: (until, error) => pauseBase(until, error as SourceError),
});

/**
 * Gemeinsame Pause nach einem Fehler, für Übersicht, Seiten und die Auswahl der Steuerung. Die längste laufende
 * Pause gilt mit ihrem Grund: Eine kürzere oder gleich lange ändert weder das Ende noch den Fehler (#221).
 */
function pauseBase(until: number, error: SourceError): void {
  if (until <= retryNotBefore) return;
  retryNotBefore = until;
  lastError = error;
}

export function resetStateForTests(): void {
  cache = null;
  retryNotBefore = 0;
  optionsNotBefore = 0;
  optionsAuthUntil = 0;
  lastError = NO_ERROR;
  resetLiveForTests();
  resetPagesForTests();
}

function respond(body: BodyInit | null, init: ResponseInit & { headers?: Record<string, string> } = {}): Response {
  return new Response(body, { ...init, headers: { ...SECURITY_HEADERS, ...init.headers } });
}

const json = (data: unknown, status = 200): Response =>
  respond(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

const log = (level: 'log' | 'error', data: Record<string, unknown>): void => console[level](JSON.stringify(data));

/** Die Zeit jetzt, in Millisekunden: für Sperren, die ab der Antwort von Airtable zählen. */
const clock = (deps: Deps): number => (deps.now ?? (() => new Date()))().getTime();

async function currentRaw(env: HandlerEnv, deps: Deps, now: Date): Promise<{ raw: Raw | null; error: SourceError }> {
  type Result = { raw: Raw | null; error: SourceError };
  const ttlMs = Math.max(15, Number(env.CACHE_TTL_SECONDS) || 60) * 1000;
  const nowMs = now.getTime();

  // Vor dem Lesen und nach jedem Warten: Zwischenspeicher und Pause neu ansehen (wie refresh() in page-routes.ts).
  const settled = (): Result | undefined => {
    if (cache && nowMs - cache.at < ttlMs) return { raw: cache.raw, error: NO_ERROR };
    // Die Pause gegen die Uhr von jetzt prüfen, nicht gegen den Beginn der Anfrage: Nach dem Warten auf einen
    // laufenden Abruf kann eine inzwischen gesetzte Pause schon wieder vorbei sein (#222).
    if (clock(deps) < retryNotBefore) return { raw: cache?.raw ?? null, error: lastError };
    return undefined;
  };
  // Der Abruf scheitert nie (Fehler werden zu { raw, error }) und führt Zwischenspeicher, Pause und Log selbst:
  // Wer sich an einen laufenden Abruf hängt, bekommt dasselbe Ergebnis, stempelt den Zwischenspeicher nicht mit
  // der eigenen Zeit und schreibt keine zweite Zeile mit `requests: 0` ins Log (#222).
  const job = async (): Promise<Result> => {
    const client = createClient({
      token: env.AIRTABLE_TOKEN,
      baseId: env.AIRTABLE_BASE_ID,
      apiUrl: env.AIRTABLE_API_URL,
      spacingMs: SPACING_MS,
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
    });
    try {
      const raw = await loadRaw(client, now);
      cache = { raw, at: nowMs };
      // Läuft inzwischen eine Pause aus einer anderen Anfrage (zum Beispiel ein 429 der Auswahl), bleibt ihr Grund stehen.
      if (clock(deps) >= retryNotBefore) lastError = NO_ERROR;
      log('log', { message: 'airtable_refresh', ok: true, requests: client.requests, truncated: raw.truncated });
      return { raw, error: NO_ERROR };
    } catch (error) {
      const status = error instanceof AirtableError ? error.status : -1;
      const failure: SourceError = {
        code: status === 429 ? 'rate_limit' : status === 401 || status === 403 ? 'auth' : status === 0 ? 'unreachable' : 'error',
        status: Math.max(0, status),
      };
      // Die Sperre zählt ab der Antwort, nicht ab dem Beginn der Anfrage: Airtable sperrt ab dem 429 (#221).
      // Eine längere Pause, die inzwischen eine andere Anfrage gesetzt hat, bleibt mit ihrem Grund bestehen.
      pauseBase(clock(deps) + (status === 429 ? BACKOFF_429_MS : BACKOFF_ERROR_MS), failure);
      log('error', {
        message: 'airtable_refresh', ok: false, status, requests: client.requests,
        error: error instanceof Error ? error.message : String(error),
      });
      // Gemeldet wird der Grund der laufenden Pause: Sperrt inzwischen ein 429 länger, nennt auch diese Antwort das Limit.
      return { raw: cache?.raw ?? null, error: lastError };
    }
  };
  // Liest gerade eine andere Anfrage den Grundstand, auf deren Ergebnis warten statt selbst zu lesen (inflight.ts).
  return shareInflight('raw', deps.inflightWaitMs ?? INFLIGHT_WAIT_MS, job, settled);
}

async function summary(request: Request, env: HandlerEnv, deps: Deps, viewer: string): Promise<Response> {
  if (!env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) {
    return json({ source: { ok: false, stale: false, code: 'not_configured', status: 0 }, viewer }, 503);
  }
  const requested = new URL(request.url).searchParams.get('scope');
  const scope: Scope = requested === 'real' || requested === 'test' ? requested : 'all';
  const now = (deps.now ?? (() => new Date()))();
  const { raw, error } = await currentRaw(env, deps, now);
  const source = { ok: !error.code, stale: !!error.code && !!raw, code: error.code, status: error.status };
  if (!raw) return json({ source, viewer }, 502);
  return json({
    ...buildSummary(raw, now, scope),
    viewer,
    source,
    airtable: {
      base: `https://airtable.com/${env.AIRTABLE_BASE_ID}`, tables: { leads: TABLES.leads, errors: TABLES.errors },
      // #288: Seite „Leads in Prüfung“ im Airtable-Interface; dort wird freigegeben und abgelehnt.
      pages: { review: INTERFACE_PAGES.review },
      // #288: Knöpfe „Freigeben“ und „Ablehnen“ nur mit Schreib-Token
      canReview: !!(env as unknown as { AIRTABLE_WRITE_TOKEN?: string }).AIRTABLE_WRITE_TOKEN,
    },
  });
}

/** Auswahl für Voice Control: laufende oder pausierte Kampagnen und alle Lead-Regeln. Liest mit dem Lese-Token. */
async function controlOptions(env: HandlerEnv, deps: Deps): Promise<Response> {
  if (!env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) return json({ ok: false, code: 'not_configured' }, 503);
  // Dieselbe Sperre wie die Übersicht: nach einem 429 oder Fehler nicht erneut fragen.
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  if (nowMs < Math.max(retryNotBefore, optionsNotBefore)) {
    // `auth` gilt auch, wenn die Sperre aus der Übersicht stammt und dort der Lese-Token abgelehnt wurde (#221).
    const auth = nowMs < optionsAuthUntil || (nowMs < retryNotBefore && lastError.code === 'auth');
    return json({ ok: false, code: auth ? 'auth' : 'backoff' }, 503);
  }
  const client = createClient({
    token: env.AIRTABLE_TOKEN, baseId: env.AIRTABLE_BASE_ID, apiUrl: env.AIRTABLE_API_URL,
    spacingMs: SPACING_MS, fetchImpl: deps.fetchImpl, sleep: deps.sleep,
  });
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  try {
    const config = await client.list(TABLES.config, 'Config', {
      fields: ['Schlüssel', 'Wert'],
      filterByFormula: "OR({Schlüssel}='dial_enabled', {Schlüssel}='max_parallel_calls', {Schlüssel}='max_parallel_hard_limit', {Schlüssel}='hormones_enabled')",
      maxPages: 1,
    });
    // Bei doppeltem Schlüssel gilt die letzte Zeile, wie im Dispatcher („Gate“) und in der Übersicht (#524, G14).
    const cfg = (key: string): string => str(config.records.filter((r) => r.fields['Schlüssel'] === key).at(-1)?.fields['Wert']).trim();
    const campaigns = await client.list(TABLES.campaigns, 'Kampagnen', {
      fields: ['Kampagnen-ID', 'Kampagne', 'Status'], filterByFormula: "OR({Status}='Aktiv', {Status}='Pausiert')", maxPages: 3,
    });
    const rules = await client.list(LEAD_RULES_TABLE, 'Lead-Regeln', { fields: ['Regel', 'Aktiv', 'Scraping aktiv'], maxPages: 3 });
    return json({
      ok: true,
      writable: !!(env as unknown as { AIRTABLE_WRITE_TOKEN?: string }).AIRTABLE_WRITE_TOKEN,
      dialEnabled: cfg('dial_enabled') === 'true',
      lines: Number(cfg('max_parallel_calls')) || 0,
      hardLimit: hardLimitOf(cfg('max_parallel_hard_limit')),
      // #360: Hormon-Modul. Bekannt nur bei genau einer Zeile, wie beim Schreiben (doppelt = 409);
      // sonst zeigt die Karte nur einen Hinweis statt eines Knopfs, der nicht speichern kann.
      hormonesKnown: config.records.filter((r) => r.fields['Schlüssel'] === 'hormones_enabled').length === 1,
      hormones: cfg('hormones_enabled') === 'true',
      truncated: campaigns.truncated || rules.truncated,
      campaigns: campaigns.records.map(({ id, fields: f }) => ({ id, name: str(f['Kampagne']) || str(f['Kampagnen-ID']) || id, status: str(f['Status']) })),
      rules: rules.records.map(({ id, fields: f }) => ({ id, name: str(f['Regel']) || id, active: f['Aktiv'] === true, scraping: f['Scraping aktiv'] === true })),
    });
  } catch (error) {
    const status = error instanceof AirtableError ? error.status : -1;
    // 401/403 heißt wie in der Übersicht `auth` (Lese-Token abgelehnt), nicht allgemein `airtable_error`.
    const code = status === 429 ? 'rate_limit' : status === 401 || status === 403 ? 'auth' : 'airtable_error';
    // Die Sperre zählt ab der Antwort (#221). Die längste Sperre gilt; `auth` hat eine eigene Frist und geht
    // deshalb nicht verloren, wenn eine gleichzeitig scheiternde Anfrage länger sperrt.
    const until = clock(deps) + (status === 429 ? BACKOFF_429_MS : BACKOFF_ERROR_MS);
    optionsNotBefore = Math.max(optionsNotBefore, until);
    if (code === 'auth') optionsAuthUntil = Math.max(optionsAuthUntil, until);
    // Ein 429 sperrt die ganze Base; dann wartet auch die Übersicht und nennt das Limit als Grund,
    // nicht einen älteren Fehler und nicht „alles in Ordnung“.
    if (status === 429) pauseBase(until, { code: 'rate_limit', status: 429 });
    return json({ ok: false, code }, 502);
  }
}

/**
 * Voice Control (#221). Nur POST mit JSON vom eigenen Ursprung: der Access-Cookie würde sonst
 * auch bei einer fremden Seite mitgeschickt (CSRF). JSON erzwingt beim fremden Ursprung eine
 * Vorabanfrage, die der Worker nicht beantwortet.
 */
async function control(request: Request, env: HandlerEnv, deps: Deps, viewer: string): Promise<Response> {
  if (request.method !== 'POST') {
    return respond('Nur POST.', { status: 405, headers: { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  const origin = request.headers.get('origin');
  if (!origin || origin !== new URL(request.url).origin) return json({ ok: false, code: 'bad_origin' }, 403);
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return json({ ok: false, code: 'bad_content_type' }, 415);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, code: 'bad_body' }, 400);
  }
  const parsed = parseControl(body);
  if (typeof parsed === 'string') return json({ ok: false, code: parsed }, 400);
  const now = (deps.now ?? (() => new Date()))();
  const writeEnv = env;
  const doFetch = deps.fetchImpl ?? fetch;
  const result = parsed.action === 'review'
    ? await runReview(parsed, writeEnv, viewer, now, doFetch, deps.sleep)
    : await runControl(parsed, writeEnv, viewer, now, doFetch, deps.sleep);
  log(result.ok ? 'log' : 'error', { message: 'control', viewer, action: parsed.action, ...(result.ok ? { changed: result.changed, logged: result.logged } : { code: result.code }) });
  if (!result.ok) {
    // #288: Der Lead steht nicht mehr so da, wie die Liste ihn zeigt: beim nächsten Abruf frisch lesen.
    if (parsed.action === 'review' && isStaleReview(result.code) && cache) cache = { ...cache, at: 0 };
    return json({ ok: false, code: result.code }, result.status);
  }
  // Nach einer Änderung sofort frisch lesen.
  // Alten Stand behalten, aber beim nächsten Aufruf frisch lesen (auch während einer Sperre bleibt so etwas zu zeigen).
  if (result.changed && cache) cache = { ...cache, at: 0 };
  return json(result);
}

/**
 * Voreingestellte Sprache je Person: in ALLOWED_EMAILS hinter der Adresse
 * ("a@example.com,b@example.com=bs"). Ohne Angabe Deutsch. Die eigene Wahl im Browser hat Vorrang.
 */
export function defaultLang(env: { ALLOWED_EMAILS?: string }, email: string): Lang {
  for (const entry of (env.ALLOWED_EMAILS ?? '').split(',')) {
    const [address, lang] = entry.split('=').map((part) => part.trim().toLowerCase());
    if (address === email.toLowerCase() && (LANGS as readonly string[]).includes(lang)) return lang as Lang;
  }
  return 'de';
}

export async function handle(request: Request, env: HandlerEnv, deps: Deps = {}): Promise<Response> {
  const auth = await authenticate(request, env, deps.keyResolver);
  if (!auth.ok) {
    log('error', { message: 'access_denied', reason: auth.reason, path: new URL(request.url).pathname });
    const text = auth.status === 503
      ? 'Zugangsprüfung ist nicht eingerichtet. Das Dashboard bleibt gesperrt.'
      : 'Kein Zugriff. Bitte über Cloudflare Access anmelden.';
    return respond(text, { status: auth.status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  const { pathname: path } = new URL(request.url);
  if (path === '/api/control') return control(request, env, deps, auth.email);
  if (path === '/api/control/options' && request.method === 'GET') return controlOptions(env, deps);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return respond('Nur lesender Zugriff.', { status: 405, headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const { pathname } = new URL(request.url);
  if (pathname === '/api/summary') return summary(request, env, deps, auth.email);
  if (pathname === '/api/live') {
    const ttlMs = Math.max(15, Number(env.CACHE_TTL_SECONDS) || 60) * 1000;
    const now = (deps.now ?? (() => new Date()))();
    return json(await loadLive(env, deps.fetchImpl ?? fetch, now, ttlMs));
  }
  if (pathname === '/api/me') return json({ email: auth.email, lang: defaultLang(env, auth.email) });
  // Zahl der offenen Vorschläge zu den Suchbegriffen für die Übersicht (#284): eigene Adresse, höchstens alle 3 Stunden gelesen.
  if (pathname === '/api/jobgroups/open') {
    const open = await handleOpenProposals(env, deps, pageSource(env, deps));
    return json(open.body, open.status);
  }
  // Seiten Kampagnen, Leads, Scraping, Fehler und Alerts (#222): eigene Datei, derselbe Grundstand wie die Übersicht.
  const page = await handlePage(pathname, request, env, deps, auth.email, pageSource(env, deps));
  if (page) return json(page.body, page.status);
  if (pathname.startsWith('/api/')) return json({ error: 'not_found' }, 404);

  const asset = await env.ASSETS.fetch(request);
  const headers = new Headers(asset.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      const host = new URL(request.url).hostname;
      const mock = 'http://127.0.0.1:8799';
      if (env.DEV_NO_AUTH !== 'true' || (host !== 'localhost' && host !== '127.0.0.1') || env.AIRTABLE_API_URL !== mock) {
        return respond('Nur lokale Offline-Demo.', { status: 503 });
      }
      const local: HandlerEnv = { ASSETS: env.ASSETS, DEV_NO_AUTH: 'true', AIRTABLE_API_URL: mock,
        AIRTABLE_BASE_ID: 'VC_LOCAL_FIXTURE', AIRTABLE_TOKEN: 'vc-local-placeholder',
        AIRTABLE_WRITE_TOKEN: 'vc-local-placeholder', CACHE_TTL_SECONDS: '60' };
      const fetchLocal: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== mock) throw new Error('External requests are disabled in the snapshot');
        return fetch(input, { ...init, redirect: 'error' });
      };
      return await handle(request, local, { fetchImpl: fetchLocal });
    } catch (error) {
      log('error', { message: 'unhandled', error: error instanceof Error ? error.message : String(error) });
      return respond('Interner Fehler.', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  },
} satisfies ExportedHandler<DemoBindings>;
