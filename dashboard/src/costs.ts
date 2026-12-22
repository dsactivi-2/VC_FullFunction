// Kosten je Anruf, je Lead und Monatsbudget je Anbieter (#233). Reine Funktionen ohne Netz, wie pages.ts.
//
// Quelle jeder Zahl (docs/runbooks/kosten-und-budget.md):
// - gemessen: steht so in Airtable. Apify-Kosten (Quell-Läufe.Kosten USD) und TheirStack-Credits
//   (Quell-Läufe.Credits verbraucht) schreibt der Abruf je Lauf; die Gesprächsdauer (Anrufe.Dauer Sek) der Agent.
// - gerechnet: Dauer × Preis je Minute aus Config (LiveKit, Telefonie, OpenAI) und Stripe-Gebühr aus Config
//   × bezahlte Zahlungen. Die Preise trägt Denis ein (#73, Punkt 8); ohne Preis gibt es keine Zahl, nie 0.
// Die Rechnung nimmt die Sekunden genau; rundet ein Anbieter auf ganze Minuten auf, ist die Zahl eine Untergrenze.
// Das Budget zählt alle Datensätze, auch Testdaten: Kosten entstehen auch im Test.
// Die Tagesbericht-Rechnung in n8n/workflows/src/tagesbericht.ts folgt denselben Regeln.

import { formatter, localTime, time } from './summary.ts';
import type { CampaignCall, Payment, SourceRun } from './types.ts';

/** Preise je Gesprächsminute in USD und Stripe-Gebühr je bezahlter Zahlung. Leer = nicht eingetragen. */
export const RATE_KEYS = {
  livekit: 'kosten_livekit_usd_je_min',
  telephony: 'kosten_telefonie_usd_je_min',
  openai: 'kosten_openai_usd_je_min',
  stripePercent: 'kosten_stripe_prozent',
  stripeFix: 'kosten_stripe_fix_eur',
} as const;

export type Provider = 'livekit' | 'telephony' | 'openai' | 'apify' | 'theirstack' | 'stripe';

/** Monatsbudget je Anbieter. Leer = kein Budget, kein Alert. */
export const BUDGET_KEYS: Record<Provider, string> = {
  livekit: 'budget_livekit_usd_monat',
  telephony: 'budget_telefonie_usd_monat',
  openai: 'budget_openai_usd_monat',
  apify: 'budget_apify_usd_monat',
  theirstack: 'budget_theirstack_credits_monat',
  stripe: 'budget_stripe_eur_monat',
};

export const THRESHOLD_KEY = 'budget_warnstufen_prozent';
/** Stufen aus dem Ticket #233: Alert bei 60 % und 85 %. */
export const DEFAULT_THRESHOLDS: [number, number] = [60, 85];

export const COST_CONFIG_KEYS: string[] = [...Object.values(RATE_KEYS), ...Object.values(BUDGET_KEYS), THRESHOLD_KEY];

const PROVIDERS: { provider: Provider; unit: 'USD' | 'EUR' | 'credits'; source: 'measured' | 'computed' }[] = [
  { provider: 'livekit', unit: 'USD', source: 'computed' },
  { provider: 'telephony', unit: 'USD', source: 'computed' },
  { provider: 'openai', unit: 'USD', source: 'computed' },
  { provider: 'apify', unit: 'USD', source: 'measured' },
  { provider: 'theirstack', unit: 'credits', source: 'measured' },
  { provider: 'stripe', unit: 'EUR', source: 'computed' },
];

const round = (v: number, digits = 2): number => Math.round(v * 10 ** digits) / 10 ** digits;

/**
 * Zahl ≥ 0 aus Config; leer, keine Zahl oder negativ = null. Punkt oder Komma als Dezimaltrenner, ohne Tausenderpunkt.
 * Mehrdeutig und deshalb null: „1.500“ (Tausenderpunkt oder 1,5?) und alles mit Punkt und Komma. „0.015“ bleibt gültig.
 */
export function configNumber(value: string | undefined): number | null {
  const trimmed = (value ?? '').trim();
  if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(trimmed) || (trimmed.includes('.') && trimmed.includes(','))) return null;
  const raw = trimmed.replace(',', '.');
  if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Zwei Stufen „60,85“; ungültig, nicht steigend oder außerhalb 1–100 = Vorgabe aus dem Ticket. */
export function parseThresholds(value: string | undefined): [number, number] {
  const parts = (value ?? '').split(/[,;]/).map((p) => p.trim()).filter(Boolean).map(Number);
  if (parts.length !== 2 || parts.some((p) => !Number.isInteger(p) || p < 1 || p > 100) || parts[0] >= parts[1]) return DEFAULT_THRESHOLDS;
  return [parts[0], parts[1]];
}

export interface Rates { livekit: number | null; telephony: number | null; openai: number | null; stripePercent: number | null; stripeFix: number | null }

export const ratesOf = (config: Record<string, string>): Rates => ({
  livekit: configNumber(config[RATE_KEYS.livekit]),
  telephony: configNumber(config[RATE_KEYS.telephony]),
  openai: configNumber(config[RATE_KEYS.openai]),
  stripePercent: configNumber(config[RATE_KEYS.stripePercent]),
  stripeFix: configNumber(config[RATE_KEYS.stripeFix]),
});

export interface CallCosts {
  calls: number;
  /** Anrufe mit Dauer > 0 (gemessen); nur sie gehen in Minuten und Kosten ein. */
  withDuration: number;
  minutes: number;
  /** Gerechnet; null = Preis nicht eingetragen. */
  livekitUsd: number | null;
  telephonyUsd: number | null;
  openaiUsd: number | null;
  /** Summe der eingetragenen Preise; null, wenn keiner eingetragen ist. */
  totalUsd: number | null;
  /** totalUsd je Anruf mit Dauer. */
  perCallUsd: number | null;
  /** Preise, die fehlen, solange mindestens einer fehlt: die Summe ist dann unvollständig. */
  missingRates: ('livekit' | 'telephony' | 'openai')[];
}

export function callCosts(calls: Pick<CampaignCall, 'durationSec'>[], rates: Rates): CallCosts {
  const secs = calls.map((c) => c.durationSec ?? 0).filter((s) => Number.isFinite(s) && s > 0);
  const minutes = secs.reduce((a, b) => a + b, 0) / 60;
  const part = (rate: number | null): number | null => (rate === null ? null : round(minutes * rate, 4));
  const parts = { livekit: part(rates.livekit), telephony: part(rates.telephony), openai: part(rates.openai) };
  const known = Object.values(parts).filter((v): v is number => v !== null);
  const totalUsd = known.length ? round(known.reduce((a, b) => a + b, 0), 4) : null;
  return {
    calls: calls.length,
    withDuration: secs.length,
    minutes: round(minutes, 1),
    livekitUsd: parts.livekit,
    telephonyUsd: parts.telephony,
    openaiUsd: parts.openai,
    totalUsd,
    perCallUsd: totalUsd !== null && secs.length ? round(totalUsd / secs.length, 4) : null,
    missingRates: (['livekit', 'telephony', 'openai'] as const).filter((k) => parts[k] === null),
  };
}

const sumKnown = (values: (number | null)[]): number | null => {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? round(known.reduce((a, b) => a + b, 0), 4) : null;
};
const isTheirStack = (r: Pick<SourceRun, 'provider'>): boolean => r.provider === 'theirstack';

export interface LeadCosts {
  leads: number;
  /** Gemessen: Summe Quell-Läufe.Kosten USD (Apify); null = kein Lauf hat den Wert. */
  apifyUsd: number | null;
  /** Gemessen: Summe Quell-Läufe.Credits verbraucht der TheirStack-Läufe. */
  theirstackCredits: number | null;
  perLeadUsd: number | null;
  perLeadCredits: number | null;
  /** Mindestens ein Lauf der Kampagne hat Kosten bzw. Credits nicht gespeichert: die Summen sind Untergrenzen. */
  incomplete: boolean;
}

/** Kosten der Lead-Beschaffung einer Kampagne, umgelegt auf ihre Leads. */
export function leadCosts(runs: Pick<SourceRun, 'provider' | 'costUsd' | 'creditsUsed'>[], leads: number): LeadCosts {
  const apifyValues = runs.filter((r) => !isTheirStack(r)).map((r) => r.costUsd);
  const creditValues = runs.filter(isTheirStack).map((r) => r.creditsUsed);
  const apifyUsd = sumKnown(apifyValues);
  const theirstackCredits = sumKnown(creditValues);
  return {
    incomplete: [...apifyValues, ...creditValues].some((v) => v === null),
    leads,
    apifyUsd,
    theirstackCredits,
    perLeadUsd: apifyUsd !== null && leads ? round(apifyUsd / leads, 4) : null,
    perLeadCredits: theirstackCredits !== null && leads ? round(theirstackCredits / leads, 2) : null,
  };
}

export type BudgetLevel = 'no_budget' | 'no_value' | 'ok' | 'warn' | 'high' | 'over';

export interface BudgetItem {
  provider: Provider;
  unit: 'USD' | 'EUR' | 'credits';
  source: 'measured' | 'computed';
  /** Verbrauch im Monat; null = nicht rechenbar (Preis fehlt) oder kein Wert gespeichert. */
  used: number | null;
  budget: number | null;
  /** Anteil am Budget in Prozent, ganze Zahl abgerundet. */
  percent: number | null;
  level: BudgetLevel;
  /** Mindestens ein Datensatz des Monats hat den Wert nicht (Lauf ohne Kosten, Zahlung ohne Betrag): used ist eine Untergrenze. */
  incomplete: boolean;
}

export interface Budget {
  /** Kalendermonat JJJJ-MM in Config.timezone. */
  month: string;
  thresholds: [number, number];
  items: BudgetItem[];
  /** Die Anrufe oder Quell-Läufe wurden gekürzt: der Verbrauch ist dann eine Untergrenze. */
  partial: boolean;
}

export function budgetLevel(used: number | null, budget: number | null, thresholds: [number, number]): { percent: number | null; level: BudgetLevel } {
  // 0 gilt wie leer: kein Budget, kein Alert (Schlüssel abschalten, ohne ihn zu löschen). Steht so in airtable/schema.md.
  if (budget === null || budget <= 0) return { percent: null, level: 'no_budget' };
  if (used === null) return { percent: null, level: 'no_value' };
  const percent = Math.floor((used / budget) * 100);
  const level: BudgetLevel = percent >= 100 ? 'over' : percent >= thresholds[1] ? 'high' : percent >= thresholds[0] ? 'warn' : 'ok';
  return { percent, level };
}

export interface BudgetInput {
  config: Record<string, string>;
  calls: Pick<CampaignCall, 'start' | 'durationSec'>[];
  /** null = Quell-Läufe nicht lesbar: Apify und TheirStack ohne Wert. */
  runs: Pick<SourceRun, 'provider' | 'started' | 'costUsd' | 'creditsUsed'>[] | null;
  payments: Pick<Payment, 'status' | 'received' | 'hasReceived' | 'paidAt'>[];
  now: Date;
  timezone: string;
  partial: boolean;
}

/** Kein Lauf im Monat = 0 verbraucht; nur Läufe ohne gespeicherten Wert = null (nie still 0). */
const runTotal = (values: (number | null)[]): number | null => (values.length ? sumKnown(values) : 0);
const someMissing = (values: (number | null)[]): boolean => values.some((v) => v === null);

/** Verbrauch je Anbieter im laufenden Kalendermonat, alle Daten (auch Testdaten). */
export function buildBudget(input: BudgetInput): Budget {
  const fmt = formatter(input.timezone);
  const month = localTime(fmt, input.now).date.slice(0, 7);
  const inMonth = (value: string | null): boolean => {
    const ms = time(value);
    return Number.isFinite(ms) && localTime(fmt, new Date(ms)).date.startsWith(month);
  };
  const rates = ratesOf(input.config);
  const calls = callCosts(input.calls.filter((c) => inMonth(c.start)), rates);
  const runs = (input.runs ?? []).filter((r) => inMonth(r.started));
  const paid = input.payments.filter((p) => p.status === 'paid' && inMonth(p.paidAt));
  // Beide Stripe-Preise müssen eingetragen sein (auch 0 ist ein Wert); einer allein ergibt keine Zahl.
  const stripe = rates.stripePercent === null || rates.stripeFix === null
    ? null
    : round(paid.reduce((s, p) => s + (rates.stripeFix ?? 0) + ((p.hasReceived ? p.received : 0) * (rates.stripePercent ?? 0)) / 100, 0), 2);
  const apifyValues = runs.filter((r) => !isTheirStack(r)).map((r) => r.costUsd);
  const creditValues = runs.filter(isTheirStack).map((r) => r.creditsUsed);
  const incomplete: Record<Provider, boolean> = {
    livekit: false, telephony: false, openai: false,
    apify: someMissing(apifyValues),
    theirstack: someMissing(creditValues),
    // Ohne „Betrag erhalten“ fehlt der Prozentanteil der Gebühr.
    stripe: stripe !== null && (rates.stripePercent ?? 0) > 0 && paid.some((p) => !p.hasReceived),
  };
  const used: Record<Provider, number | null> = {
    livekit: calls.livekitUsd,
    telephony: calls.telephonyUsd,
    openai: calls.openaiUsd,
    apify: input.runs === null ? null : runTotal(apifyValues),
    theirstack: input.runs === null ? null : runTotal(creditValues),
    stripe,
  };
  const thresholds = parseThresholds(input.config[THRESHOLD_KEY]);
  return {
    month,
    thresholds,
    partial: input.partial,
    items: PROVIDERS.map(({ provider, unit, source }) => {
      const budget = configNumber(input.config[BUDGET_KEYS[provider]]);
      const value = used[provider] === null ? null : round(used[provider] as number, 2);
      // Stufe aus dem ungerundeten Wert: 0,5951 von 1 bleibt unter 60 %, angezeigt wird gerundet.
      return { provider, unit, source, used: value, budget, ...budgetLevel(used[provider], budget, thresholds), incomplete: value !== null && incomplete[provider] };
    }),
  };
}
