// Auswertung für die Seiten Kampagnen, Leads, Scraping, Fehler und Alerts (#222).
// Reine Funktionen ohne Netz, wie summary.ts.
//
// Übernommene Regeln (nicht neu festgelegt):
// - "läuft heute": campaignRunsOn aus summary.ts, gleich dem Dispatcher (Node "Select calls", #212).
// - "Abgehoben" und die Quoten: callStats aus summary.ts, gleich der Übersicht.
// - offene Angebote, offene und bezahlte Beträge: wie in der Übersicht.
// - Tageslimit: der Dispatcher zählt alle Anrufe der Kampagne mit Start am heutigen Tag (Config.timezone).
// - Aktion gilt heute: Aktiv und Tag im Zeitraum, wie in dispatcher.ts und agent-tools.ts.
// - Alert steht aus: offen, error oder critical, ohne "Alert gesendet", wie in alert.ts.
// Annahme: Eine Zahlung zählt zu der Kampagne ihres Angebots (Zahlungen.Angebot → Angebote.Kampagne);
// Zahlungen hat kein eigenes Feld für die Kampagne.

import { buildBudget, callCosts, leadCosts, ratesOf } from './costs.ts';
import { transcriptKey } from './transcripts.ts';
import {
  byScope, callStats, campaignRunsOn, countBy, DEFAULT_TZ, formatter, LEAD_STATUS_ORDER, localTime, OFFER_OPEN, stuckAfter, time,
} from './summary.ts';
import type {
  AlertsExtra, AlertsPage, CallRow, CallsPage, Campaign, CampaignCall, CampaignExtra, CampaignPhase, CampaignRow, CampaignsPage, ErrorRow, JobGroupsExtra, JobGroupsPage, Lead,
  LeadDetail, LeadItem, LeadsPage, LeadsQuery, MoneyStats, Offer, PageBase, PageName, Payment, Proposal, ProposalRow, ProposalStatus, Raw, RunTotals,
  Scope, ScrapingExtra, ScrapingPage, SourceRun,
} from './types.ts';

export const LEADS_LIMIT = 100;
export const RUNS_LIMIT = 50;
export const ALERT_ITEMS_LIMIT = 100;
export const RESOLVED_LIMIT = 50;
export const WORKFLOWS_LIMIT = 10;
export const PROPOSALS_LIMIT = 100;
export const PROPOSAL_HISTORY_LIMIT = 50;
export const QUERY_MAX_LENGTH = 80;
/** Höchstzahl der Zeilen auf der Seite „Gespräche“ (#483). */
export const CALLS_LIMIT = 200;
/** Wert des Kampagnen-Filters für Leads ohne Kampagne. */
export const NO_CAMPAIGN = 'none';
/** Name der Abfrage der Quell-Läufe für die Kosten (airtable.ts, COST_RUNS_LABEL; hier ohne Import, pages.ts bleibt netzfrei). */
export const COST_RUNS_LABEL = 'Quell-Läufe (Kosten)';
/** Name der Abfrage aller Anrufe in "truncated" (airtable.ts, loadCampaignExtra). */
export const CALLS_LABEL = 'Anrufe (Kampagnen)';

const sum = (values: number[]): number => Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100;
/** Summe der vorhandenen Werte; null, wenn keiner vorhanden ist (fehlende Daten werden nie zu 0). */
const sumKnown = (values: (number | null)[]): number | null => {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? sum(known) : null;
};
const older = (a: string, b: string): string => (Date.parse(b) < Date.parse(a) ? b : a);

function base(page: PageName, raw: Raw, now: Date, scope: Scope, extra?: { fetchedAt: string; truncated: string[] }): PageBase {
  return {
    page,
    scope,
    generatedAt: now.toISOString(),
    // Der ältere Stand zählt: die Seite ist nur so frisch wie ihr ältester Teil.
    dataAt: extra ? older(raw.fetchedAt, extra.fetchedAt) : raw.fetchedAt,
    timezone: raw.config.timezone || DEFAULT_TZ,
    truncated: [...raw.truncated, ...(extra?.truncated ?? [])],
  };
}

const today = (raw: Raw, now: Date): { fmt: Intl.DateTimeFormat; date: string } => {
  const fmt = formatter(raw.config.timezone || DEFAULT_TZ);
  return { fmt, date: localTime(fmt, now).date };
};

// ---- Kampagnen ----

/**
 * Zustand einer Kampagne für die Anzeige. "running" und "test_running" sind genau die Fälle, in denen
 * campaignRunsOn (Dispatcher-Regel) wahr ist; die übrigen Werte nennen den Grund, warum nicht gewählt wird.
 * Ob die Kampagne einen gültigen Leitfaden hat, prüft nur der Dispatcher.
 */
export function campaignPhase(c: Pick<Campaign, 'status' | 'start' | 'end' | 'legalBasis'>, day: string): CampaignPhase {
  if (campaignRunsOn(c, day, false)) return 'running';
  if (campaignRunsOn(c, day, true)) return 'test_running';
  if (c.status === 'Entwurf') return 'draft';
  if (c.status === 'Pausiert') return 'paused';
  if (c.status === 'Beendet') return 'finished';
  if (c.status !== 'Aktiv' && c.status !== 'Test') return 'unknown';
  if (!c.legalBasis) return 'no_legal_basis';
  if (!c.start) return 'no_start';
  if (c.start.slice(0, 10) > day) return 'not_started';
  return 'ended';
}

function moneyStats(offers: Offer[], payments: Payment[]): MoneyStats {
  const open = offers.filter((o) => OFFER_OPEN.has(o.status));
  const paid = payments.filter((p) => p.status === 'paid');
  const pending = payments.filter((p) => p.status === 'pending');
  return {
    missingAmounts: open.filter((o) => !o.hasPrice).length + paid.filter((p) => !p.hasReceived).length + pending.filter((p) => !p.hasExpected).length,
    offers: { total: offers.length, open: open.length, openValue: sum(open.map((o) => o.finalPrice)) },
    payments: {
      total: payments.length,
      paid: paid.length,
      paidAmount: sum(paid.map((p) => p.received)),
      pending: pending.length,
      pendingAmount: sum(pending.map((p) => p.expected)),
    },
  };
}

function group<T>(rows: T[], key: (row: T) => string | null): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row) ?? '';
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
}

export function buildCampaigns(raw: Raw, extra: CampaignExtra, now: Date, scope: Scope): CampaignsPage {
  const nowMs = now.getTime();
  const { fmt, date: day } = today(raw, now);
  const stuckAfterMs = stuckAfter(raw.config);
  const known = new Set(raw.campaigns.map((c) => c.id));
  // Eine Verknüpfung auf eine unbekannte Kampagne zählt wie "ohne Kampagne": sonst fehlte der Datensatz in jeder Zeile.
  const campaignOf = (id: string | null): string => (id && known.has(id) ? id : '');

  const isToday = (start: string | null): boolean => {
    const ms = time(start);
    return Number.isFinite(ms) && localTime(fmt, new Date(ms)).date === day;
  };
  const leads = group(byScope(raw.leads, scope), (l) => campaignOf(l.campaign));
  const calls = group(byScope(extra.calls, scope), (c) => campaignOf(c.campaign));
  const callsAll = group(extra.calls, (c) => campaignOf(c.campaign));
  const offers = group(byScope(raw.offers, scope), (o) => campaignOf(o.campaign));
  // Der Filter gilt je Datensatz nach seinem eigenen Kennzeichen, wie in der Übersicht. Zu welcher Kampagne eine
  // Zahlung gehört, ist keine Frage des Filters: nachgeschlagen wird in allen Angeboten. Eine Echt-Zahlung zu
  // einem Test-Angebot zählt deshalb bei „Echtdaten“ zur Kampagne des Angebots, das Angebot selbst nicht.
  const offerCampaign = new Map(raw.offers.map((o) => [o.id, campaignOf(o.campaign)]));
  const payments = group(byScope(raw.payments, scope), (p) => (p.offer ? offerCampaign.get(p.offer) ?? '' : ''));
  const actions = group(extra.actions, (a) => campaignOf(a.campaign));
  // #233: Kosten je Anruf (Dauer × Preise aus Config) und je Lead (Quell-Läufe der Kampagne / ihre Leads).
  const rates = ratesOf(raw.config);
  const runs = group(byScope(extra.runs ?? [], scope), (r) => campaignOf(r.campaign));

  const numbers = (id: string) => {
    const own = calls.get(id) ?? [];
    const leadCount = (leads.get(id) ?? []).length;
    return {
      leads: leadCount,
      calls: callStats(own, nowMs, stuckAfterMs),
      callsToday: own.filter((c) => isToday(c.start)).length,
      ...moneyStats(offers.get(id) ?? [], payments.get(id) ?? []),
      // Quell-Läufe nicht lesbar: keine Lead-Kosten statt scheinbar keiner Läufe.
      costs: { calls: callCosts(own, rates), leads: leadCosts(extra.runs === null ? [] : runs.get(id) ?? [], leadCount) },
    };
  };

  const order = (c: Campaign): number => (c.priority === null ? Number.MAX_SAFE_INTEGER : c.priority);
  const campaigns: CampaignRow[] = [...raw.campaigns]
    // Wie bei der Zuordnung von Leads: kleinste Priorität zuerst, dann Kampagnen-ID.
    .sort((a, b) => order(a) - order(b) || a.key.localeCompare(b.key) || a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      key: c.key,
      status: c.status,
      phase: campaignPhase(c, day),
      start: c.start,
      end: c.end,
      priority: c.priority,
      lineShare: c.lineShare,
      dailyLimit: c.dailyLimit,
      test: c.test,
      ...numbers(c.id),
      callsTodayAll: (callsAll.get(c.id) ?? []).filter((x) => isToday(x.start)).length,
      actions: (actions.get(c.id) ?? [])
        .map(({ campaign: _campaign, ...a }) => ({
          ...a,
          validToday: a.active && (!a.from || a.from.slice(0, 10) <= day) && (!a.to || a.to.slice(0, 10) >= day),
        }))
        .sort((a, b) => Number(b.validToday) - Number(a.validToday) || a.name.localeCompare(b.name)),
    }));

  const head = base('campaigns', raw, now, scope, extra);
  // Das Budget folgt nicht dem Filter: auch Testanrufe und Testläufe kosten Geld.
  const budget = buildBudget({
    config: raw.config, calls: extra.calls, runs: extra.runs, payments: raw.payments, now, timezone: head.timezone,
    partial: extra.truncated.includes(CALLS_LABEL) || extra.truncated.includes(COST_RUNS_LABEL) || raw.truncated.includes('Zahlungen'),
  });
  return { ...head, page: 'campaigns', today: day, campaigns, unassigned: numbers(''), budget, costRunsReadable: extra.runs !== null };
}

// ---- Leads ----

const toItem = (l: Lead): LeadItem => ({
  id: l.id, firma: l.firma, status: l.status, nextStep: l.nextStep, eligibility: l.eligibility, attempts: l.attempts,
  lastAttempt: l.lastAttempt, nextAttempt: l.nextAttempt, callbackAt: l.callbackAt, dialable: l.dialable, dnc: l.dnc,
  hasPhone: l.hasPhone, campaign: l.campaign, note: l.note, test: l.test,
});

/** Eingaben aus der Adresszeile: gekürzt und nur als Vergleichswert benutzt, nie in einer Airtable-Formel. */
export function parseLeadsQuery(params: URLSearchParams): LeadsQuery {
  const clean = (name: string): string => (params.get(name) ?? '').trim().slice(0, QUERY_MAX_LENGTH);
  return { q: clean('q'), status: clean('status'), campaign: clean('campaign') };
}

export function buildLeads(raw: Raw, now: Date, scope: Scope, query: LeadsQuery): LeadsPage {
  const inScope = byScope(raw.leads, scope);
  const needle = query.q.toLocaleLowerCase('de');
  // Wie auf der Seite „Kampagnen“: eine Verknüpfung auf eine unbekannte Kampagne zählt als „ohne Kampagne“.
  const known = new Set(raw.campaigns.map((c) => c.id));
  const unassigned = (l: Lead): boolean => !l.campaign || !known.has(l.campaign);
  const matches = inScope
    .filter((l) => !query.status || l.status === query.status)
    .filter((l) => !query.campaign || (query.campaign === NO_CAMPAIGN ? unassigned(l) : l.campaign === query.campaign))
    .filter((l) => !needle || l.firma.toLocaleLowerCase('de').includes(needle) || l.id.toLocaleLowerCase('de') === needle)
    // Zuletzt bearbeitete zuerst, Leads ohne Versuch nach Name.
    .sort((a, b) => (time(b.lastAttempt) || 0) - (time(a.lastAttempt) || 0) || a.firma.localeCompare(b.firma, 'de') || a.id.localeCompare(b.id));

  return {
    ...base('leads', raw, now, scope),
    page: 'leads',
    query,
    total: inScope.length,
    matches: matches.length,
    limit: LEADS_LIMIT,
    items: matches.slice(0, LEADS_LIMIT).map(toItem),
    statuses: countBy(inScope, (l) => l.status, LEAD_STATUS_ORDER),
    campaigns: raw.campaigns.map((c) => ({ id: c.id, name: c.name || c.key || c.id })).sort((a, b) => a.name.localeCompare(b.name, 'de')),
  };
}

/**
 * Historie eines Leads: seine Anrufe aus dem Stand der Seite „Kampagnen“, dazu Angebote und Zahlungen.
 * Der Filter Alle, Echtdaten, Testdaten gilt wie überall: Gehört der Lead nicht zum gewählten Filter, gibt es
 * keine Historie (null, der Worker antwortet 404); Anrufe, Angebote und Zahlungen folgen ihrem eigenen Kennzeichen.
 */
export function buildLeadDetail(raw: Raw, extra: CampaignExtra, leadId: string, now: Date, scope: Scope): LeadDetail | null {
  const lead = byScope(raw.leads, scope).find((l) => l.id === leadId);
  if (!lead) return null;
  const names = new Map(raw.campaigns.map((c) => [c.id, c.name || c.key]));
  const nameOf = (id: string | null): string => (id ? names.get(id) ?? '' : '');
  return {
    ...base('lead', raw, now, scope, extra),
    page: 'lead',
    lead: toItem(lead),
    campaignName: nameOf(lead.campaign),
    calls: byScope(extra.calls, scope).filter((c) => c.lead === leadId)
      .sort((a, b) => (time(b.start) || 0) - (time(a.start) || 0))
      .map(({ campaign, lead: _lead, callId: _callId, ...c }) => ({ ...c, campaignName: nameOf(campaign) })),
    callsTruncated: extra.truncated.includes(CALLS_LABEL),
    offers: byScope(raw.offers, scope).filter((o) => o.lead === leadId)
      .map((o) => ({ id: o.id, status: o.status, finalPrice: o.hasPrice ? o.finalPrice : null, validUntil: o.validUntil, test: o.test })),
    payments: byScope(raw.payments, scope).filter((p) => p.lead === leadId)
      .map((p) => ({
        id: p.id, status: p.status, expected: p.hasExpected ? p.expected : null, received: p.hasReceived ? p.received : null, test: p.test,
      })),
  };
}

// ---- Gespräche (#483) ----

/** Zeile der Seite „Gespräche“ aus einem Anruf: Namen statt Record-IDs, die Call-ID selbst bleibt im Worker. */
function callRow(c: CampaignCall, campaignName: string, firma: string): CallRow {
  return {
    id: c.id, start: c.start, type: c.type, outcome: c.outcome, durationSec: c.durationSec, agent: c.agent,
    // Nur eine Call-ID, aus der ein Schlüssel entsteht, bekommt „Lesen“ (Graphify, PR #484).
    campaignName, firma, test: c.test, hasCallId: transcriptKey(c.callId) !== null,
  };
}

/** Sucht Namen der Kampagne und Firma des Leads zu einem Anruf im Grundstand. */
function callNames(raw: Raw): (c: CampaignCall) => { campaignName: string; firma: string } {
  const campaigns = new Map(raw.campaigns.map((c) => [c.id, c.name || c.key]));
  const leads = new Map(raw.leads.map((l) => [l.id, l.firma]));
  return (c) => ({ campaignName: c.campaign ? campaigns.get(c.campaign) ?? '' : '', firma: c.lead ? leads.get(c.lead) ?? '' : '' });
}

/** Seite „Gespräche“: die neuesten Anrufe im gewählten Filter, neueste zuerst. Liest nichts aus der Ablage. */
export function buildCalls(raw: Raw, extra: CampaignExtra, now: Date, scope: Scope, storeConfigured: boolean): CallsPage {
  const names = callNames(raw);
  // Kopie: byScope gibt bei „Alle“ die Liste aus dem Zwischenspeicher selbst zurück.
  const calls = [...byScope(extra.calls, scope)].sort((a, b) => (time(b.start) || 0) - (time(a.start) || 0));
  return {
    ...base('calls', raw, now, scope, extra),
    page: 'calls',
    total: calls.length,
    calls: calls.slice(0, CALLS_LIMIT).map((c) => { const n = names(c); return callRow(c, n.campaignName, n.firma); }),
    callsTruncated: extra.truncated.includes(CALLS_LABEL),
    storeConfigured,
  };
}

/** Der Anruf zu einer Record-ID im gewählten Filter, mit seiner Zeile für die Anzeige; null, wenn er dort nicht steht. */
export function findCall(raw: Raw, extra: CampaignExtra, callRecordId: string, scope: Scope): { call: CampaignCall; row: CallRow } | null {
  const call = byScope(extra.calls, scope).find((c) => c.id === callRecordId);
  if (!call) return null;
  const n = callNames(raw)(call);
  return { call, row: callRow(call, n.campaignName, n.firma) };
}

/** Kopf der Antwort für ein Transkript; Zustand und Einträge setzt page-routes.ts. */
export function transcriptBase(raw: Raw, extra: CampaignExtra, now: Date, scope: Scope): PageBase {
  return base('transcript', raw, now, scope, extra);
}

// ---- Scraping ----

function runTotals(runs: SourceRun[]): RunTotals {
  return {
    runs: runs.length,
    failed: runs.filter((r) => r.status === 'failed').length,
    read: sumKnown(runs.map((r) => r.read)),
    valid: sumKnown(runs.map((r) => r.valid)),
    costUsd: sumKnown(runs.map((r) => r.costUsd)),
    creditsUsed: sumKnown(runs.map((r) => r.creditsUsed)),
  };
}

export function buildScraping(raw: Raw, extra: ScrapingExtra, now: Date, scope: Scope): ScrapingPage {
  const { fmt, date: day } = today(raw, now);
  const month = day.slice(0, 7);
  const names = new Map(raw.campaigns.map((c) => [c.id, c.name || c.key]));
  const nameOf = (id: string | null): string => (id ? names.get(id) ?? '' : '');
  const runs = [...byScope(extra.runs, scope)].sort((a, b) => (time(b.started) || 0) - (time(a.started) || 0));
  const inMonth = runs.filter((r) => {
    const ms = time(r.started);
    return Number.isFinite(ms) && localTime(fmt, new Date(ms)).date.startsWith(month);
  });
  const bySource = [...group(runs, (r) => r.source || '')]
    .map(([source, list]) => ({ source, ...runTotals(list) }))
    .sort((a, b) => b.runs - a.runs || a.source.localeCompare(b.source));

  return {
    ...base('scraping', raw, now, scope, extra),
    page: 'scraping',
    month,
    totals: { month: runTotals(inMonth), loaded: runTotals(runs) },
    bySource,
    runCount: runs.length,
    runs: runs.slice(0, RUNS_LIMIT).map(({ campaign, ...r }) => ({ ...r, campaignName: nameOf(campaign) })),
    rules: [...extra.rules]
      .sort((a, b) => a.name.localeCompare(b.name, 'de'))
      .map(({ campaign, ...r }) => ({ ...r, campaignName: nameOf(campaign) })),
  };
}

// ---- Fehler und Alerts ----

const withoutTest = ({ test: _test, ...rest }: ErrorRow): Omit<ErrorRow, 'test'> => rest;
const newestFirst = (rows: ErrorRow[]): ErrorRow[] => [...rows].sort((a, b) => (time(b.time) || 0) - (time(a.time) || 0));

export function buildAlerts(raw: Raw, extra: AlertsExtra, now: Date, scope: Scope): AlertsPage {
  const errors = newestFirst(byScope(raw.errors, scope));
  const resolved = newestFirst(byScope(extra.resolved, scope));
  // Nur die vier eigenen Schlüssel zählen ("toString" in open wäre sonst wahr). Ein Eintrag mit leerer oder
  // unbekannter Stufe verschwindet nicht: Er zählt unter "other", steht in openCount und in der Liste.
  const open = { critical: 0, error: 0, warn: 0, info: 0, other: 0 };
  for (const e of errors) open[Object.hasOwn(open, e.level) && e.level !== 'other' ? (e.level as keyof typeof open) : 'other'] += 1;
  const workflows = countBy(errors, (e) => e.workflow, []);
  const byCount = (rows: { status: string; count: number }[]) => rows.sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));

  return {
    ...base('alerts', raw, now, scope, extra),
    page: 'alerts',
    open,
    alertPending: errors.filter((e) => (e.level === 'error' || e.level === 'critical') && !e.alertSent).length,
    alertSent: errors.filter((e) => e.alertSent).length,
    bySource: byCount(countBy(errors, (e) => e.source, [])),
    byWorkflow: byCount(workflows).slice(0, WORKFLOWS_LIMIT),
    workflowCount: workflows.length,
    openCount: errors.length,
    items: errors.slice(0, ALERT_ITEMS_LIMIT).map(withoutTest),
    resolvedCount: resolved.length,
    resolved: resolved.slice(0, RESOLVED_LIMIT).map(withoutTest),
  };
}

// ---- Berufsgruppen (#284, ADR-0031): nur Anzeige ----

const PROPOSAL_STATUSES: ProposalStatus[] = ['vorgeschlagen', 'angenommen', 'abgelehnt', 'verfallen', 'umgesetzt'];
const isProposalStatus = (value: string): value is ProposalStatus => (PROPOSAL_STATUSES as string[]).includes(value);

/**
 * Letzter Monatsbericht, Vorschläge zu den Suchbegriffen und die Suchbegriffe je Lead-Regel. Die drei Tabellen
 * kennen kein Feld „Testdaten“: Der Filter Echtdaten / Testdaten ändert an dieser Seite nichts.
 * Wirksam ist nur, was in Lead-Regeln.Suchbegriffe steht (airtable/schema.md, Regel 29); die Seite schreibt nichts.
 */
export function buildJobGroups(raw: Raw, extra: JobGroupsExtra, now: Date, scope: Scope): JobGroupsPage {
  const { date: day } = today(raw, now);
  const campaigns = new Map(raw.campaigns.map((c) => [c.id, c.name || c.key]));
  const rules = new Map(extra.rules.map((r) => [r.id, r]));
  const row = ({ rule, ...p }: Proposal): ProposalRow => {
    const found = rule ? rules.get(rule) : undefined;
    return { ...p, ruleName: found?.name ?? '', campaignName: found?.campaign ? campaigns.get(found.campaign) ?? '' : '' };
  };

  const counts: JobGroupsPage['counts'] = { vorgeschlagen: 0, angenommen: 0, abgelehnt: 0, verfallen: 0, umgesetzt: 0, other: 0 };
  for (const p of extra.proposals) counts[isProposalStatus(p.status) ? p.status : 'other'] += 1;

  // Ein Vorschlag mit leerem oder unbekanntem Status verschwindet nicht: Er steht im Verlauf und zählt unter "other".
  const open = extra.proposals.filter((p) => p.status === 'vorgeschlagen')
    .sort((a, b) => (a.expires ?? '9999').localeCompare(b.expires ?? '9999') || a.term.localeCompare(b.term, 'de'));
  // Letzte Änderung: umgesetzt oder entschieden; ein verfallener Vorschlag zählt ab seinem Verfallstag.
  // „Verfällt am“ eines entschiedenen Vorschlags liegt oft in der Zukunft und sagt nichts über die Reihenfolge.
  const lastChange = (p: Proposal): number =>
    Math.max(time(p.implementedAt) || 0, time(p.decidedAt) || 0) || (p.status === 'verfallen' ? time(p.expires) || 0 : 0);
  const history = extra.proposals.filter((p) => p.status !== 'vorgeschlagen')
    .sort((a, b) => lastChange(b) - lastChange(a) || a.term.localeCompare(b.term, 'de'));
  const reports = [...extra.reports].sort((a, b) => (time(b.createdAt) || 0) - (time(a.createdAt) || 0));

  return {
    ...base('jobgroups', raw, now, scope, extra),
    page: 'jobgroups',
    today: day,
    report: reports[0] ?? null,
    reportCount: reports.length,
    counts,
    open: open.slice(0, PROPOSALS_LIMIT).map((p) => ({ ...row(p), expired: !!p.expires && p.expires.slice(0, 10) < day })),
    openCount: open.length,
    history: history.slice(0, PROPOSAL_HISTORY_LIMIT).map(row),
    historyCount: history.length,
    rules: [...extra.rules]
      .sort((a, b) => a.name.localeCompare(b.name, 'de'))
      .map((r) => ({
        id: r.id, name: r.name, campaignName: r.campaign ? campaigns.get(r.campaign) ?? '' : '', terms: r.terms, termCount: r.terms.length,
        fromRepo: r.terms.length === 0,
      })),
  };
}
