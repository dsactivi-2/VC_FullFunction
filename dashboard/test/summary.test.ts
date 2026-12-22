// Alle Daten in dieser Datei sind fiktiv (TEST-Firmen, keine echten Leads).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildSummary, lineLimits } from '../src/summary.ts';
import type { Call, Campaign, ErrorRow, Lead, Offer, Payment, Raw } from '../src/types.ts';

// Dienstag, 2026-12-01, 10:00 Uhr in Berlin (UTC+1).
const NOW = new Date('2026-12-01T09:00:00.000Z');
const iso = (minutesFromNow: number) => new Date(NOW.getTime() + minutesFromNow * 60_000).toISOString();

const CONFIG = {
  dial_enabled: 'true',
  test_mode: 'false',
  timezone: 'Europe/Berlin',
  call_days: '1,2,3,4,5',
  call_window_start: '09:00',
  call_window_end: '17:00',
  max_parallel_calls: '3',
  max_attempts: '12',
  max_call_seconds: '600',
  retry_slots: '09:00-11:30,13:00-15:00,15:00-16:45',
  anzeigenummer: '+4930000000000', // fiktiv
  livekit_api_key: 'APITESTKEY0001', // fiktiv
};

let seq = 0;
const lead = (over: Partial<Lead> = {}): Lead => ({
  id: `recTESTLEAD${String(++seq).padStart(6, '0')}`,
  firma: 'TEST Musterbau GmbH',
  status: 'new',
  nextStep: '',
  callbackAt: null,
  dialable: true,
  dnc: false,
  hasPhone: true,
  eligibility: 'eligible',
  attempts: 0,
  lastAttempt: null,
  nextAttempt: null,
  reservedUntil: null,
  slot: null,
  note: '',
  test: false,
  campaign: 'recTESTKAMPAGNE1',
  eligibilityReasons: [],
  checkedAt: null,
  reviewDecision: '',
  phoneGroup: null,
  storedPhoneGroup: null,
  ...over,
});
const call = (over: Partial<Call> = {}): Call => ({ id: `recTESTCALL${++seq}`, start: iso(-30), outcome: 'no_answer', agent: 'stepsales-gemini', test: false, campaign: null, ...over });
const offer = (over: Partial<Offer> = {}): Offer => ({ id: `recTESTOFFER${++seq}`, status: 'sent', finalPrice: 790, validUntil: '2026-12-10', test: false, ...over });
const payment = (over: Partial<Payment> = {}): Payment => ({ id: `recTESTPAY${++seq}`, status: 'pending', expected: 790, received: 0, test: false, ...over });
const errorRow = (over: Partial<ErrorRow> = {}): ErrorRow => ({
  id: `recTESTERR${++seq}`, time: iso(-5), level: 'error', source: 'n8n', workflow: 'StepSales – Dispatcher',
  short: 'TEST Fehler', message: 'TEST Meldung', leadId: '', callId: '', alertSent: false, test: false, ...over,
});
const campaign = (over: Partial<Campaign> = {}): Campaign => ({
  id: 'recTESTKAMPAGNE1', status: 'Aktiv', start: '2026-11-01', end: null, legalBasis: 'uwg7_b2b_presumed_consent_job_ad',
  name: 'TEST Kampagne Eins', key: 'TEST_K1', priority: 1, lineShare: null, dailyLimit: null, test: false, complete: true, ...over,
});
const raw = (over: Partial<Raw> = {}): Raw => ({
  fetchedAt: NOW.toISOString(), config: { ...CONFIG }, leads: [], calls: [], offers: [], payments: [], errors: [],
  campaigns: [campaign()],
  noOfferableChannel: false, truncated: [], ...over,
});

test('Leitungen: belegt zählt laufende Reservierungen, unabhängig vom Filter', () => {
  const s = buildSummary(
    raw({ leads: [lead({ reservedUntil: iso(10), test: true }), lead({ reservedUntil: iso(5) }), lead({ reservedUntil: iso(-1) }), lead()] }),
    NOW,
    'real',
  );
  assert.deepEqual(s.lines, { configured: 3, requested: 3, hardLimit: 3, busy: 2, free: 1 });
});

test('Leitungen: frei wird nie negativ', () => {
  const cfg = { ...CONFIG, max_parallel_calls: '1' };
  const s = buildSummary(raw({ config: cfg, leads: [lead({ reservedUntil: iso(10) }), lead({ reservedUntil: iso(10) })] }), NOW, 'all');
  assert.deepEqual(s.lines, { configured: 1, requested: 1, hardLimit: 3, busy: 2, free: 0 });
});

test('Leitungen: Obergrenze wie im Dispatcher (Standard 3, nie über 20)', () => {
  // Dieselben Fälle wie agent/tests/test_n8n_workflows.py::test_gate_caps_lines_at_hard_limit.
  const cases: [Record<string, string>, number, number][] = [
    [{}, 1, 3],
    [{ max_parallel_calls: '3' }, 3, 3],
    [{ max_parallel_calls: '5' }, 3, 3],
    [{ max_parallel_calls: '5', max_parallel_hard_limit: '10' }, 5, 10],
    [{ max_parallel_calls: '40', max_parallel_hard_limit: '50' }, 20, 20],
    [{ max_parallel_calls: '0' }, 0, 3],
    [{ max_parallel_calls: '2', max_parallel_hard_limit: '0' }, 0, 0],
    [{ max_parallel_calls: '-4' }, 0, 3],
    [{ max_parallel_calls: 'viele' }, 1, 3],
    [{ max_parallel_calls: '3', max_parallel_hard_limit: 'x' }, 3, 3],
    [{ max_parallel_calls: '2.9' }, 2, 3],
  ];
  for (const [cfg, configured, hardLimit] of cases) {
    const limits = lineLimits(cfg);
    assert.equal(limits.configured, configured, JSON.stringify(cfg));
    assert.equal(limits.hardLimit, hardLimit, JSON.stringify(cfg));
  }
  const { max_parallel_calls: _unset, ...withoutLines } = CONFIG;
  const s = buildSummary(raw({ config: { ...withoutLines, max_parallel_calls: '5' }, leads: [lead({ reservedUntil: iso(10) })] }), NOW, 'all');
  assert.deepEqual(s.lines, { configured: 3, requested: 5, hardLimit: 3, busy: 1, free: 2 });
});

test('Warteliste: jeder Ausschlussgrund aus Schema-Regel 2 und 10 sperrt den Lead', () => {
  const blocked: Partial<Lead>[] = [
    { dialable: false },
    { dnc: true },
    { hasPhone: false },
    { attempts: 12 },
    { reservedUntil: iso(10) },
    { eligibility: '' },
    { eligibility: 'needs_review' },
    ...['paid', 'onboarding_pending', 'fulfilled', 'closed_lost', 'no_fit', 'dnc'].map((status) => ({ status })),
  ];
  for (const over of blocked) {
    const s = buildSummary(raw({ leads: [lead(over)] }), NOW, 'all');
    assert.equal(s.queue.dialableNow + s.queue.waiting, 0, JSON.stringify(over));
  }
});

test('Warteliste: jetzt wählbar und später geplant werden getrennt gezählt', () => {
  const s = buildSummary(
    raw({ leads: [lead(), lead({ nextAttempt: iso(-1) }), lead({ nextAttempt: iso(90) }), lead({ reservedUntil: iso(-1) })] }),
    NOW,
    'all',
  );
  assert.equal(s.queue.dialableNow, 3);
  assert.equal(s.queue.waiting, 1);
});

test('Warteliste: Testdaten sind auch ohne Eligibility wählbar, im Testbetrieb nur Testdaten', () => {
  const leads = [lead({ test: true, eligibility: '' }), lead()];
  assert.equal(buildSummary(raw({ leads }), NOW, 'all').queue.dialableNow, 2);
  const testMode = buildSummary(raw({ config: { ...CONFIG, test_mode: 'true' }, leads }), NOW, 'all');
  assert.equal(testMode.queue.dialableNow, 1);
});

test('Testbetrieb gilt wie im Dispatcher auch ohne anbietbaren Kanal oder bei fehlender Anzeigenummer (#219)', () => {
  const leads = [lead({ test: true }), lead()];
  const only = (over: Partial<Raw>) => buildSummary(raw({ leads, ...over }), NOW, 'all');
  assert.equal(only({}).mode.testOnly, false);
  const noChannel = only({ noOfferableChannel: true });
  assert.deepEqual([noChannel.mode.testOnly, noChannel.queue.dialableNow], [true, 1]);
  const { anzeigenummer: _drop, ...noNumber } = CONFIG;
  const number = only({ config: noNumber });
  assert.deepEqual([number.mode.testOnly, number.queue.dialableNow], [true, 1]);
  const { test_mode: _drop2, ...noMode } = CONFIG;
  assert.equal(only({ config: noMode }).mode.testOnly, true);
  assert.deepEqual(only({ config: { ...CONFIG, test_mode: 'true' }, noOfferableChannel: true }).mode.testOnlyReasons, ['test_mode', 'no_offerable_channel']);
  assert.deepEqual(number.mode.testOnlyReasons, ['no_caller_id']);
});

test('Warteliste: Zeitfenster und Zweittermine wie im Dispatcher', () => {
  // 10:00 Uhr liegt in Fenster 0 (09:00-11:30), nicht in Fenster 1 (13:00-15:00).
  const s = buildSummary(
    raw({
      leads: [
        lead({ slot: 0, attempts: 1 }),
        lead({ slot: 1, attempts: 1 }),
        lead({ slot: 1, nextStep: 'callback_agreed', callbackAt: iso(-5) }), // Rückruf ignoriert das Fenster
        lead({ status: 'second_call_scheduled' }),
      ],
    }),
    NOW,
    'all',
  );
  assert.equal(s.queue.dialableNow, 2);
  assert.equal(s.queue.waiting, 1);
  assert.equal(s.queue.secondCalls, 1);
});

test('Warteliste: max_attempts kommt aus Config, Standard 12 wie im Dispatcher', () => {
  const leads = [lead({ attempts: 5 })];
  assert.equal(buildSummary(raw({ config: { ...CONFIG, max_attempts: '5' }, leads }), NOW, 'all').queue.dialableNow, 0);
  const { max_attempts: _drop, ...noMax } = CONFIG;
  const s = buildSummary(raw({ config: noMax, leads }), NOW, 'all');
  assert.equal(s.queue.dialableNow, 1);
  assert.equal(s.queue.maxAttempts, 12);
});

test('Rückrufe: fällig, überfällig, geplant und gesperrt', () => {
  const cb = (over: Partial<Lead>) => lead({ nextStep: 'callback_agreed', ...over });
  const s = buildSummary(
    raw({
      leads: [
        cb({ callbackAt: iso(-10), nextAttempt: iso(-10) }), // fällig
        cb({ callbackAt: iso(-180), nextAttempt: iso(-180) }), // fällig und überfällig
        cb({ callbackAt: iso(600), nextAttempt: iso(600) }), // geplant
        cb({ callbackAt: iso(-30), dialable: false, note: 'Dispatch fehlgeschlagen' }), // vereinbart, aber gesperrt
        cb({ callbackAt: iso(-30), dialable: false, status: 'dnc' }), // erledigt, zählt nicht
        lead({ nextStep: 'callback_agreed', callbackAt: null }), // ohne Zeitpunkt kein Rückruf
      ],
    }),
    NOW,
    'all',
  );
  assert.equal(s.queue.callbacksDue, 2);
  assert.equal(s.queue.callbacksOverdue, 1);
  assert.equal(s.queue.callbacksScheduled, 1);
  assert.equal(s.queue.callbacksBlocked, 1);
});

test('Anrufe: Tagesgrenze richtet sich nach der Zeitzone aus Config', () => {
  const s = buildSummary(
    raw({
      calls: [
        call({ start: '2026-11-30T22:59:00.000Z' }), // 23:59 Berlin, gestern
        call({ start: '2026-11-30T23:30:00.000Z', outcome: 'offer_promised' }), // 00:30 Berlin, heute
        call({ start: '2026-11-24T23:30:00.000Z' }), // 25.11. Berlin, erster der 7 Tage
        call({ start: '2026-11-24T22:30:00.000Z' }), // 24.11. Berlin, außerhalb
      ],
    }),
    NOW,
    'all',
  );
  assert.equal(s.calls.today.total, 1);
  assert.equal(s.calls.today.answered, 1);
  assert.equal(s.calls.last7.total, 3);
  assert.deepEqual(s.calls.perDay.map((d) => d.date), ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01']);
  assert.deepEqual(s.calls.perDay.map((d) => d.total), [1, 0, 0, 0, 0, 1, 1]);
});

test('Anrufe: Quoten beziehen sich auf Anrufe mit Ergebnis', () => {
  const s = buildSummary(
    raw({
      calls: [
        call({ outcome: 'callback_agreed' }),
        call({ outcome: 'wrong_person' }),
        call({ outcome: 'voicemail' }),
        call({ outcome: 'no_answer' }),
        call({ outcome: 'failed' }),
        call({ outcome: '', start: iso(-2) }), // läuft noch
        call({ outcome: '', start: iso(-60) }), // ohne Ergebnis hängen geblieben
      ],
    }),
    NOW,
    'all',
  );
  const t = s.calls.today;
  assert.deepEqual([t.total, t.answered, t.notReached, t.failed, t.running, t.stuck], [7, 2, 2, 1, 1, 1]);
  assert.equal(t.answerRate, 2 / 5);
  assert.equal(t.failRate, 1 / 5);
  assert.deepEqual(s.calls.outcomes[0], { key: 'callback_agreed', count: 1 });
});

test('Anrufe: ohne Ergebnis gibt es keine Quote statt 0 Prozent', () => {
  const s = buildSummary(raw(), NOW, 'all');
  assert.equal(s.calls.today.answerRate, null);
  assert.equal(s.calls.today.failRate, null);
});

test('Prüfliste: gesperrte Leads mit Notiz, ohne erledigte Zustände, neueste zuerst', () => {
  const s = buildSummary(
    raw({
      leads: [
        lead({ firma: 'TEST Alt GmbH', dialable: false, note: 'Dispatch fehlgeschlagen', lastAttempt: iso(-300) }),
        lead({ firma: 'TEST Neu GmbH', dialable: false, note: 'Nach 12 Versuchen nicht erreicht – inaktiv', status: 'qualified', lastAttempt: iso(-10) }),
        lead({ dialable: false, note: 'Nach 12 Versuchen nicht erreicht – inaktiv', status: 'inactive' }),
        lead({ dialable: false, note: 'x', status: 'dnc' }),
        lead({ dialable: false, note: '' }),
        lead({ dialable: true, note: 'alter Hinweis' }),
      ],
    }),
    NOW,
    'all',
  );
  assert.equal(s.review.count, 2);
  assert.deepEqual(s.review.items.map((i) => i.firma), ['TEST Neu GmbH', 'TEST Alt GmbH']);
  assert.ok(!('phone' in s.review.items[0]));
});

test('Filter: Echt und Test trennen Leads, Anrufe, Angebote, Zahlungen und Fehler', () => {
  const data = raw({
    leads: [lead(), lead({ test: true })],
    calls: [call(), call({ test: true }), call({ test: true })],
    offers: [offer(), offer({ test: true })],
    payments: [payment(), payment({ test: true })],
    errors: [errorRow(), errorRow({ test: true })],
  });
  const real = buildSummary(data, NOW, 'real');
  const testOnly = buildSummary(data, NOW, 'test');
  assert.deepEqual([real.queue.dialableNow, real.calls.today.total, real.offers.openCount, real.errors.items.length], [1, 1, 1, 1]);
  assert.deepEqual([testOnly.queue.dialableNow, testOnly.calls.today.total, testOnly.offers.openCount, testOnly.errors.items.length], [1, 2, 1, 1]);
  assert.equal(buildSummary(data, NOW, 'all').calls.today.total, 3);
});

test('Wählbetrieb: Kill-Switch, Anrufzeit, Sperrtag und fehlende Config', () => {
  const state = (config: Record<string, string>, now = NOW) => buildSummary(raw({ config }), now, 'all').mode.state;
  assert.equal(state(CONFIG), 'ready');
  assert.equal(state({ ...CONFIG, dial_enabled: 'false' }), 'stopped');
  assert.equal(state(CONFIG, new Date('2026-12-01T16:30:00.000Z')), 'outside_window'); // 17:30 Berlin
  assert.equal(state(CONFIG, new Date('2026-12-01T15:45:00.000Z')), 'ready'); // 16:45, letzter Start
  assert.equal(state(CONFIG, new Date('2026-12-01T15:46:00.000Z')), 'outside_window'); // 16:46
  assert.equal(state({ ...CONFIG, livekit_api_key: '' }), 'config_error');
  // #232 (N3): dieselbe Prüfung der LiveKit-Adresse wie im Dispatcher.
  const mode = (config: Record<string, string>) => buildSummary(raw({ config }), NOW, 'all').mode;
  assert.equal(mode({ ...CONFIG, livekit_http_url: 'https://example.com' }).reasonCode, 'livekit_url');
  assert.equal(mode({ ...CONFIG, livekit_http_url: 'https://x.livekit.cloud.example.com' }).state, 'config_error');
  assert.equal(mode({ ...CONFIG, livekit_http_url: 'https://anderes-projekt.livekit.cloud/' }).state, 'ready');
  assert.equal(mode({ ...CONFIG, livekit_http_url: 'https://Anderes-Projekt.LiveKit.cloud' }).state, 'ready'); // Rechnernamen: Großschreibung egal
  const code = (config: Record<string, string>, now = NOW) => buildSummary(raw({ config }), now, 'all').mode.reasonCode;
  assert.deepEqual(
    [code(CONFIG), code({ ...CONFIG, dial_enabled: 'false' }), code({ ...CONFIG, sperrtage: '2026-12-01' }), code(CONFIG, new Date('2026-12-05T09:00:00.000Z')), code(CONFIG, new Date('2026-12-01T16:30:00.000Z'))],
    ['ready', 'kill_switch', 'blocked_day', 'no_call_day', 'outside_hours'],
  );
  assert.equal(state(CONFIG, new Date('2026-12-05T09:00:00.000Z')), 'outside_window'); // Samstag
  assert.equal(state({ ...CONFIG, sperrtage: '2026-12-01' }), 'outside_window');
  // #508: Wochenende fest gesperrt, auch wenn call_days es enthält; ungültiger Sperrtag stoppt das Wählen.
  assert.equal(code({ ...CONFIG, call_days: '1,2,3,4,5,6,7' }, new Date('2026-12-05T09:00:00.000Z')), 'no_call_day'); // Samstag
  for (const bad of ['2026-13-01', '2027-02-30', '24.12.2026', '2026-12-24,heiligabend']) {
    assert.equal(code({ ...CONFIG, sperrtage: bad }), 'sperrtage_invalid');
    assert.equal(state({ ...CONFIG, sperrtage: bad }), 'config_error');
  }
  assert.equal(code({ ...CONFIG, sperrtage: ' 2026-12-24 , 2026-12-31 ' }), 'ready');
  assert.equal(code({ ...CONFIG, sperrtage: '2026-12-24 2026-12-31;2027-01-01\n2027-01-06' }), 'ready');
  assert.equal(code({ ...CONFIG, sperrtage: '2026-12-24 2026-12-01' }), 'blocked_day');
  // #529: ungültiger Eintrag in call_days stoppt das Wählen wie im Dispatcher.
  for (const bad of ['Mo,Di', '1;2;3', '1,2,8', '1,,x', '1,,2', '1,2,', '0,1', '1.5']) {
    assert.equal(code({ ...CONFIG, call_days: bad }), 'call_days_invalid', bad);
    assert.equal(state({ ...CONFIG, call_days: bad }), 'config_error', bad);
  }
  assert.equal(code({ ...CONFIG, call_days: ' 1, 2 ,3,4,5 ' }), 'ready');
  assert.equal(code({ ...CONFIG, call_days: '1,2,3,4,5,6,7' }), 'ready');
  assert.equal(code({ ...CONFIG, call_days: '   ' }), 'ready'); // nur Leerzeichen = Standard Mo–Fr
  const { dial_enabled: _drop, ...noSwitch } = CONFIG;
  assert.equal(state(noSwitch), 'unknown');
});

test('Angebote und Zahlungen: Summen, Fristen und Abweichungen', () => {
  const s = buildSummary(
    raw({
      offers: [
        offer({ status: 'sent', finalPrice: 790, validUntil: '2026-12-02' }), // läuft morgen ab
        offer({ status: 'payment_pending', finalPrice: 1490, validUntil: '2026-11-28' }), // Frist vorbei, Status offen
        offer({ status: 'paid', finalPrice: 2490 }),
        offer({ status: 'draft', finalPrice: 100 }),
      ],
      payments: [
        payment({ status: 'pending', expected: 790 }),
        payment({ status: 'paid', expected: 1490, received: 1490 }),
        payment({ status: 'amount_mismatch', expected: 790, received: 700 }),
        payment({ status: 'failed' }),
      ],
      leads: [lead({ status: 'paid' }), lead({ status: 'onboarding_pending' }), lead({ status: 'fulfilled' }), lead({ status: 'fulfilled' })],
    }),
    NOW,
    'all',
  );
  assert.deepEqual([s.offers.openCount, s.offers.openValue, s.offers.expiringSoon, s.offers.overdueOpen], [2, 2280, 1, 1]);
  assert.deepEqual([s.payments.pendingAmount, s.payments.paidAmount, s.payments.mismatch, s.payments.failed], [790, 1490, 1, 1]);
  assert.deepEqual(s.onboarding, { paid: 1, pending: 1, fulfilled: 2 });
  assert.deepEqual(s.pipeline.find((p) => p.status === 'fulfilled'), { status: 'fulfilled', count: 2 });
});

test('Fehler-Log: offene Einträge nach Stufe, neueste zuerst', () => {
  const s = buildSummary(
    raw({
      errors: [
        errorRow({ level: 'warn', time: iso(-60), short: 'TEST alt' }),
        errorRow({ level: 'critical', time: iso(-1), short: 'TEST neu' }),
        errorRow({ level: 'error', time: iso(-30) }),
      ],
    }),
    NOW,
    'all',
  );
  assert.deepEqual(s.errors.open, { critical: 1, error: 1, warn: 1, info: 0 });
  assert.equal(s.errors.items[0].short, 'TEST neu');
});

test('Gekürzte Tabellen werden durchgereicht', () => {
  assert.deepEqual(buildSummary(raw({ truncated: ['Leads'] }), NOW, 'all').truncated, ['Leads']);
});

test('Kampagne (#212): nur Leads mit laufender Kampagne zählen als wählbar', () => {
  const camp = (over: Record<string, unknown>) => ({ id: 'recTESTKAMPAGNE1', status: 'Aktiv', start: '2026-11-01', end: null, legalBasis: 'uwg7_b2b_presumed_consent_job_ad', ...over });
  const count = (campaigns: Raw['campaigns'], leads = [lead()]) => buildSummary(raw({ campaigns, leads }), NOW, 'all').queue.dialableNow;
  assert.equal(count([camp({})]), 1);
  assert.equal(count([camp({ end: '2026-12-01' })]), 1); // endet heute
  assert.equal(count([camp({ end: '2026-11-30' })]), 0);
  assert.equal(count([camp({ start: '2026-12-02' })]), 0);
  assert.equal(count([camp({ start: null })]), 0);
  assert.equal(count([camp({ legalBasis: '' })]), 0);
  assert.equal(count([camp({ status: 'Test' })]), 0);
  assert.equal(count([camp({ status: 'Test' })], [lead({ test: true })]), 1);
  assert.equal(count([]), 0);
  assert.equal(count([camp({})], [lead({ campaign: null })]), 0);
});

// ---- Leads in Prüfung (#288) ----

test('Leads in Prüfung: nur needs_review, ohne erledigte, neueste Prüfung zuerst, Gründe als Liste', () => {
  const s = buildSummary(
    raw({
      leads: [
        lead({ firma: 'TEST Alt GmbH', eligibility: 'needs_review', eligibilityReasons: ['company_match_needs_review'], checkedAt: iso(-600), dialable: false }),
        lead({ firma: 'TEST Neu AG', eligibility: 'needs_review', eligibilityReasons: ['large_legal_form_unknown_size', 'size_in_ad_text_above_max'], checkedAt: iso(-10), dialable: false }),
        lead({ firma: 'TEST Passt GmbH', eligibility: 'eligible' }),
        lead({ firma: 'TEST Gesperrt GmbH', eligibility: 'blocked', eligibilityReasons: ['dnc'] }),
        lead({ firma: 'TEST Erledigt GmbH', eligibility: 'needs_review', status: 'closed_lost' }),
      ],
    }),
    NOW,
    'all',
  );
  assert.equal(s.inReview.count, 2);
  assert.deepEqual(s.inReview.items.map((i) => i.firma), ['TEST Neu AG', 'TEST Alt GmbH']);
  assert.deepEqual(s.inReview.items[0].reasons, ['large_legal_form_unknown_size', 'size_in_ad_text_above_max']);
  assert.deepEqual(Object.keys(s.inReview.items[0]).sort(), ['checkedAt', 'firma', 'id', 'reasons', 'test']);
});

test('Leads in Prüfung: Testdaten folgen dem gewählten Bereich', () => {
  const leads = [lead({ eligibility: 'needs_review', test: true }), lead({ eligibility: 'needs_review' })];
  assert.equal(buildSummary(raw({ leads }), NOW, 'real').inReview.count, 1);
  assert.equal(buildSummary(raw({ leads }), NOW, 'test').inReview.count, 1);
  assert.equal(buildSummary(raw({ leads }), NOW, 'all').inReview.count, 2);
});

test('Leads in Prüfung: ein abgelehnter Lead zählt nicht mehr, ein freigegebener ohne neuen Status schon', () => {
  // Abgelehnt: die Automation schaltet nur Wählbar aus; blocked setzt lead-core erst beim nächsten Lauf.
  const s = buildSummary(
    raw({
      leads: [
        lead({ firma: 'TEST Abgelehnt GmbH', eligibility: 'needs_review', reviewDecision: 'abgelehnt' }),
        lead({ firma: 'TEST Haengt GmbH', eligibility: 'needs_review', reviewDecision: 'freigegeben' }),
        lead({ firma: 'TEST Offen GmbH', eligibility: 'needs_review' }),
      ],
    }),
    NOW,
    'all',
  );
  assert.deepEqual(s.inReview.items.map((i) => i.firma).sort(), ['TEST Haengt GmbH', 'TEST Offen GmbH']);
});

// ---- #524 (M21): Tageslimit, Pflichtangaben, doppelte Nummern, Takt des Dispatchers ----

test('#524 Tageslimit je Kampagne: ist es erreicht, ist kein Lead der Kampagne jetzt wählbar', () => {
  const leads = [lead(), lead(), lead()];
  const today = [call({ campaign: 'recTESTKAMPAGNE1', start: iso(-30) }), call({ campaign: 'recTESTKAMPAGNE1', start: iso(-20), outcome: '' })];
  const full = buildSummary(raw({ leads, calls: today, campaigns: [campaign({ dailyLimit: 2 })] }), NOW, 'all');
  assert.equal(full.queue.dialableNow, 0);
  assert.equal(full.queue.waiting, 3); // morgen wieder
  // Noch ein Anruf frei: genau ein Lead ist jetzt wählbar.
  const one = buildSummary(raw({ leads, calls: today, campaigns: [campaign({ dailyLimit: 3 })] }), NOW, 'all');
  assert.equal(one.queue.dialableNow, 1);
  assert.equal(one.queue.waiting, 2);
  // Anrufe von gestern (Datum in Config.timezone), ohne Kampagne oder einer anderen Kampagne zählen nicht.
  const other = [call({ campaign: 'recTESTKAMPAGNE1', start: iso(-24 * 60) }), call({ campaign: null }), call({ campaign: 'recTESTKAMPAGNE2' })];
  assert.equal(buildSummary(raw({ leads, calls: other, campaigns: [campaign({ dailyLimit: 2 })] }), NOW, 'all').queue.dialableNow, 2);
  // Ohne Tageslimit keine Grenze; Tageslimit 0 sperrt.
  assert.equal(buildSummary(raw({ leads, calls: today }), NOW, 'all').queue.dialableNow, 3);
  assert.equal(buildSummary(raw({ leads, campaigns: [campaign({ dailyLimit: 0 })] }), NOW, 'all').queue.dialableNow, 0);
});

test('#524 Tageslimit: der fällige Rückruf bekommt den letzten freien Anruf', () => {
  const leads = [lead(), lead({ nextStep: 'callback_agreed', callbackAt: iso(-5), nextAttempt: iso(-5) })];
  const s = buildSummary(raw({ leads, campaigns: [campaign({ dailyLimit: 1 })] }), NOW, 'all');
  assert.equal(s.queue.dialableNow, 1);
  assert.equal(s.queue.callbacksDue, 1);
  assert.equal(s.queue.waiting, 1);
});

test('#524 Pflichtangaben und „Anteil Leitungen %“ = 0: die Kampagne wird nicht gewählt', () => {
  const leads = [lead(), lead({ nextStep: 'callback_agreed', callbackAt: iso(-5) })];
  for (const over of [{ complete: false }, { lineShare: 0 }] as Partial<Campaign>[]) {
    const s = buildSummary(raw({ leads, campaigns: [campaign(over)] }), NOW, 'all');
    assert.equal(s.queue.dialableNow + s.queue.waiting, 0, JSON.stringify(over));
    assert.equal(s.queue.callbacksBlocked, 1, JSON.stringify(over));
  }
  assert.equal(buildSummary(raw({ leads, campaigns: [campaign({ lineShare: 50 })] }), NOW, 'all').queue.dialableNow, 2);
});

test('#524 doppelte Nummern: je Nummer nur ein Lead, belegte und kürzlich gewählte Nummern warten', () => {
  // Zwei fällige Leads mit derselben Nummer: der Dispatcher wählt sie in einem Lauf nur einmal.
  const twins = buildSummary(raw({ leads: [lead({ phoneGroup: 1, storedPhoneGroup: 1 }), lead({ phoneGroup: 1, storedPhoneGroup: 1 }), lead({ phoneGroup: 2, storedPhoneGroup: 2 })] }), NOW, 'all');
  assert.equal(twins.queue.dialableNow, 2);
  assert.equal(twins.queue.waiting, 1);
  // Auf der Nummer läuft gerade ein Gespräch eines anderen Leads.
  const busy = buildSummary(raw({ leads: [lead({ phoneGroup: 1, storedPhoneGroup: 1 }), lead({ phoneGroup: 1, storedPhoneGroup: 1, reservedUntil: iso(10) })] }), NOW, 'all');
  assert.equal(busy.queue.dialableNow, 0);
  assert.equal(busy.queue.waiting, 1);
  // Ein anderer Lead hat die Nummer vor 2 Stunden gewählt (Sperre 20 Stunden); vor 21 Stunden zählt nicht mehr.
  const recent = (minutes: number) => buildSummary(raw({ leads: [
    lead({ phoneGroup: 1, storedPhoneGroup: 1 }),
    lead({ phoneGroup: 1, storedPhoneGroup: 1, lastAttempt: iso(minutes), nextAttempt: iso(600), attempts: 1 }),
  ] }), NOW, 'all').queue.dialableNow;
  assert.equal(recent(-120), 0);
  assert.equal(recent(-21 * 60), 1);
  // Der eigene letzte Versuch sperrt den Lead nicht.
  assert.equal(buildSummary(raw({ leads: [lead({ phoneGroup: 1, storedPhoneGroup: 1, lastAttempt: iso(-120), attempts: 1 })] }), NOW, 'all').queue.dialableNow, 1);
  // Die Sperre gilt über den Filter hinweg: ein Testdaten-Lead belegt die Nummer auch in der Ansicht „Echtdaten“.
  const cross = buildSummary(raw({ leads: [lead({ phoneGroup: 1, storedPhoneGroup: 1 }), lead({ phoneGroup: 1, storedPhoneGroup: 1, test: true, reservedUntil: iso(10) })] }), NOW, 'real');
  assert.equal(cross.queue.dialableNow, 0);
});

test('#524 Takt des Dispatchers: außerhalb Mo–Fr 8–18 Uhr (Europe/Berlin) nicht „Wählbereit“, auch bei weiterer Anrufzeit', () => {
  const wide = { ...CONFIG, call_window_start: '06:00', call_window_end: '21:00' };
  const at = (isoTime: string) => buildSummary(raw({ config: wide }), new Date(isoTime), 'all').mode;
  // Dienstag 07:30 Uhr und 18:10 Uhr in Berlin: in der Anrufzeit aus Config, aber der Takt läuft nicht.
  assert.deepEqual([at('2026-12-01T06:30:00.000Z').state, at('2026-12-01T06:30:00.000Z').reasonCode], ['outside_window', 'outside_schedule']);
  assert.equal(at('2026-12-01T17:10:00.000Z').reasonCode, 'outside_schedule');
  // 08:00 und 17:58 Uhr: der Takt läuft.
  assert.equal(at('2026-12-01T07:00:00.000Z').state, 'ready');
  assert.equal(at('2026-12-01T16:58:00.000Z').state, 'ready');
  // Andere Zeitzone in Config: 09:30 Uhr in London ist 10:30 Uhr in Berlin (im Takt), 17:30 Uhr in London ist 18:30 Uhr in Berlin.
  const london = { ...wide, timezone: 'Europe/London' };
  assert.equal(buildSummary(raw({ config: london }), new Date('2026-12-01T09:30:00.000Z'), 'all').mode.state, 'ready');
  assert.equal(buildSummary(raw({ config: london }), new Date('2026-12-01T17:30:00.000Z'), 'all').mode.reasonCode, 'outside_schedule');
  // Mit der Standard-Anrufzeit 09:00–17:00 bleibt der Grund wie bisher.
  assert.equal(buildSummary(raw(), new Date('2026-12-01T06:30:00.000Z'), 'all').mode.reasonCode, 'outside_hours');
});

test('#524 (Graphify PR #566): toLead geht auch direkt in map (zweites Argument ist dann der Index)', async () => {
  const { toLead } = await import('../src/airtable.ts');
  const records = [{ id: 'recL1', fields: { Telefon: '+49 30 0000001' } }, { id: 'recL2', fields: { Telefon: '+49 30 0000002' } }];
  const leads = records.map(toLead);
  assert.deepEqual(leads.map((l) => l.id), ['recL1', 'recL2']);
  // Ohne gemeinsame Gruppierung keine Gruppe: zwei verschiedene Nummern dürfen nicht dieselbe Gruppe bekommen.
  assert.deepEqual(leads.map((l) => l.phoneGroup), [null, null]);
});
