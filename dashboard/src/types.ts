// Datentypen des Dashboards. Die Datensätze sind bereits auf das reduziert,
// was die Auswertung braucht: keine Telefonnummern, keine E-Mail-Adressen.

import type { Budget, CallCosts, LeadCosts } from './costs.ts';

export type Scope = 'all' | 'real' | 'test';
export type Lang = 'de' | 'en' | 'bs';

/** Gründe als Codes; die Oberfläche übersetzt sie (public/i18n.js, Schlüssel reason.* und testonly.*). */
export type ReasonCode = 'dial_enabled_missing' | 'kill_switch' | 'livekit_key' | 'livekit_url' | 'sperrtage_invalid' | 'call_days_invalid' | 'no_call_day' | 'blocked_day' | 'outside_hours' | 'outside_schedule' | 'ready';
export type TestOnlyReason = 'test_mode' | 'no_offerable_channel' | 'no_caller_id';

export interface Lead {
  id: string;
  firma: string;
  status: string;
  nextStep: string;
  callbackAt: string | null;
  dialable: boolean;
  dnc: boolean;
  hasPhone: boolean;
  eligibility: string;
  attempts: number;
  lastAttempt: string | null;
  nextAttempt: string | null;
  reservedUntil: string | null;
  /** Index in Config.retry_slots; null = an kein Zeitfenster gebunden. */
  slot: number | null;
  note: string;
  test: boolean;
  /** Record-ID aus Leads.Kampagne; null = keine Kampagne, wird nicht gewählt (#212). */
  campaign: string | null;
  /** Codes aus Leads.Eligibility Gründe, einer je Zeile (#288). */
  eligibilityReasons: string[];
  /** Leads.Geprüft am: letzter Lauf von „Leads aus Firmen“ für diesen Lead. */
  checkedAt: string | null;
  /** Leads.Prüfung Entscheidung: '' | freigegeben | abgelehnt (#288). */
  reviewDecision: string;
  /**
   * Nummern-Gruppe aus Leads.Telefon (#524, M21): Leads mit derselben normalisierten Nummer tragen dieselbe Zahl.
   * Die Nummer selbst verlässt den Abruf nicht; die Zahl gilt nur innerhalb eines Abrufs. null = keine Nummer.
   */
  phoneGroup: number | null;
  /** Wie phoneGroup, aus Leads.Telefon normalisiert: damit sperrt der Dispatcher eine Nummer, die gerade oder vor Kurzem gewählt wurde. */
  storedPhoneGroup: number | null;
}

/** Kampagne, soweit der Dispatcher sie zum Wählen prüft (#212). */
export interface Campaign {
  id: string;
  status: string;
  start: string | null;
  end: string | null;
  legalBasis: string;
  // Ab hier für die Seite „Kampagnen“ (#222).
  name: string;
  /** Kampagnen-ID, der feste Schlüssel aus Dispatch-Metadaten und Logs. */
  key: string;
  priority: number | null;
  /** Anteil Leitungen %; null = keine eigene Grenze. */
  lineShare: number | null;
  /** Tageslimit Anrufe; null = keine eigene Grenze. */
  dailyLimit: number | null;
  test: boolean;
  /**
   * Pflichtangaben wie im Dispatcher („Select calls“, campaignOk; #524, M21): Kampagnen-ID im festen Format,
   * Name und Produkt gesetzt und nicht zu lang, Ziel nicht zu lang. Ohne sie wählt der Dispatcher die Kampagne nicht.
   */
  complete: boolean;
}

export interface Call {
  id: string;
  start: string | null;
  outcome: string;
  agent: string;
  test: boolean;
  /** Record-ID aus Anrufe.Kampagne, für das Tageslimit je Kampagne (#524, M21); null = keine. */
  campaign: string | null;
}

export interface Offer {
  id: string;
  status: string;
  finalPrice: number;
  validUntil: string | null;
  test: boolean;
  /** Record-ID aus Angebote.Kampagne (von create_offer gesetzt, #213); null = keine. */
  campaign: string | null;
  /** Record-ID aus Angebote.Lead. */
  lead: string | null;
  /** Endpreis steht in Airtable. Ist das Feld leer, bleibt finalPrice 0 (für Summen); die Historie zeigt dann einen Strich. */
  hasPrice: boolean;
}

export interface Payment {
  id: string;
  status: string;
  expected: number;
  received: number;
  test: boolean;
  /** Record-ID aus Zahlungen.Angebot; darüber kommt die Zahlung zu ihrer Kampagne. */
  offer: string | null;
  /** Record-ID aus Zahlungen.Lead. */
  lead: string | null;
  /** Betrag erwartet bzw. Betrag erhalten steht in Airtable; sonst bleibt der Wert 0 (für Summen). */
  hasExpected: boolean;
  hasReceived: boolean;
  /** Zahlungen.Bezahlt am (#233: Stripe-Gebühr im Monat). */
  paidAt: string | null;
}

export interface ErrorRow {
  id: string;
  time: string | null;
  level: string;
  source: string;
  workflow: string;
  short: string;
  message: string;
  leadId: string;
  callId: string;
  alertSent: boolean;
  test: boolean;
}

export interface Raw {
  fetchedAt: string;
  config: Record<string, string>;
  leads: Lead[];
  calls: Call[];
  offers: Offer[];
  payments: Payment[];
  errors: ErrorRow[];
  /** Alle Kampagnen, in jedem Status (seit #222; welche läuft, rechnet summary.ts). */
  campaigns: Campaign[];
  /** Kein Kanal ist anbietbar (Aktiv, Einkauf netto > 0, Listenpreis SC > 0, Verkaufspreis netto >= Einkauf netto; #460): sperrt den Echtbetrieb (Schema-Regel 3, #219). */
  noOfferableChannel: boolean;
  /** Tabellen, bei denen die Seitengrenze erreicht wurde: Zahlen sind dann Untergrenzen. */
  truncated: string[];
}

export interface CallStats {
  total: number;
  answered: number;
  notReached: number;
  failed: number;
  running: number;
  stuck: number;
  /** Anteil an den Anrufen mit Ergebnis; null, wenn es noch keinen gibt. */
  answerRate: number | null;
  failRate: number | null;
}

export interface Summary {
  scope: Scope;
  generatedAt: string;
  dataAt: string;
  mode: {
    state: 'stopped' | 'config_error' | 'outside_window' | 'ready' | 'unknown';
    reasonCode: ReasonCode;
    dialEnabled: boolean | null;
    /** Der Dispatcher wählt nur Testdaten-Leads; Gründe in testOnlyReasons. */
    testOnly: boolean;
    testOnlyReasons: TestOnlyReason[];
    timezone: string;
    callDays: number[];
    windowStart: string;
    windowEnd: string;
  };
  /** configured = wirksame Leitungszahl (Wunsch `requested`, gedeckelt durch `hardLimit`). */
  lines: { configured: number; requested: number; hardLimit: number; busy: number; free: number };
  calls: {
    today: CallStats;
    last7: CallStats;
    perDay: { date: string; total: number; answered: number; failed: number }[];
    outcomes: { key: string; count: number }[];
  };
  queue: {
    dialableNow: number;
    waiting: number;
    callbacksDue: number;
    callbacksOverdue: number;
    callbacksScheduled: number;
    callbacksBlocked: number;
    secondCalls: number;
    maxAttempts: number;
  };
  review: {
    count: number;
    items: { id: string; firma: string; status: string; note: string; lastAttempt: string | null; attempts: number; test: boolean }[];
  };
  /** Leads mit Eligibility Status = needs_review: ein Mensch gibt frei oder lehnt ab (#288, ADR-0029). */
  inReview: {
    count: number;
    items: { id: string; firma: string; reasons: string[]; checkedAt: string | null; test: boolean }[];
  };
  pipeline: { status: string; count: number }[];
  offers: {
    byStatus: { status: string; count: number }[];
    openCount: number;
    openValue: number;
    expiringSoon: number;
    overdueOpen: number;
  };
  payments: {
    byStatus: { status: string; count: number }[];
    pendingAmount: number;
    paidAmount: number;
    mismatch: number;
    failed: number;
  };
  onboarding: { paid: number; pending: number; fulfilled: number };
  errors: {
    open: { critical: number; error: number; warn: number; info: number };
    items: Omit<ErrorRow, 'test'>[];
  };
  truncated: string[];
}

// ---- Seiten Kampagnen, Leads, Scraping, Fehler und Alerts (#222) ----

/** Jede Antwort einer Seite nennt sich im Feld page; „lead“ ist die Historie eines Leads. */
export type PageName = 'campaigns' | 'leads' | 'lead' | 'scraping' | 'alerts' | 'jobgroups' | 'calls' | 'transcript';

/**
 * Ein Anruf für die Zahlen je Kampagne und die Historie eines Leads: alle Anrufe bis zur Seitengrenze,
 * nicht nur die letzten 7 Tage. Nur Eckdaten, keine Zusammenfassung, keine Nummer.
 */
export interface CampaignCall {
  id: string;
  start: string | null;
  outcome: string;
  test: boolean;
  /** Record-ID aus Anrufe.Kampagne (vom Dispatcher gesetzt, #212); null = keine. */
  campaign: string | null;
  /** Record-ID aus Anrufe.Lead. */
  lead: string | null;
  durationSec: number | null;
  type: string;
  agent: string;
  /** Anrufe.Call-ID (= Raumname in LiveKit); Schlüssel der Transkript-Ablage (#483). Leer, wenn der Anruf keine hat. */
  callId: string;
}

/** Aktion (benannter Rabatt mit Zeitraum). Ohne „Info für die Agentin“. */
export interface Action {
  id: string;
  name: string;
  campaign: string | null;
  active: boolean;
  /** Ganze Zahl: 10 = 10 %. */
  percent: number | null;
  kind: string;
  level: string;
  from: string | null;
  to: string | null;
}

export interface CampaignExtra {
  fetchedAt: string;
  calls: CampaignCall[];
  actions: Action[];
  /** Quell-Läufe für Kosten je Lead und Budget (#233); nur die Kostenfelder. null = nicht lesbar (Lesefehler). */
  runs: CostRun[] | null;
  truncated: string[];
}

/** Ein Abruf einer Quelle (Tabelle Quell-Läufe). Fehlende Zahlen bleiben null und werden nie zu 0. */
export interface SourceRun {
  id: string;
  source: string;
  provider: string;
  status: string;
  started: string | null;
  finished: string | null;
  read: number | null;
  valid: number | null;
  available: number | null;
  costUsd: number | null;
  capUsd: number | null;
  creditsPlanned: number | null;
  creditsMoved: number | null;
  creditsUsed: number | null;
  pot: string;
  campaign: string | null;
  error: string;
  test: boolean;
}

/** Quell-Lauf, soweit die Kosten ihn brauchen (#233). */
export type CostRun = Pick<SourceRun, 'id' | 'provider' | 'started' | 'costUsd' | 'creditsUsed' | 'campaign' | 'test'>;

/** Lead-Regel, soweit sie den Abruf steuert (Scraping-Felder). */
export interface LeadRule {
  id: string;
  name: string;
  campaign: string | null;
  active: boolean;
  scraping: boolean;
  /** Leer zählt als apify (airtable/schema.md, Lead-Regeln.Lieferant). */
  supplier: string;
  sources: string[];
  ageFrom: number | null;
  ageTo: number | null;
  limitPerRun: number | null;
  capRunUsd: number | null;
  capMonthUsd: number | null;
  schedule: string;
}

export interface ScrapingExtra {
  fetchedAt: string;
  runs: SourceRun[];
  rules: LeadRule[];
  truncated: string[];
}

export interface AlertsExtra {
  fetchedAt: string;
  /** Erledigte Einträge der letzten 7 Tage. */
  resolved: ErrorRow[];
  truncated: string[];
}

export type CampaignPhase =
  | 'running' | 'test_running' | 'draft' | 'paused' | 'finished' | 'no_legal_basis' | 'no_start' | 'not_started' | 'ended' | 'unknown';

export interface MoneyStats {
  offers: { total: number; open: number; openValue: number };
  payments: { total: number; paid: number; paidAmount: number; pending: number; pendingAmount: number };
  /**
   * Datensätze, deren Betrag in Airtable fehlt und deshalb mit 0 in einer Summe steht: offene Angebote ohne Endpreis,
   * bezahlte Zahlungen ohne „Betrag erhalten“, offene Zahlungen ohne „Betrag erwartet“. Über 0 sind die Summen Untergrenzen.
   */
  missingAmounts: number;
}

export interface CampaignRow extends MoneyStats {
  id: string;
  name: string;
  key: string;
  status: string;
  phase: CampaignPhase;
  start: string | null;
  end: string | null;
  priority: number | null;
  lineShare: number | null;
  dailyLimit: number | null;
  test: boolean;
  leads: number;
  calls: CallStats;
  /** Anrufe heute im gewählten Filter. */
  callsToday: number;
  /** Anrufe heute über alle Daten: so zählt der Dispatcher gegen das Tageslimit. */
  callsTodayAll: number;
  actions: (Omit<Action, 'campaign'> & { validToday: boolean })[];
  /** Kosten je Anruf und je Lead über die ganze Laufzeit, im gewählten Filter (#233). */
  costs: CampaignCosts;
}

export interface CampaignCosts {
  calls: CallCosts;
  leads: LeadCosts;
}

/** Kopf jeder Seiten-Antwort. */
export interface PageBase {
  page: PageName;
  scope: Scope;
  generatedAt: string;
  dataAt: string;
  timezone: string;
  truncated: string[];
}

export interface CampaignsPage extends PageBase {
  page: 'campaigns';
  today: string;
  campaigns: CampaignRow[];
  /** Datensätze ohne Kampagne. */
  unassigned: MoneyStats & { leads: number; calls: CallStats; callsToday: number; costs: CampaignCosts };
  /** Monatsbudget je Anbieter, über alle Daten (#233). */
  budget: Budget;
  /** false = Quell-Läufe für die Kosten nicht lesbar; Lead-Kosten fehlen dann, statt „keine Läufe“ zu zeigen. */
  costRunsReadable: boolean;
}

export interface LeadItem {
  id: string;
  firma: string;
  status: string;
  nextStep: string;
  eligibility: string;
  attempts: number;
  lastAttempt: string | null;
  nextAttempt: string | null;
  callbackAt: string | null;
  dialable: boolean;
  dnc: boolean;
  hasPhone: boolean;
  campaign: string | null;
  note: string;
  test: boolean;
}

export interface LeadsQuery {
  q: string;
  status: string;
  campaign: string;
}

export interface LeadsPage extends PageBase {
  page: 'leads';
  query: LeadsQuery;
  /** Leads im gewählten Filter (Alle / Echtdaten / Testdaten), vor Suche und Status. */
  total: number;
  matches: number;
  limit: number;
  items: LeadItem[];
  statuses: { status: string; count: number }[];
  campaigns: { id: string; name: string }[];
}

export interface LeadDetail extends PageBase {
  page: 'lead';
  lead: LeadItem;
  campaignName: string;
  calls: (Omit<CampaignCall, 'campaign' | 'lead' | 'callId'> & { campaignName: string })[];
  /** Die Tabelle Anrufe ist größer als die Abfragegrenze: ältere Anrufe können fehlen. */
  callsTruncated: boolean;
  /** Ein Betrag, der in Airtable fehlt, ist null und erscheint als Strich, nie als 0 €. */
  offers: { id: string; status: string; finalPrice: number | null; validUntil: string | null; test: boolean }[];
  payments: { id: string; status: string; expected: number | null; received: number | null; test: boolean }[];
}

/** Eine Zeile der Seite „Gespräche“ (#483): Eckdaten eines Anrufs, ohne Nummer und ohne Zusammenfassung. */
export interface CallRow {
  id: string;
  start: string | null;
  type: string;
  outcome: string;
  durationSec: number | null;
  agent: string;
  campaignName: string;
  /** Firma des Leads aus dem Grundstand; leer, wenn der Lead dort nicht steht. */
  firma: string;
  test: boolean;
  /** false = der Anruf hat keine Call-ID; dann kann es kein Transkript geben. */
  hasCallId: boolean;
}

export interface CallsPage extends PageBase {
  page: 'calls';
  /** Anrufe im gewählten Filter, vor der Kürzung auf die Liste. */
  total: number;
  calls: CallRow[];
  /** Die Tabelle Anrufe ist größer als die Abfragegrenze: ältere Anrufe können fehlen. */
  callsTruncated: boolean;
  /** false = die Ablage (R2) ist an diesem Worker nicht angeschlossen. */
  storeConfigured: boolean;
}

export type TranscriptRole = 'agent' | 'user' | 'tool';

/** Ein Eintrag eines Transkripts, wie ihn die Seite zeigt. */
export interface TranscriptItem {
  role: TranscriptRole;
  text: string;
  /** Zeitpunkt des Eintrags (ISO) oder null. */
  at: string | null;
}

/**
 * ok = Transkript gelesen; missing = zu diesem Anruf liegt keines in der Ablage; invalid = die Datei ist nicht
 * lesbar; not_configured = keine Ablage angeschlossen; no_call_id = der Anruf hat keine Call-ID;
 * error = die Ablage hat nicht geantwortet.
 */
export type TranscriptState = 'ok' | 'missing' | 'invalid' | 'not_configured' | 'no_call_id' | 'error';

export interface TranscriptPage extends PageBase {
  page: 'transcript';
  call: CallRow;
  state: TranscriptState;
  items: TranscriptItem[];
  /** Einträge in der Datei; größer als items.length, wenn die Anzeige gekürzt hat. */
  itemCount: number;
}

export interface RunTotals {
  runs: number;
  failed: number;
  /** null = kein Lauf hat den Wert. */
  read: number | null;
  valid: number | null;
  costUsd: number | null;
  creditsUsed: number | null;
}

export interface ScrapingPage extends PageBase {
  page: 'scraping';
  month: string;
  totals: { month: RunTotals; loaded: RunTotals };
  bySource: ({ source: string } & RunTotals)[];
  runCount: number;
  runs: (Omit<SourceRun, 'campaign'> & { campaignName: string })[];
  rules: (Omit<LeadRule, 'campaign'> & { campaignName: string })[];
}

export interface AlertsPage extends PageBase {
  page: 'alerts';
  /** other = offene Einträge mit leerer oder unbekannter Stufe; sie lösen keinen Alert aus. */
  open: { critical: number; error: number; warn: number; info: number; other: number };
  /** Offene Einträge error/critical ohne „Alert gesendet“: der Workflow „Alert“ meldet sie beim nächsten Lauf. */
  alertPending: number;
  alertSent: number;
  bySource: { status: string; count: number }[];
  /** Die häufigsten Workflows; workflowCount nennt, wie viele es insgesamt sind. */
  byWorkflow: { status: string; count: number }[];
  workflowCount: number;
  openCount: number;
  items: Omit<ErrorRow, 'test'>[];
  resolvedCount: number;
  resolved: Omit<ErrorRow, 'test'>[];
}

// ---- Seite Berufsgruppen (#284, ADR-0031): nur Anzeige ----

/** Status eines Vorschlags wie in Airtable (Suchbegriff-Vorschläge.Status). */
export type ProposalStatus = 'vorgeschlagen' | 'angenommen' | 'abgelehnt' | 'verfallen' | 'umgesetzt';

/** Ein Vorschlag zu den Suchbegriffen einer Lead-Regel. Ohne „Entschieden von“ und ohne „Notiz“. */
export interface Proposal {
  id: string;
  term: string;
  /** aufnehmen | streichen; leer, wenn in Airtable nichts gewählt ist. */
  kind: string;
  rule: string | null;
  group: string;
  reason: string;
  metrics: string;
  dataDate: string | null;
  status: string;
  expires: string | null;
  decidedAt: string | null;
  implementedAt: string | null;
}

export interface JobReport {
  id: string;
  name: string;
  createdAt: string | null;
  dataDate: string | null;
  /** Indeed hatte beim Lauf keinen neueren Stand als im Vormonat. */
  stale: boolean;
  summary: string;
  credits: number | null;
}

/** Lead-Regel mit ihren Suchbegriffen (ein Begriff je Zeile; leer = Liste aus dem Quelltext). */
export interface RuleTerms {
  id: string;
  name: string;
  campaign: string | null;
  terms: string[];
}

export interface JobGroupsExtra {
  fetchedAt: string;
  reports: JobReport[];
  proposals: Proposal[];
  rules: RuleTerms[];
  truncated: string[];
}

export interface ProposalRow extends Omit<Proposal, 'rule'> {
  ruleName: string;
  campaignName: string;
}

export interface JobGroupsPage extends PageBase {
  page: 'jobgroups';
  today: string;
  /** Der neueste Bericht; null, solange keiner angelegt ist. */
  report: JobReport | null;
  reportCount: number;
  counts: Record<ProposalStatus, number> & { other: number };
  /** Offene Vorschläge, die am frühesten verfallen, zuerst. expired: „Verfällt am“ liegt vor heute. */
  open: (ProposalRow & { expired: boolean })[];
  openCount: number;
  /** Entschiedene, verfallene und umgesetzte Vorschläge, neueste zuerst. */
  history: ProposalRow[];
  historyCount: number;
  rules: { id: string; name: string; campaignName: string; terms: string[]; termCount: number; fromRepo: boolean }[];
}
