// Auswertung der Airtable-Daten für das Dashboard. Reine Funktionen ohne Netz.
//
// Die Regeln für "wählbar" und "Wählbetrieb" spiegeln den Dispatcher
// (n8n/workflows/src/dispatcher.ts, Nodes "Gate" und "Select calls") und
// airtable/schema.md, Regeln 2, 3 und 10. Ändert sich der Dispatcher, muss
// diese Datei mitgezogen werden. test/dispatcher-compare.test.ts führt den Code
// der beiden Nodes aus und vergleicht das Ergebnis mit dieser Datei (#524, M21).
//
// Nicht gespiegelt: ob die Kampagne einen gültigen Leitfaden hat (eigene Tabelle,
// kostet je Abruf eine Airtable-Anfrage mehr), die Aufteilung der Leitungen nach
// „Anteil Leitungen %“ über 0 und der Stopp nach drei Fehlschlägen in Folge.

import type { Call, CallStats, Campaign, Lead, Raw, ReasonCode, Scope, Summary, TestOnlyReason } from './types.ts';

export const DEFAULT_TZ = 'Europe/Berlin';
/**
 * Takt des Dispatchers (Trigger „Every 2 min (Mo-Fr 8-18)“, Cron siehe `cron` unten, in n8n Europe/Berlin):
 * Mo–Fr, erster Lauf 08:00, letzter 17:58. Außerhalb startet nur noch der Sofort-Lauf nach einem Anrufende.
 */
export const DISPATCHER_SCHEDULE = { cron: '*/2 8-17 * * 1-5', timezone: 'Europe/Berlin', days: [1, 2, 3, 4, 5], fromHour: 8, toHour: 17 } as const;
/** Wie im Dispatcher („Find active calls“): Eine Nummer, die ein anderer Lead in den letzten 20 Stunden gewählt hat, wird nicht gewählt. */
export const RECENT_PHONE_HOURS = 20;
const DEFAULT_SLOTS = '09:00-11:30,13:00-15:00,15:00-16:45';

/** Lead-Zustände, in denen nicht mehr gewählt wird (Schema-Regel 2). */
const NO_DIAL_STATUS = new Set(['paid', 'onboarding_pending', 'fulfilled', 'closed_lost', 'no_fit', 'dnc']);
/** Zusätzlich erledigt für die Prüfliste: hier muss niemand mehr eingreifen. */
export const SETTLED_STATUS = new Set([...NO_DIAL_STATUS, 'inactive']);

const ANSWERED = new Set([
  'closed', 'second_appointment_booked', 'offer_promised', 'material_promised', 'callback_agreed',
  'no_fit', 'no_interest', 'dnc_requested', 'wrong_person',
]);
const NOT_REACHED = new Set(['voicemail', 'no_answer']);
const OUTCOME_ORDER = [...ANSWERED, ...NOT_REACHED, 'failed'];

export const LEAD_STATUS_ORDER = [
  'new', 'reached', 'qualified', 'proposal_pending', 'second_call_scheduled', 'negotiating', 'verbally_closed',
  'payment_pending', 'paid', 'onboarding_pending', 'fulfilled', 'closed_lost', 'no_fit', 'dnc', 'inactive',
];
const OFFER_STATUS_ORDER = ['draft', 'sent', 'accepted', 'payment_pending', 'paid', 'rejected', 'expired'];
export const OFFER_OPEN = new Set(['sent', 'accepted', 'payment_pending']);
const PAYMENT_STATUS_ORDER = ['pending', 'paid', 'failed', 'expired', 'refunded', 'amount_mismatch'];

/** Annahme: Ein fälliger Rückruf gilt nach 60 Minuten als überfällig. */
export const CALLBACK_OVERDUE_MINUTES = 60;
/** Annahme: Ein offenes Angebot "läuft bald ab", wenn die Frist in höchstens 2 Tagen endet. */
export const OFFER_EXPIRING_DAYS = 2;
/** Ein Anruf ohne Ergebnis gilt als hängen geblieben, wenn er so lange über max_call_seconds liegt. */
const STUCK_GRACE_SECONDS = 300;
/** Gesprächsgrenze nach derselben Regel wie „Gate“ im Dispatcher (60 bis 1800, sonst 600; #640) plus Zuschlag. */
export const stuckAfter = (config: Raw['config']): number =>
  (Math.min(1800, Math.max(60, Number(config.max_call_seconds) || 600)) + STUCK_GRACE_SECONDS) * 1000;
const REVIEW_LIMIT = 50;
const ERROR_LIMIT = 50;

export interface LocalTime {
  date: string;
  weekday: number;
  minutes: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function formatter(tz: string): Intl.DateTimeFormat {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: tz });
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: DEFAULT_TZ });
  }
}

export function localTime(fmt: Intl.DateTimeFormat, d: Date): LocalTime {
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(d)) p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday: WEEKDAYS[p.weekday] ?? 0,
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

function hm(value: string | undefined, fallback: string): number {
  const parts = String(value || fallback).split(':');
  const minutes = Number(parts[0]) * 60 + Number(parts[1] || 0);
  return Number.isFinite(minutes) ? minutes : hm(fallback, fallback);
}

function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export const time = (value: string | null): number => (value ? Date.parse(value) : NaN);
export const byScope = <T extends { test: boolean }>(rows: T[], scope: Scope): T[] =>
  scope === 'all' ? rows : rows.filter((r) => r.test === (scope === 'test'));

export function countBy<T>(rows: T[], key: (row: T) => string, order: string[]): { status: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const k = key(row) || '(leer)';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const known = order.filter((k) => counts.has(k));
  const unknown = [...counts.keys()].filter((k) => !order.includes(k)).sort();
  return [...known, ...unknown].map((status) => ({ status, count: counts.get(status) ?? 0 }));
}

export function callStats(calls: Pick<Call, 'start' | 'outcome'>[], nowMs: number, stuckAfterMs: number): CallStats {
  const s: CallStats = { total: calls.length, answered: 0, notReached: 0, failed: 0, running: 0, stuck: 0, answerRate: null, failRate: null };
  for (const c of calls) {
    if (!c.outcome) {
      if (nowMs - time(c.start) > stuckAfterMs) s.stuck += 1;
      else s.running += 1;
    } else if (ANSWERED.has(c.outcome)) s.answered += 1;
    else if (NOT_REACHED.has(c.outcome)) s.notReached += 1;
    else if (c.outcome === 'failed') s.failed += 1;
  }
  const finished = s.total - s.running - s.stuck;
  if (finished > 0) {
    s.answerRate = s.answered / finished;
    s.failRate = s.failed / finished;
  }
  return s;
}

/** JJJJ-MM-TT und ein echtes Kalenderdatum (kein 2027-02-30). */
function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function modeOf(raw: Raw, now: LocalTime, schedule: LocalTime): Summary['mode'] {
  const cfg = raw.config;
  const timezone = cfg.timezone || DEFAULT_TZ;
  // #508: wie im Dispatcher – Samstag und Sonntag sind fest gesperrt.
  // Wie im Dispatcher: leer oder nur Leerzeichen = Standard Mo–Fr; ein leerer Teil ("1,,2") ist ungültig.
  const dayEntries = (String(cfg.call_days || '').trim() || '1,2,3,4,5').split(',').map((x) => x.trim());
  const callDays = dayEntries.map(Number).filter((x) => x >= 1 && x <= 5 && Number.isInteger(x));
  const windowStart = cfg.call_window_start || '09:00';
  const windowEnd = cfg.call_window_end || '17:00';

  const testOnlyReasons: TestOnlyReason[] = [];
  if (cfg.test_mode !== 'false') testOnlyReasons.push('test_mode');
  if (raw.noOfferableChannel) testOnlyReasons.push('no_offerable_channel');
  if (!cfg.anzeigenummer) testOnlyReasons.push('no_caller_id');

  const base = {
    dialEnabled: cfg.dial_enabled === undefined ? null : cfg.dial_enabled === 'true',
    testOnly: testOnlyReasons.length > 0,
    testOnlyReasons,
    timezone,
    callDays,
    windowStart,
    windowEnd,
  };
  const result = (state: Summary['mode']['state'], reasonCode: ReasonCode): Summary['mode'] => ({ state, reasonCode, ...base });

  if (cfg.dial_enabled === undefined) return result('unknown', 'dial_enabled_missing');
  if (cfg.dial_enabled !== 'true') return result('stopped', 'kill_switch');
  if (!/^[A-Za-z0-9]{8,64}$/.test(cfg.livekit_api_key || '')) {
    return result('config_error', 'livekit_key');
  }
  // #232 (N3): wie im „Gate“ des Dispatchers. Leer heißt Standardadresse; sonst nur https://<projekt>.livekit.cloud.
  const livekitUrl = String(cfg.livekit_http_url || '').replace(/\/$/, '');
  if (livekitUrl && !/^https:\/\/[a-z0-9-]+\.livekit\.cloud$/i.test(livekitUrl)) {
    return result('config_error', 'livekit_url');
  }
  // #508: wie im Dispatcher – ein ungültiger Sperrtag stoppt das Wählen.
  const blocked = String(cfg.sperrtage || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  if (blocked.some((d) => !isIsoDate(d))) return result('config_error', 'sperrtage_invalid');
  // #529: wie im Dispatcher – ein Eintrag in call_days, der keine Zahl von 1 bis 7 ist, stoppt das Wählen.
  if (dayEntries.some((x) => !/^[1-7]$/.test(x))) return result('config_error', 'call_days_invalid');
  if (!callDays.includes(now.weekday)) return result('outside_window', 'no_call_day');
  if (blocked.includes(now.date)) return result('outside_window', 'blocked_day');
  // Der Dispatcher startet den letzten Anruf 15 Minuten vor Fensterende.
  if (now.minutes < hm(windowStart, '09:00') || now.minutes > hm(windowEnd, '17:00') - 15) {
    return result('outside_window', 'outside_hours');
  }
  // #524 (M21): Der Takt läuft nur Mo–Fr von 8 bis 18 Uhr (Europe/Berlin), auch wenn die Anrufzeit in Config weiter reicht.
  const hour = Math.floor(schedule.minutes / 60);
  if (!DISPATCHER_SCHEDULE.days.includes(schedule.weekday as 1) || hour < DISPATCHER_SCHEDULE.fromHour || hour > DISPATCHER_SCHEDULE.toHour) {
    return result('outside_window', 'outside_schedule');
  }
  return result('ready', 'ready');
}

/**
 * Läuft die Kampagne an diesem Tag (Datum in Config.timezone)? Wie im Dispatcher (Node "Select calls", #212):
 * Status Aktiv (Test nur für Testdaten-Leads), Start erreicht, Ende nicht vorbei, Rechtsgrundlage gesetzt.
 */
export function campaignRunsOn(c: Pick<Campaign, 'status' | 'start' | 'end' | 'legalBasis'> | undefined, day: string, test: boolean): boolean {
  if (!c || !c.legalBasis || !c.start) return false;
  if (!(c.status === 'Aktiv' || (test && c.status === 'Test'))) return false;
  return c.start.slice(0, 10) <= day && (!c.end || c.end.slice(0, 10) >= day);
}

function inSlot(slots: { from: number; to: number }[], index: number | null, minutes: number): boolean {
  if (index === null) return true;
  const slot = slots[index];
  return !slot || (minutes >= slot.from && minutes <= slot.to);
}

const HARD_LIMIT_DEFAULT = 3;
const HARD_LIMIT_CEILING = 20;

function wholeNumber(value: string | undefined, fallback: number): number {
  const n = Number(value === undefined || value === '' ? fallback : value);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

/**
 * Leitungszahl wie im Dispatcher (Node "Gate", ADR-0020): Wunsch aus max_parallel_calls,
 * gedeckelt durch max_parallel_hard_limit (Standard 3) und nie über 20.
 */
export function lineLimits(cfg: Record<string, string>): { configured: number; requested: number; hardLimit: number } {
  const hardLimit = Math.min(HARD_LIMIT_CEILING, Math.max(0, wholeNumber(cfg.max_parallel_hard_limit, HARD_LIMIT_DEFAULT)));
  const requested = Math.max(0, wholeNumber(cfg.max_parallel_calls, 1));
  return { configured: Math.min(requested, hardLimit), requested, hardLimit };
}

export function buildSummary(raw: Raw, now: Date, scope: Scope): Summary {
  const cfg = raw.config;
  const nowMs = now.getTime();
  const fmt = formatter(cfg.timezone || DEFAULT_TZ);
  const local = localTime(fmt, now);
  const mode = modeOf(raw, local, localTime(formatter(DISPATCHER_SCHEDULE.timezone), now));

  // Leitungen sind eine gemeinsame Ressource: immer über alle Leads, unabhängig vom Filter.
  const { configured, requested, hardLimit } = lineLimits(cfg);
  const busy = raw.leads.filter((l) => time(l.reservedUntil) > nowMs).length;

  const leads = byScope(raw.leads, scope);
  const maxAttempts = Math.max(1, Number(cfg.max_attempts || 12)) || 12;
  const slots = String(cfg.retry_slots || DEFAULT_SLOTS).split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [from, to] = s.split('-');
    return { from: hm(from, '00:00'), to: hm(to || from, '23:59') };
  });

  // Wie im Dispatcher (#212): nur mit laufender Kampagne. Status Test nur für Testdaten-Leads.
  // Ob die Kampagne einen gültigen Leitfaden hat, prüft nur der Dispatcher.
  const campaigns = new Map((raw.campaigns ?? []).map((c) => [c.id, c]));
  const campaignRunning = (l: Lead): boolean => campaignRunsOn(l.campaign ? campaigns.get(l.campaign) : undefined, local.date, l.test);
  // #524 (M21): Pflichtangaben der Kampagne (campaignOk) und „Anteil Leitungen %“ = 0 (bewusst keine Leitung).
  const campaignUsable = (l: Lead): boolean => {
    const c = l.campaign ? campaigns.get(l.campaign) : undefined;
    return !!c && c.complete !== false && !(typeof c.lineShare === 'number' && c.lineShare <= 0);
  };
  const mayDial = (l: Lead): boolean =>
    l.dialable && !l.dnc && l.hasPhone && !NO_DIAL_STATUS.has(l.status) && l.attempts < maxAttempts
    && (l.test || l.eligibility === 'eligible') && (!mode.testOnly || l.test) && campaignRunning(l) && campaignUsable(l);

  // #524 (M21) Tageslimit je Kampagne: Anrufe von heute (Datum in Config.timezone), über alle Leads, unabhängig vom Filter.
  const leftToday = new Map<string, number>();
  for (const c of campaigns.values()) {
    if (typeof c.dailyLimit === 'number') leftToday.set(c.id, Math.max(0, Math.floor(c.dailyLimit)));
  }
  for (const c of raw.calls) {
    const startMs = time(c.start);
    if (!c.campaign || !leftToday.has(c.campaign) || !Number.isFinite(startMs)) continue;
    if (localTime(fmt, new Date(startMs)).date === local.date) leftToday.set(c.campaign, Math.max(0, (leftToday.get(c.campaign) ?? 0) - 1));
  }
  // #524 (M21) Doppelte Nummern: Eine Nummer, auf der gerade ein Gespräch läuft oder die ein anderer Lead in den
  // letzten 20 Stunden gewählt hat, wird nicht gewählt; je Lauf wählt der Dispatcher eine Nummer nur einmal.
  const recentByPhone = new Map<number, string[]>();
  const busyPhones = new Set<number>();
  for (const l of raw.leads) {
    if (l.storedPhoneGroup == null) continue;
    const reserved = time(l.reservedUntil) > nowMs;
    if (reserved) busyPhones.add(l.storedPhoneGroup);
    if (reserved || time(l.lastAttempt) > nowMs - RECENT_PHONE_HOURS * 3_600_000) {
      recentByPhone.set(l.storedPhoneGroup, [...(recentByPhone.get(l.storedPhoneGroup) ?? []), l.id]);
    }
  }
  const phoneTaken = (l: Lead): boolean => l.phoneGroup != null
    && (busyPhones.has(l.phoneGroup) || (recentByPhone.get(l.phoneGroup) ?? []).some((id) => id !== l.id));
  const phonesCounted = new Set<number>();
  /** Würde der Dispatcher diesen fälligen Lead jetzt wählen? Zählt Nummer und Tageslimit mit. */
  const takeNow = (l: Lead): boolean => {
    if (phoneTaken(l) || (l.phoneGroup != null && phonesCounted.has(l.phoneGroup))) return false;
    const left = l.campaign ? leftToday.get(l.campaign) : undefined;
    if (left !== undefined && left <= 0) return false;
    if (left !== undefined && l.campaign) leftToday.set(l.campaign, left - 1);
    if (l.phoneGroup != null) phonesCounted.add(l.phoneGroup);
    return true;
  };
  const isCallback = (l: Lead): boolean => l.nextStep === 'callback_agreed' && !!l.callbackAt;

  const queue: Summary['queue'] = {
    dialableNow: 0, waiting: 0, callbacksDue: 0, callbacksOverdue: 0, callbacksScheduled: 0, callbacksBlocked: 0, secondCalls: 0, maxAttempts,
  };
  // Reihenfolge wie im Dispatcher: Rückrufe vor den übrigen Leads. So bekommt bei knappem Tageslimit oder
  // doppelter Nummer der Rückruf den Platz. Zweittermine zählen hier nicht mit (nur über den Termin gewählt).
  const ordered = [...leads].sort((a, b) => Number(isCallback(b)) - Number(isCallback(a)));
  for (const l of ordered) {
    const callback = isCallback(l);
    if (!mayDial(l)) {
      if (callback && !SETTLED_STATUS.has(l.status)) queue.callbacksBlocked += 1;
      continue;
    }
    if (time(l.reservedUntil) > nowMs) continue; // gerade im Gespräch, zählt bei den Leitungen
    if (l.status === 'second_call_scheduled') {
      queue.secondCalls += 1; // wird nur über den Termin gewählt
      continue;
    }
    const due = !l.nextAttempt || time(l.nextAttempt) <= nowMs;
    const now_ = due && (callback || inSlot(slots, l.slot, local.minutes)) && takeNow(l);
    if (now_) queue.dialableNow += 1;
    else queue.waiting += 1;
    if (callback) {
      if (!due) queue.callbacksScheduled += 1;
      else {
        queue.callbacksDue += 1;
        if (nowMs - time(l.callbackAt) > CALLBACK_OVERDUE_MINUTES * 60_000) queue.callbacksOverdue += 1;
      }
    }
  }

  const reviewAll = leads
    .filter((l) => !l.dialable && l.note.trim() !== '' && !SETTLED_STATUS.has(l.status))
    .sort((a, b) => (time(b.lastAttempt) || 0) - (time(a.lastAttempt) || 0));

  // #288: Leads, die auf die Entscheidung eines Menschen warten. Neueste Prüfung zuerst.
  // Abgelehnte fallen sofort heraus: die Automation schaltet nur Wählbar aus, blocked setzt lead-core
  // erst beim nächsten Lauf. Ein freigegebener Lead, der noch needs_review trägt, bleibt sichtbar.
  const inReviewAll = leads
    .filter((l) => l.eligibility === 'needs_review' && l.reviewDecision !== 'abgelehnt' && !SETTLED_STATUS.has(l.status))
    .sort((a, b) => (time(b.checkedAt) || 0) - (time(a.checkedAt) || 0));

  // Anrufe: heute und die letzten 7 Kalendertage in der Zeitzone aus Config.
  const days = Array.from({ length: 7 }, (_, i) => shiftDate(local.date, i - 6));
  const perDayMap = new Map(days.map((date) => [date, [] as Call[]]));
  for (const c of byScope(raw.calls, scope)) {
    const startMs = time(c.start);
    if (!Number.isFinite(startMs)) continue;
    perDayMap.get(localTime(fmt, new Date(startMs)).date)?.push(c);
  }
  const stuckAfterMs = stuckAfter(cfg);
  const week = days.flatMap((d) => perDayMap.get(d) ?? []);
  const outcomeCounts = countBy(week.filter((c) => c.outcome), (c) => c.outcome, OUTCOME_ORDER);
  const outcomes = outcomeCounts
    .map((o, index) => ({ key: o.status, count: o.count, index }))
    .sort((a, b) => b.count - a.count || a.index - b.index)
    .map(({ key, count }) => ({ key, count }));

  const offers = byScope(raw.offers, scope);
  const openOffers = offers.filter((o) => OFFER_OPEN.has(o.status));
  const expiringLimit = shiftDate(local.date, OFFER_EXPIRING_DAYS);

  const payments = byScope(raw.payments, scope);
  const sum = (values: number[]): number => Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100;

  const errors = byScope(raw.errors, scope).sort((a, b) => (time(b.time) || 0) - (time(a.time) || 0));
  const open = { critical: 0, error: 0, warn: 0, info: 0 };
  for (const e of errors) if (Object.hasOwn(open, e.level)) open[e.level as keyof typeof open] += 1;

  const statusCount = (status: string): number => leads.filter((l) => l.status === status).length;

  return {
    scope,
    generatedAt: now.toISOString(),
    dataAt: raw.fetchedAt,
    mode,
    lines: { configured, requested, hardLimit, busy, free: Math.max(0, configured - busy) },
    calls: {
      today: callStats(perDayMap.get(local.date) ?? [], nowMs, stuckAfterMs),
      last7: callStats(week, nowMs, stuckAfterMs),
      perDay: days.map((date) => {
        const list = perDayMap.get(date) ?? [];
        return {
          date,
          total: list.length,
          answered: list.filter((c) => ANSWERED.has(c.outcome)).length,
          failed: list.filter((c) => c.outcome === 'failed').length,
        };
      }),
      outcomes,
    },
    queue,
    review: {
      count: reviewAll.length,
      items: reviewAll.slice(0, REVIEW_LIMIT).map((l) => ({
        id: l.id, firma: l.firma, status: l.status, note: l.note, lastAttempt: l.lastAttempt, attempts: l.attempts, test: l.test,
      })),
    },
    inReview: {
      count: inReviewAll.length,
      items: inReviewAll.slice(0, REVIEW_LIMIT).map((l) => ({
        id: l.id, firma: l.firma, reasons: l.eligibilityReasons, checkedAt: l.checkedAt, test: l.test,
      })),
    },
    pipeline: countBy(leads, (l) => l.status, LEAD_STATUS_ORDER),
    offers: {
      byStatus: countBy(offers, (o) => o.status, OFFER_STATUS_ORDER),
      openCount: openOffers.length,
      openValue: sum(openOffers.map((o) => o.finalPrice)),
      expiringSoon: openOffers.filter((o) => !!o.validUntil && o.validUntil >= local.date && o.validUntil <= expiringLimit).length,
      overdueOpen: openOffers.filter((o) => !!o.validUntil && o.validUntil < local.date).length,
    },
    payments: {
      byStatus: countBy(payments, (p) => p.status, PAYMENT_STATUS_ORDER),
      pendingAmount: sum(payments.filter((p) => p.status === 'pending').map((p) => p.expected)),
      paidAmount: sum(payments.filter((p) => p.status === 'paid').map((p) => p.received)),
      mismatch: payments.filter((p) => p.status === 'amount_mismatch').length,
      failed: payments.filter((p) => p.status === 'failed').length,
    },
    onboarding: { paid: statusCount('paid'), pending: statusCount('onboarding_pending'), fulfilled: statusCount('fulfilled') },
    errors: {
      open,
      items: errors.slice(0, ERROR_LIMIT).map(({ test: _test, ...rest }) => rest),
    },
    truncated: raw.truncated,
  };
}
