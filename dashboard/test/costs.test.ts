// Kosten je Anruf, je Lead und Monatsbudget (#233). Alle Preise und Budgets sind fiktive Testwerte, keine echten Preise.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BUDGET_KEYS, buildBudget, budgetLevel, callCosts, COST_CONFIG_KEYS, configNumber, DEFAULT_THRESHOLDS, leadCosts, parseThresholds, RATE_KEYS, ratesOf,
} from '../src/costs.ts';

// Donnerstag, 2026-12-10, 10:00 Uhr in Berlin.
const NOW = new Date('2026-12-10T09:00:00.000Z');
const TZ = 'Europe/Berlin';
const NO_RATES = ratesOf({});

test('Config-Zahl: leer, Text oder negativ = null; Komma geht', () => {
  assert.equal(configNumber(undefined), null);
  assert.equal(configNumber(''), null);
  assert.equal(configNumber('abc'), null);
  assert.equal(configNumber('-1'), null);
  assert.equal(configNumber('0,05'), 0.05);
  assert.equal(configNumber(' 12.5 '), 12.5);
  assert.equal(configNumber('0'), 0);
  // Tausenderpunkt ist mehrdeutig („1.500“ = 1500 oder 1,5?): ungültig statt 1000-fach zu klein.
  assert.equal(configNumber('1.500'), null);
  assert.equal(configNumber('12.345.678'), null);
  assert.equal(configNumber('1.500,00'), null);
  assert.equal(configNumber('0.015'), 0.015);
  assert.equal(configNumber('1500'), 1500);
  assert.equal(configNumber('1.5'), 1.5);
});

test('Warnstufen: Vorgabe 60 und 85 aus dem Ticket, ungültige Angaben fallen auf die Vorgabe zurück', () => {
  assert.deepEqual(DEFAULT_THRESHOLDS, [60, 85]);
  assert.deepEqual(parseThresholds(undefined), [60, 85]);
  assert.deepEqual(parseThresholds('50,90'), [50, 90]);
  assert.deepEqual(parseThresholds('90,50'), [60, 85]);
  assert.deepEqual(parseThresholds('60'), [60, 85]);
  assert.deepEqual(parseThresholds('0,120'), [60, 85]);
});

test('Kosten je Anruf: ohne Preis keine Zahl, nie 0', () => {
  const c = callCosts([{ durationSec: 120 }, { durationSec: null }, { durationSec: 0 }], NO_RATES);
  assert.deepEqual([c.calls, c.withDuration, c.minutes], [3, 1, 2]);
  assert.equal(c.totalUsd, null);
  assert.equal(c.perCallUsd, null);
  assert.deepEqual(c.missingRates, ['livekit', 'telephony', 'openai']);
});

test('Kosten je Anruf: Dauer × Preis je Minute, sekundengenau; fehlender Preis wird genannt', () => {
  const rates = ratesOf({ [RATE_KEYS.livekit]: '0.01', [RATE_KEYS.openai]: '0.1' });
  const c = callCosts([{ durationSec: 90 }, { durationSec: 30 }], rates);
  assert.equal(c.minutes, 2);
  assert.equal(c.livekitUsd, 0.02);
  assert.equal(c.openaiUsd, 0.2);
  assert.equal(c.telephonyUsd, null);
  assert.equal(c.totalUsd, 0.22);
  assert.equal(c.perCallUsd, 0.11);
  assert.deepEqual(c.missingRates, ['telephony']);
});

test('Kosten je Lead: Apify in USD und TheirStack in Credits getrennt, je Lead umgelegt', () => {
  const l = leadCosts([
    { provider: 'theirstack', costUsd: null, creditsUsed: 100 },
    { provider: 'apify', costUsd: 1.5, creditsUsed: null },
    { provider: '', costUsd: 0.5, creditsUsed: null },
  ], 4);
  assert.deepEqual([l.apifyUsd, l.theirstackCredits, l.perLeadUsd, l.perLeadCredits], [2, 100, 0.5, 25]);
  const none = leadCosts([], 0);
  assert.deepEqual([none.apifyUsd, none.theirstackCredits, none.perLeadUsd, none.perLeadCredits], [null, null, null, null]);
});

test('Budgetstufe: ohne Budget keine Stufe; 60 %, 85 % und 100 % als Grenzen', () => {
  const s: [number, number] = [60, 85];
  assert.deepEqual(budgetLevel(5, null, s), { percent: null, level: 'no_budget' });
  assert.deepEqual(budgetLevel(null, 10, s), { percent: null, level: 'no_value' });
  assert.deepEqual(budgetLevel(5.99, 10, s), { percent: 59, level: 'ok' });
  assert.deepEqual(budgetLevel(6, 10, s), { percent: 60, level: 'warn' });
  assert.deepEqual(budgetLevel(8.5, 10, s), { percent: 85, level: 'high' });
  assert.deepEqual(budgetLevel(10, 10, s), { percent: 100, level: 'over' });
});

test('Budget: nur der laufende Monat in Config.timezone, alle Daten, Quelle je Anbieter', () => {
  const config = {
    [RATE_KEYS.livekit]: '0.01', [RATE_KEYS.telephony]: '0.02', [RATE_KEYS.openai]: '0.1',
    [RATE_KEYS.stripePercent]: '1.5', [RATE_KEYS.stripeFix]: '0.25',
    [BUDGET_KEYS.livekit]: '1', [BUDGET_KEYS.openai]: '10', [BUDGET_KEYS.theirstack]: '200', [BUDGET_KEYS.apify]: '19', [BUDGET_KEYS.stripe]: '100',
  };
  const b = buildBudget({
    config,
    calls: [
      { start: '2026-12-09T10:00:00.000Z', durationSec: 3000 },
      // 30.11., 23:30 Uhr in Berlin: Vormonat, zählt nicht.
      { start: '2026-11-30T22:30:00.000Z', durationSec: 6000 },
      // 01.12., 00:30 Uhr in Berlin: zählt.
      { start: '2026-11-30T23:30:00.000Z', durationSec: 600 },
    ],
    runs: [
      { provider: 'theirstack', started: '2026-12-02T08:00:00.000Z', costUsd: null, creditsUsed: 134 },
      { provider: 'theirstack', started: '2026-11-20T08:00:00.000Z', costUsd: null, creditsUsed: 500 },
    ],
    payments: [
      { status: 'paid', received: 1000, hasReceived: true, paidAt: '2026-12-05T10:00:00.000Z' },
      { status: 'pending', received: 0, hasReceived: false, paidAt: null },
    ],
    now: NOW, timezone: TZ, partial: false,
  });
  assert.equal(b.month, '2026-12');
  const by = Object.fromEntries(b.items.map((i) => [i.provider, i]));
  // 60 Minuten im Dezember.
  assert.deepEqual([by.livekit.used, by.livekit.percent, by.livekit.level, by.livekit.source], [0.6, 60, 'warn', 'computed']);
  assert.deepEqual([by.telephony.used, by.telephony.level], [1.2, 'no_budget']);
  assert.deepEqual([by.openai.used, by.openai.percent, by.openai.level], [6, 60, 'warn']);
  assert.deepEqual([by.theirstack.used, by.theirstack.percent, by.theirstack.level, by.theirstack.unit, by.theirstack.source], [134, 67, 'warn', 'credits', 'measured']);
  // Kein Apify-Lauf im Monat: 0 verbraucht, nicht „kein Wert“.
  assert.deepEqual([by.apify.used, by.apify.level], [0, 'ok']);
  // 1000 € × 1,5 % + 0,25 €.
  assert.deepEqual([by.stripe.used, by.stripe.unit, by.stripe.level], [15.25, 'EUR', 'ok']);
});

test('Budget: ohne Preise und Budgets keine Zahl und kein Alert', () => {
  const b = buildBudget({ config: {}, calls: [{ start: '2026-12-09T10:00:00.000Z', durationSec: 60 }], runs: [], payments: [], now: NOW, timezone: TZ, partial: false });
  for (const item of b.items) assert.equal(item.level, 'no_budget');
  const by = Object.fromEntries(b.items.map((i) => [i.provider, i]));
  assert.deepEqual([by.livekit.used, by.openai.used, by.stripe.used], [null, null, null]);
});

test('Budget: Läufe ohne gespeicherten Wert ergeben „kein Wert“, nicht 0', () => {
  const b = buildBudget({
    config: { [BUDGET_KEYS.apify]: '19' }, calls: [], payments: [], now: NOW, timezone: TZ, partial: true,
    runs: [{ provider: 'apify', started: '2026-12-02T08:00:00.000Z', costUsd: null, creditsUsed: null }],
  });
  const apify = b.items.find((i) => i.provider === 'apify');
  assert.deepEqual([apify?.used, apify?.level], [null, 'no_value']);
  assert.equal(b.partial, true);
});

test('Alle Kosten-Schlüssel stehen im lokalen Dashboard-Vertrag', async () => {
  const { readFileSync } = await import('node:fs');
  const schema = readFileSync(new URL('../cost-config.md', import.meta.url), 'utf-8');
  for (const key of COST_CONFIG_KEYS) assert.match(schema, new RegExp(`\\| ${key} \\|`), key);
});

test('Budget: Stripe nur mit beiden Preisen; Zahlung ohne Betrag und Lauf ohne Kosten machen die Summe unvollständig', () => {
  const base = { calls: [], now: NOW, timezone: TZ, partial: false };
  const paidAt = '2026-12-05T10:00:00.000Z';
  const onlyPercent = buildBudget({ ...base, config: { [RATE_KEYS.stripePercent]: '1.5', [BUDGET_KEYS.stripe]: '100' }, runs: [],
    payments: [{ status: 'paid', received: 1000, hasReceived: true, paidAt }] });
  assert.equal(onlyPercent.items.find((i) => i.provider === 'stripe')?.used, null);

  const b = buildBudget({
    ...base,
    config: { [RATE_KEYS.stripePercent]: '1.5', [RATE_KEYS.stripeFix]: '0', [BUDGET_KEYS.stripe]: '100', [BUDGET_KEYS.apify]: '19' },
    runs: [
      { provider: 'apify', started: paidAt, costUsd: 2, creditsUsed: null },
      { provider: 'apify', started: paidAt, costUsd: null, creditsUsed: null },
    ],
    payments: [
      { status: 'paid', received: 1000, hasReceived: true, paidAt },
      { status: 'paid', received: 0, hasReceived: false, paidAt },
    ],
  });
  const by = Object.fromEntries(b.items.map((i) => [i.provider, i]));
  assert.deepEqual([by.stripe.used, by.stripe.incomplete], [15, true]);
  assert.deepEqual([by.apify.used, by.apify.incomplete], [2, true]);
  assert.equal(by.theirstack.incomplete, false);
});

test('Budget: Quell-Läufe nicht lesbar = Apify und TheirStack ohne Wert, nicht 0', () => {
  const b = buildBudget({ config: { [BUDGET_KEYS.apify]: '19', [BUDGET_KEYS.theirstack]: '200' }, calls: [], runs: null, payments: [], now: NOW, timezone: TZ, partial: false });
  const by = Object.fromEntries(b.items.map((i) => [i.provider, i]));
  assert.deepEqual([by.apify.used, by.apify.level, by.theirstack.used, by.theirstack.level], [null, 'no_value', null, 'no_value']);
});

test('Kosten je Lead: Lauf ohne Wert macht die Summe unvollständig; Budget 0 gilt wie leer', () => {
  const l = leadCosts([{ provider: 'theirstack', costUsd: null, creditsUsed: 10 }, { provider: 'theirstack', costUsd: null, creditsUsed: null }], 2);
  assert.deepEqual([l.theirstackCredits, l.incomplete], [10, true]);
  assert.equal(leadCosts([{ provider: 'theirstack', costUsd: null, creditsUsed: 10 }], 1).incomplete, false);
  assert.deepEqual(budgetLevel(5, 0, [60, 85]), { percent: null, level: 'no_budget' });
});

test('Budgetstufe aus dem ungerundeten Verbrauch: knapp unter 60 % bleibt ok', () => {
  // 59,51 Minuten × 0,01 USD = 0,5951 USD von 1 USD; gerundet angezeigt 0,6.
  const b = buildBudget({
    config: { [RATE_KEYS.livekit]: '0.01', [BUDGET_KEYS.livekit]: '1' }, calls: [{ start: '2026-12-09T10:00:00.000Z', durationSec: 3570.6 }],
    runs: [], payments: [], now: NOW, timezone: TZ, partial: false,
  });
  const lk = b.items.find((i) => i.provider === 'livekit');
  assert.deepEqual([lk?.used, lk?.percent, lk?.level], [0.6, 59, 'ok']);
});
