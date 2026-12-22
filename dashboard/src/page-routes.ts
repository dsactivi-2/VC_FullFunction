// Antworten für die Seiten Kampagnen, Leads, Scraping, Fehler und Alerts (#222, ADR-0029).
// Nur lesend. Der Grundstand (Raw) und die Pause nach einem Fehler kommen aus index.ts (wie die Übersicht);
// hier liegen nur die Tabellen, die eine Seite zusätzlich braucht. Sie werden erst gelesen, wenn die Seite offen ist.

import {
  AirtableError, createClient, isRecordId, loadAlertsExtra, loadCampaignExtra, loadJobGroupsExtra, loadOpenProposals, loadScrapingExtra, resetPacingForTests,
  TABLES,
  type Client,
} from './airtable.ts';
import { INFLIGHT_WAIT_MS, resetInflightForTests, shareInflight } from './inflight.ts';
import { buildAlerts, buildCalls, buildCampaigns, buildJobGroups, buildLeadDetail, buildLeads, buildScraping, findCall, parseLeadsQuery, transcriptBase } from './pages.ts';
import { readTranscript, type TranscriptStore } from './transcripts.ts';
import type { AlertsExtra, CampaignExtra, JobGroupsExtra, PageName, Raw, Scope, ScrapingExtra } from './types.ts';

/** Fehler als Code, gleich aufgebaut wie in index.ts; die Oberfläche übersetzt ihn (Schlüssel source.*). */
interface SourceError {
  code: string;
  status: number;
}
const NO_ERROR: SourceError = { code: '', status: 0 };

/** Was index.ts an Einstellungen und Hilfen weitergibt. */
export interface PageEnv {
  AIRTABLE_TOKEN: string;
  AIRTABLE_BASE_ID: string;
  AIRTABLE_API_URL: string;
  CACHE_TTL_SECONDS: string;
  /** Transkript-Ablage (R2, #483). Fehlt die Bindung, zeigt die Seite „Gespräche“ das an; die Liste der Anrufe bleibt. */
  TRANSCRIPTS?: TranscriptStore;
}
export interface PageDeps {
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Nur für Tests: wie lange eine Anfrage höchstens auf den laufenden Abruf einer anderen wartet. */
  inflightWaitMs?: number;
}
/** Was index.ts bereitstellt: derselbe Grundstand und dieselbe Pause nach einem Fehler wie die Übersicht. */
export interface PageSource {
  raw: (now: Date) => Promise<{ raw: Raw | null; error: SourceError }>;
  /** Läuft gerade eine Pause, der Fehler, der sie ausgelöst hat; sonst null. */
  pausedBy: (nowMs: number) => SourceError | null;
  /** Nach einem Fehler hier: bis zu diesem Zeitpunkt fragt auch die Übersicht Airtable nicht. */
  pause: (untilMs: number, error: SourceError) => void;
}

const PAGES = new Map<string, PageName>([
  ['/api/campaigns', 'campaigns'], ['/api/leads', 'leads'], ['/api/lead', 'lead'], ['/api/scraping', 'scraping'], ['/api/alerts', 'alerts'],
  ['/api/jobgroups', 'jobgroups'], ['/api/calls', 'calls'], ['/api/transcript', 'transcript'],
]);

/** Wie in index.ts: höchstens 3 Anfragen pro Sekunde (der Takt selbst gilt für alle Clients, airtable.ts); nach einem 429 sperrt Airtable die Base 30 Sekunden. */
const SPACING_MS = 350;
const BACKOFF_429_MS = 35_000;
const BACKOFF_ERROR_MS = 15_000;

interface Held<T> {
  data: T;
  at: number;
}
/** Zugriff auf einen Platz im Zwischenspeicher: lesen (immer den jetzigen Stand) und schreiben. */
interface Slot<T> {
  get: () => Held<T> | null;
  set: (next: Held<T>) => void;
}
// Zwischenspeicher je Worker-Instanz, wie der Grundstand: bereits reduzierte Daten, für alle Angemeldeten gleich.
const held: {
  campaigns: Held<CampaignExtra> | null; scraping: Held<ScrapingExtra> | null; alerts: Held<AlertsExtra> | null; jobgroups: Held<JobGroupsExtra> | null;
} = { campaigns: null, scraping: null, alerts: null, jobgroups: null };

/**
 * Zahl der offenen Vorschläge zu den Suchbegriffen für die Übersicht (#284). Die Vorschläge entstehen einmal im
 * Monat; die Zahl wird deshalb höchstens alle 3 Stunden gelesen (eine Anfrage), auch nach einem Fehler (Entscheidung
 * von Denis, 2026-12-14). Liest
 * jemand die Seite „Berufsgruppen“, kommt die Zahl ohne weitere Anfrage von dort. Gilt je Worker-Instanz.
 */
export const OPEN_PROPOSALS_TTL_MS = 3 * 60 * 60_000;
let heldOpen: { count: number; capped: boolean; at: number } | null = null;
/** Vor diesem Zeitpunkt wird die Zahl nicht neu gelesen (nach einem Fehler). */
let openRetryAt = 0;

export function resetPagesForTests(): void {
  heldOpen = null;
  openRetryAt = 0;
  held.campaigns = null;
  held.scraping = null;
  held.alerts = null;
  held.jobgroups = null;
  resetInflightForTests();
  resetPacingForTests();
}

const log = (level: 'log' | 'error', data: Record<string, unknown>): void => console[level](JSON.stringify(data));

/**
 * Liefert die Zusatzdaten einer Seite aus dem Zwischenspeicher oder liest neu. Nach einem Fehler gibt es
 * keinen Wiederholversuch, sondern eine Pause; ein älterer Stand bleibt und wird als veraltet gemeldet.
 * Liest gerade eine andere Anfrage dieselben Tabellen, wartet diese hier auf deren Ergebnis (inflight.ts).
 */
function refresh<T extends { truncated: string[] }>(
  part: string, slot: Slot<T>, env: PageEnv, now: Date, client: Client, source: PageSource, waitMs: number, clock: () => number, load: () => Promise<T>,
): Promise<{ data: T | null; error: SourceError }> {
  type Result = { data: T | null; error: SourceError };
  const ttlMs = Math.max(15, Number(env.CACHE_TTL_SECONDS) || 60) * 1000;
  const nowMs = now.getTime();

  // Vor dem Lesen und nach jedem Warten: Zwischenspeicher und Pause neu ansehen. Während des Wartens kann
  // eine andere Anfrage den Stand geliefert oder eine Pause ausgelöst haben.
  const settled = (): Result | undefined => {
    const current = slot.get();
    if (current && nowMs - current.at < ttlMs) return { data: current.data, error: NO_ERROR };
    // Die Pause gegen die Uhr von jetzt prüfen: Nach dem Warten kann sie schon wieder vorbei sein (wie currentRaw).
    const paused = source.pausedBy(clock());
    return paused ? { data: current?.data ?? null, error: paused } : undefined;
  };
  // Der Abruf scheitert nie (Fehler werden zu { data, error }): Wartende bekommen dasselbe wie der Auslöser.
  const job = async (): Promise<Result> => {
    try {
      const data = await load();
      slot.set({ data, at: nowMs });
      log('log', { message: 'airtable_refresh', part, ok: true, requests: client.requests, truncated: data.truncated });
      return { data, error: NO_ERROR };
    } catch (error) {
      const status = error instanceof AirtableError ? error.status : -1;
      const failure: SourceError = {
        code: status === 429 ? 'rate_limit' : status === 401 || status === 403 ? 'auth' : status === 0 ? 'unreachable' : 'error',
        status: Math.max(0, status),
      };
      // Die Sperre zählt ab der Antwort, nicht ab dem Beginn der Anfrage: Airtable sperrt ab dem 429 (#221).
      source.pause(clock() + (status === 429 ? BACKOFF_429_MS : BACKOFF_ERROR_MS), failure);
      log('error', {
        message: 'airtable_refresh', part, ok: false, status, requests: client.requests,
        error: error instanceof Error ? error.message : String(error),
      });
      return { data: slot.get()?.data ?? null, error: failure };
    }
  };
  return shareInflight(`page:${part}`, waitMs, job, settled);
}

/**
 * Beantwortet /api/jobgroups/open für die Übersicht: `{ ok, open, capped, at, stale }`. Liest nur, schreibt nichts.
 * Ein Fehler hier ändert an der Übersicht nichts; die Karte bleibt dann aus oder zeigt den letzten Stand (`stale`).
 * Anmeldung und Methode (nur GET, HEAD) hat index.ts davor geprüft.
 */
export async function handleOpenProposals(env: PageEnv, deps: PageDeps, source: PageSource): Promise<PageResult> {
  if (!env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) return { status: 503, body: { ok: false, code: 'not_configured' } };
  const clock = (): number => (deps.now ?? (() => new Date()))().getTime();
  const nowMs = clock();
  const answer = (stale: boolean): PageResult | undefined =>
    (heldOpen ? { status: 200, body: { ok: true, open: heldOpen.count, capped: heldOpen.capped, at: new Date(heldOpen.at).toISOString(), stale } } : undefined);
  // Vor dem Lesen und nach jedem Warten neu ansehen: frischer Stand, eigene Sperre nach einem Fehler, Pause der Base.
  const settled = (): PageResult | undefined => {
    if (heldOpen && nowMs - heldOpen.at < OPEN_PROPOSALS_TTL_MS) return answer(false);
    if (nowMs < openRetryAt || source.pausedBy(clock())) return answer(true) ?? { status: 503, body: { ok: false, code: 'backoff' } };
    return undefined;
  };
  const job = async (): Promise<PageResult> => {
    const client = createClient({
      token: env.AIRTABLE_TOKEN, baseId: env.AIRTABLE_BASE_ID, apiUrl: env.AIRTABLE_API_URL,
      spacingMs: SPACING_MS, fetchImpl: deps.fetchImpl, sleep: deps.sleep,
    });
    try {
      const { count, capped } = await loadOpenProposals(client);
      heldOpen = { count, capped, at: nowMs };
      log('log', { message: 'airtable_refresh', part: 'open_proposals', ok: true, requests: client.requests, truncated: capped });
      return answer(false) as PageResult;
    } catch (error) {
      const status = error instanceof AirtableError ? error.status : -1;
      const code = status === 429 ? 'rate_limit' : status === 401 || status === 403 ? 'auth' : status === 0 ? 'unreachable' : 'error';
      // Auch nach einem Fehler höchstens alle 3 Stunden. Ein 429 sperrt die ganze Base: dann warten auch die Übersicht und die Seiten.
      openRetryAt = nowMs + OPEN_PROPOSALS_TTL_MS;
      // Die Sperre der Base zählt ab der Antwort (#221); die eigene Frist oben ab dem Beginn, sie ist drei Stunden lang.
      if (status === 429) source.pause(clock() + BACKOFF_429_MS, { code, status });
      log('error', {
        message: 'airtable_refresh', part: 'open_proposals', ok: false, status, requests: client.requests,
        error: error instanceof Error ? error.message : String(error),
      });
      return answer(true) ?? { status: 502, body: { ok: false, code } };
    }
  };
  return shareInflight('open-proposals', deps.inflightWaitMs ?? INFLIGHT_WAIT_MS, job, settled);
}

const scopeOf = (url: URL): Scope => {
  const requested = url.searchParams.get('scope');
  return requested === 'real' || requested === 'test' ? requested : 'all';
};
const sourceOf = (error: SourceError, hasData: boolean) => ({ ok: !error.code, stale: !!error.code && hasData, code: error.code, status: error.status });

export interface PageResult {
  status: number;
  body: unknown;
}

/**
 * Beantwortet /api/campaigns, /api/leads, /api/lead, /api/scraping, /api/alerts, /api/jobgroups, /api/calls und /api/transcript;
 * null bei jedem anderen Pfad.
 * Anmeldung und Methode (nur GET, HEAD) hat index.ts davor geprüft.
 */
export async function handlePage(pathname: string, request: Request, env: PageEnv, deps: PageDeps, viewer: string, source: PageSource): Promise<PageResult | null> {
  const name = PAGES.get(pathname);
  if (!name) return null;
  if (!env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) {
    return { status: 503, body: { source: { ok: false, stale: false, code: 'not_configured', status: 0 }, viewer } };
  }
  const url = new URL(request.url);
  const leadId = url.searchParams.get('id');
  if ((name === 'lead' || name === 'transcript') && !isRecordId(leadId)) return { status: 400, body: { error: 'bad_request' } };

  const now = (deps.now ?? (() => new Date()))();
  const base = await source.raw(now);
  const raw = base.raw;
  const failed = (error: SourceError): PageResult => ({ status: 502, body: { source: sourceOf(error, false), viewer } });
  if (!raw) return failed(base.error);

  const airtable = {
    base: `https://airtable.com/${env.AIRTABLE_BASE_ID}`,
    tables: {
      leads: TABLES.leads, errors: TABLES.errors, campaigns: TABLES.campaigns, runs: TABLES.runs, rules: TABLES.rules,
      proposals: TABLES.proposals, reports: TABLES.reports,
    },
  };
  const done = (body: object, error: SourceError): PageResult =>
    ({ status: 200, body: { ...body, viewer, source: sourceOf(base.error.code ? base.error : error, true), airtable } });

  const scope = scopeOf(url);
  if (name === 'leads') return done(buildLeads(raw, now, scope, parseLeadsQuery(url.searchParams)), NO_ERROR);
  // Erst prüfen, dann lesen: für einen Lead, der nicht im Grundstand steht oder nicht zum gewählten Filter
  // (Echtdaten, Testdaten) gehört, wird Airtable nicht gefragt.
  if (name === 'lead' && !raw.leads.some((l) => l.id === leadId && (scope === 'all' || l.test === (scope === 'test')))) {
    return { status: 404, body: { error: 'not_found' } };
  }

  // Eigener Client für die Zusatztabellen. Den Abstand zu allen anderen Airtable-Anfragen dieser Instanz
  // (auch zum Grundstand, der in derselben Anfrage gerade erst gelesen worden sein kann) hält der gemeinsame Takt.
  const client = createClient({
    token: env.AIRTABLE_TOKEN, baseId: env.AIRTABLE_BASE_ID, apiUrl: env.AIRTABLE_API_URL,
    spacingMs: SPACING_MS, fetchImpl: deps.fetchImpl, sleep: deps.sleep,
  });
  const waitMs = deps.inflightWaitMs ?? INFLIGHT_WAIT_MS;
  // Meldet der Grundstand einen Fehler, läuft dort schon eine Pause: dann auch hier nichts Neues lesen.
  const extraOf = async <T extends { truncated: string[] }>(part: string, slot: Slot<T>, load: () => Promise<T>): Promise<{ data: T | null; error: SourceError }> =>
    (base.error.code ? { data: slot.get()?.data ?? null, error: base.error } : refresh(part, slot, env, now, client, source, waitMs, () => (deps.now ?? (() => new Date()))().getTime(), load));

  if (name === 'scraping') {
    const extra = await extraOf('scraping', { get: () => held.scraping, set: (next) => { held.scraping = next; } }, () => loadScrapingExtra(client, now));
    return extra.data ? done(buildScraping(raw, extra.data, now, scope), extra.error) : failed(extra.error);
  }
  if (name === 'alerts') {
    const extra = await extraOf('alerts', { get: () => held.alerts, set: (next) => { held.alerts = next; } }, () => loadAlertsExtra(client, now));
    return extra.data ? done(buildAlerts(raw, extra.data, now, scope), extra.error) : failed(extra.error);
  }
  if (name === 'jobgroups') {
    const extra = await extraOf('jobgroups', {
      get: () => held.jobgroups,
      set: (next) => {
        held.jobgroups = next;
        // Die Seite hat die Vorschläge gerade gelesen: Die Zahl für die Übersicht kommt ohne weitere Anfrage von hier.
        heldOpen = {
          count: next.data.proposals.filter((p) => p.status === 'vorgeschlagen').length,
          capped: next.data.truncated.includes('Suchbegriff-Vorschläge'),
          at: next.at,
        };
      },
    }, () => loadJobGroupsExtra(client, now));
    return extra.data ? done(buildJobGroups(raw, extra.data, now, scope), extra.error) : failed(extra.error);
  }
  // Seite „Kampagnen“, Seite „Gespräche“, Historie eines Leads und ein Transkript teilen sich die Anrufe.
  const extra = await extraOf('campaigns', { get: () => held.campaigns, set: (next) => { held.campaigns = next; } }, () => loadCampaignExtra(client, now));
  if (!extra.data) return failed(extra.error);
  if (name === 'campaigns') return done(buildCampaigns(raw, extra.data, now, scope), extra.error);
  if (name === 'calls') return done(buildCalls(raw, extra.data, now, scope, !!env.TRANSCRIPTS), extra.error);
  if (name === 'transcript') {
    // Erst der Anruf aus dem eigenen Stand, dann die Ablage: Der Schlüssel entsteht aus Anrufe.Call-ID, nie aus der Anfrage.
    const found = findCall(raw, extra.data, leadId as string, scope);
    if (!found) return { status: 404, body: { error: 'not_found' } };
    const read = await readTranscript(env.TRANSCRIPTS, found.call.callId);
    // Wer welches Gespräch geöffnet hat, steht im Log des Workers; der Inhalt nie.
    log('log', { message: 'transcript_read', viewer, call: found.call.id, state: read.state, items: read.items.length });
    return done({ ...transcriptBase(raw, extra.data, now, scope), page: 'transcript', call: found.row, ...read }, extra.error);
  }
  const detail = buildLeadDetail(raw, extra.data, leadId as string, now, scope);
  return detail ? done(detail, extra.error) : { status: 404, body: { error: 'not_found' } };
}
