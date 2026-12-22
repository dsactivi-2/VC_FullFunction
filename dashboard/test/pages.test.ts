// Seiten Kampagnen, Leads, Scraping, Fehler und Alerts (#222). Alle Daten sind fiktiv (TEST-Firmen, keine echten Leads).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  buildAlerts, buildCampaigns, buildJobGroups, buildLeadDetail, buildLeads, buildScraping, campaignPhase, CALLS_LABEL, LEADS_LIMIT, parseLeadsQuery,
  PROPOSAL_HISTORY_LIMIT, PROPOSALS_LIMIT, RUNS_LIMIT,
} from '../src/pages.ts';
import { PROPOSAL_TEXT_MAX, REPORT_SUMMARY_MAX, TERM_MAX_LENGTH, TERMS_MAX, toProposal, toReport, toRuleTerms } from '../src/airtable.ts';
import { buildSummary, campaignRunsOn } from '../src/summary.ts';
import type {
  Action, AlertsExtra, Campaign, CampaignCall, CampaignExtra, ErrorRow, JobGroupsExtra, Lead, LeadRule, Offer, Payment, Proposal, Raw, ScrapingExtra,
  SourceRun,
} from '../src/types.ts';

// Donnerstag, 2026-12-10, 10:00 Uhr in Berlin (UTC+1).
const NOW = new Date('2026-12-10T09:00:00.000Z');
const TODAY = '2026-12-10';
const iso = (minutesFromNow: number) => new Date(NOW.getTime() + minutesFromNow * 60_000).toISOString();
const LEGAL = 'uwg7_b2b_presumed_consent_job_ad';
const K1 = 'recTESTKAMPAGNE1';
const K2 = 'recTESTKAMPAGNE2';

let seq = 0;
const next = (prefix: string) => `rec${prefix}${String(++seq).padStart(14 - prefix.length, '0')}`;
const campaign = (over: Partial<Campaign> = {}): Campaign => ({
  id: K1, status: 'Aktiv', start: '2026-11-01', end: null, legalBasis: LEGAL, name: 'TEST Kampagne Eins', key: 'TEST_K1',
  priority: 1, lineShare: null, dailyLimit: null, test: false, ...over,
});
const lead = (over: Partial<Lead> = {}): Lead => ({
  id: next('LEAD'), firma: 'TEST Musterbau GmbH', status: 'new', nextStep: '', callbackAt: null, dialable: true, dnc: false, hasPhone: true,
  eligibility: 'eligible', attempts: 0, lastAttempt: null, nextAttempt: null, reservedUntil: null, slot: null, note: '', test: false,
  campaign: K1, ...over,
});
const call = (over: Partial<CampaignCall> = {}): CampaignCall => ({
  id: next('CALL'), start: iso(-30), outcome: 'no_answer', test: false, campaign: K1, lead: null, durationSec: 30, type: 'erstgespraech',
  agent: 'stepsales-gptlive', callId: '', ...over,
});
const offer = (over: Partial<Offer> = {}): Offer => ({
  id: next('OFFER'), status: 'sent', finalPrice: 790, validUntil: '2026-12-20', test: false, campaign: K1, lead: null, hasPrice: true, ...over,
});
const payment = (over: Partial<Payment> = {}): Payment => ({
  id: next('PAY'), status: 'pending', expected: 790, received: 0, test: false, offer: null, lead: null, hasExpected: true,
  hasReceived: over.status === 'paid', ...over,
});
const action = (over: Partial<Action> = {}): Action => ({
  id: next('AKT'), name: 'TEST Aktion', campaign: K1, active: true, percent: 10, kind: 'verhandlungsrabatt_bis', level: 'kampagne', from: null, to: null, ...over,
});
const errorRow = (over: Partial<ErrorRow> = {}): ErrorRow => ({
  id: next('ERR'), time: iso(-5), level: 'error', source: 'n8n', workflow: 'StepSales – Dispatcher', short: 'TEST Fehler', message: 'TEST Meldung',
  leadId: '', callId: '', alertSent: false, test: false, ...over,
});
const run = (over: Partial<SourceRun> = {}): SourceRun => ({
  id: next('RUN'), source: 'indeed', provider: 'theirstack', status: 'succeeded', started: iso(-60), finished: iso(-58), read: 10, valid: 8,
  available: null, costUsd: null, capUsd: null, creditsPlanned: null, creditsMoved: null, creditsUsed: 10, pot: '', campaign: K1, error: '', test: false, ...over,
});
const rule = (over: Partial<LeadRule> = {}): LeadRule => ({
  id: next('RULE'), name: 'TEST Regel', campaign: K1, active: true, scraping: true, supplier: 'theirstack', sources: ['indeed'], ageFrom: null,
  ageTo: 7, limitPerRun: 134, capRunUsd: null, capMonthUsd: null, schedule: 'manuell', ...over,
});
const raw = (over: Partial<Raw> = {}): Raw => ({
  fetchedAt: NOW.toISOString(), config: { timezone: 'Europe/Berlin', max_call_seconds: '600' }, leads: [], calls: [], offers: [], payments: [],
  errors: [], campaigns: [campaign(), campaign({ id: K2, name: 'TEST Kampagne Zwei', key: 'TEST_K2', status: 'Entwurf', start: null, legalBasis: '', priority: 2 })],
  noOfferableChannel: false, truncated: [], ...over,
});
const extra = (over: Partial<CampaignExtra> = {}): CampaignExtra => ({ fetchedAt: NOW.toISOString(), calls: [], actions: [], runs: [], truncated: [], ...over });
const scraping = (over: Partial<ScrapingExtra> = {}): ScrapingExtra => ({ fetchedAt: NOW.toISOString(), runs: [], rules: [], truncated: [], ...over });
const alerts = (over: Partial<AlertsExtra> = {}): AlertsExtra => ({ fetchedAt: NOW.toISOString(), resolved: [], truncated: [], ...over });

// ---- Kampagnen ----

test('Zustand einer Kampagne: Gründe, warum nicht gewählt wird', () => {
  const phase = (over: Partial<Campaign>) => campaignPhase(campaign(over), TODAY);
  assert.equal(phase({}), 'running');
  assert.equal(phase({ end: TODAY }), 'running'); // der letzte Tag zählt ganz
  assert.equal(phase({ status: 'Test' }), 'test_running');
  assert.equal(phase({ status: 'Entwurf' }), 'draft');
  assert.equal(phase({ status: 'Pausiert' }), 'paused');
  assert.equal(phase({ status: 'Beendet' }), 'finished');
  assert.equal(phase({ legalBasis: '' }), 'no_legal_basis');
  assert.equal(phase({ start: null }), 'no_start');
  assert.equal(phase({ start: '2026-12-11' }), 'not_started');
  assert.equal(phase({ end: '2026-12-09' }), 'ended');
  assert.equal(phase({ status: '' }), 'unknown');
});

test('Zustand „läuft“ ist genau die Regel des Dispatchers (campaignRunsOn)', () => {
  for (const status of ['Entwurf', 'Test', 'Aktiv', 'Pausiert', 'Beendet', '']) {
    for (const start of [null, '2026-11-01', TODAY, '2026-12-11']) {
      for (const end of [null, '2026-12-09', TODAY, '2026-12-31']) {
        for (const legalBasis of ['', LEGAL]) {
          const c = campaign({ status, start, end, legalBasis });
          const phase = campaignPhase(c, TODAY);
          const label = JSON.stringify({ status, start, end, legalBasis });
          assert.equal(phase === 'running', campaignRunsOn(c, TODAY, false), label);
          assert.equal(phase === 'running' || phase === 'test_running', campaignRunsOn(c, TODAY, true), label);
        }
      }
    }
  }
});

test('Kampagnen: Leads, Anrufe, Abgehoben, Angebote und Zahlungen je Kampagne', () => {
  const o1 = offer({ status: 'sent', finalPrice: 790 });
  const o2 = offer({ status: 'paid', finalPrice: 1490 });
  const o3 = offer({ status: 'sent', finalPrice: 2490, campaign: null });
  const page = buildCampaigns(
    raw({
      leads: [lead(), lead(), lead({ campaign: K2 }), lead({ campaign: null })],
      offers: [o1, o2, o3],
      payments: [
        payment({ offer: o1.id, status: 'pending', expected: 790 }),
        payment({ offer: o2.id, status: 'paid', expected: 1490, received: 1490 }),
        payment({ offer: o3.id, status: 'paid', expected: 2490, received: 2490 }), // Angebot ohne Kampagne
        payment({ offer: null, status: 'pending', expected: 100 }), // ohne Angebot
      ],
    }),
    extra({
      calls: [
        call({ outcome: 'offer_promised' }), call({ outcome: 'no_interest' }), call({ outcome: 'voicemail' }), call({ outcome: 'failed' }),
        call({ outcome: '', start: iso(-2) }), // läuft noch
        call({ campaign: null, outcome: 'closed' }),
      ],
    }),
    NOW,
    'all',
  );

  assert.equal(page.page, 'campaigns');
  assert.equal(page.today, TODAY);
  assert.deepEqual(page.campaigns.map((c) => c.key), ['TEST_K1', 'TEST_K2']);
  const [k1, k2] = page.campaigns;
  assert.equal(k1.phase, 'running');
  assert.equal(k1.leads, 2);
  assert.deepEqual(
    { total: k1.calls.total, answered: k1.calls.answered, notReached: k1.calls.notReached, failed: k1.calls.failed, running: k1.calls.running },
    { total: 5, answered: 2, notReached: 1, failed: 1, running: 1 },
  );
  assert.equal(k1.calls.answerRate, 0.5); // 2 von 4 Anrufen mit Ergebnis
  assert.deepEqual(k1.offers, { total: 2, open: 1, openValue: 790 });
  assert.equal(k1.missingAmounts, 0);
  assert.deepEqual(k1.payments, { total: 2, paid: 1, paidAmount: 1490, pending: 1, pendingAmount: 790 });

  assert.equal(k2.phase, 'draft');
  assert.deepEqual([k2.leads, k2.calls.total, k2.offers.total, k2.payments.total], [1, 0, 0, 0]);

  assert.equal(page.unassigned.leads, 1);
  assert.equal(page.unassigned.calls.total, 1);
  assert.deepEqual(page.unassigned.offers, { total: 1, open: 1, openValue: 2490 });
  assert.deepEqual(page.unassigned.payments, { total: 2, paid: 1, paidAmount: 2490, pending: 1, pendingAmount: 100 });

  // Jeder Datensatz steht genau einmal: Summe über alle Zeilen = Gesamtzahl.
  const rows = [...page.campaigns, page.unassigned];
  assert.equal(rows.reduce((n, r) => n + r.leads, 0), 4);
  assert.equal(rows.reduce((n, r) => n + r.calls.total, 0), 6);
  assert.equal(rows.reduce((n, r) => n + r.offers.total, 0), 3);
  assert.equal(rows.reduce((n, r) => n + r.payments.total, 0), 4);
});

test('Kampagnen: „Abgehoben“ zählt wie die Übersicht', () => {
  const outcomes = ['closed', 'second_appointment_booked', 'offer_promised', 'material_promised', 'callback_agreed', 'no_fit', 'no_interest',
    'dnc_requested', 'wrong_person', 'voicemail', 'no_answer', 'failed', ''];
  const calls = outcomes.map((outcome) => call({ outcome, start: iso(-20) }));
  const summary = buildSummary(raw({ calls: calls.map((c) => ({ id: c.id, start: c.start, outcome: c.outcome, agent: c.agent, test: c.test })) }), NOW, 'all');
  const page = buildCampaigns(raw(), extra({ calls }), NOW, 'all');
  assert.deepEqual(page.campaigns[0].calls, summary.calls.today);
  assert.equal(page.campaigns[0].calls.answered, 9);
});

test('Hängen geblieben: Gesprächsgrenze wie im Dispatcher, in Übersicht und Kampagnen (#640)', () => {
  // Config-Wert → Gesprächsgrenze in Sekunden; dazu kommen 5 Minuten Zuschlag
  for (const [value, seconds] of [['600', 600], ['300', 300], ['30', 60], ['-300', 60], ['1800', 1800], ['999999', 1800], ['0', 600], ['', 600], ['abc', 600]] as const) {
    const limit = seconds / 60 + 5;
    const calls = [call({ outcome: '', start: iso(-limit + 1) }), call({ outcome: '', start: iso(-limit - 1) })];
    const data = raw({ config: { timezone: 'Europe/Berlin', max_call_seconds: value }, calls });
    for (const s of [buildSummary(data, NOW, 'all').calls.today, buildCampaigns(data, extra({ calls }), NOW, 'all').campaigns[0].calls]) {
      assert.deepEqual([s.running, s.stuck], [1, 1], `max_call_seconds=${JSON.stringify(value)}`);
    }
  }
});

test('Kampagnen: Filter Echtdaten und Testdaten; das Tageslimit zählt alle Anrufe des Tages', () => {
  const data = raw({ leads: [lead(), lead({ test: true })], offers: [offer(), offer({ test: true })] });
  const calls = extra({
    calls: [
      call({ start: iso(-10) }), call({ start: iso(-20), test: true }),
      call({ start: '2026-12-09T22:59:00.000Z' }), // 23:59 Uhr am Vortag in Berlin
      call({ start: '2026-12-09T23:01:00.000Z', test: true }), // 00:01 Uhr heute in Berlin
    ],
  });
  const of = (scope: 'all' | 'real' | 'test') => buildCampaigns(data, calls, NOW, scope).campaigns[0];
  assert.deepEqual([of('all').leads, of('real').leads, of('test').leads], [2, 1, 1]);
  assert.deepEqual([of('all').calls.total, of('real').calls.total, of('test').calls.total], [4, 2, 2]);
  assert.deepEqual([of('all').offers.total, of('real').offers.total, of('test').offers.total], [2, 1, 1]);
  assert.deepEqual([of('all').callsToday, of('real').callsToday, of('test').callsToday], [3, 1, 2]);
  assert.deepEqual([of('all').callsTodayAll, of('real').callsTodayAll, of('test').callsTodayAll], [3, 3, 3]);
});

test('Kampagnen: Reihenfolge nach Priorität, dann Kampagnen-ID; unbekannte Verknüpfung zählt als „ohne Kampagne“', () => {
  const page = buildCampaigns(
    raw({
      campaigns: [
        campaign({ id: 'recTESTKAMPAGNEC', key: 'TEST_C', priority: null }),
        campaign({ id: 'recTESTKAMPAGNEB', key: 'TEST_B', priority: 2 }),
        campaign({ id: 'recTESTKAMPAGNEA', key: 'TEST_A', priority: 2 }),
        campaign({ id: 'recTESTKAMPAGNED', key: 'TEST_D', priority: 1 }),
      ],
      leads: [lead({ campaign: 'recGELOESCHT00001' })],
    }),
    extra({ calls: [call({ campaign: 'recGELOESCHT00001' })] }),
    NOW,
    'all',
  );
  assert.deepEqual(page.campaigns.map((c) => c.key), ['TEST_D', 'TEST_A', 'TEST_B', 'TEST_C']);
  assert.equal(page.unassigned.leads, 1);
  assert.equal(page.unassigned.calls.total, 1);
});

test('Kampagnen: Aktion gilt heute nur aktiv und im Zeitraum, der letzte Tag zählt ganz', () => {
  const page = buildCampaigns(
    raw(),
    extra({
      actions: [
        action({ name: 'TEST offen' }),
        action({ name: 'TEST endet heute', to: TODAY }),
        action({ name: 'TEST vorbei', to: '2026-12-09' }),
        action({ name: 'TEST kommt', from: '2026-12-11' }),
        action({ name: 'TEST aus', active: false }),
        action({ name: 'TEST andere Kampagne', campaign: K2 }),
      ],
    }),
    NOW,
    'all',
  );
  const k1 = page.campaigns[0].actions;
  assert.deepEqual(k1.filter((a) => a.validToday).map((a) => a.name).sort(), ['TEST endet heute', 'TEST offen']);
  assert.deepEqual(k1.filter((a) => !a.validToday).map((a) => a.name).sort(), ['TEST aus', 'TEST kommt', 'TEST vorbei']);
  assert.ok(!('campaign' in k1[0]));
  assert.deepEqual(page.campaigns[1].actions.map((a) => a.name), ['TEST andere Kampagne']);
});

test('Kampagnen: Datenstand ist der ältere Teil, gekürzte Tabellen aus beiden Teilen', () => {
  const page = buildCampaigns(raw({ truncated: ['Leads'] }), extra({ fetchedAt: iso(-3), truncated: [CALLS_LABEL] }), NOW, 'all');
  assert.equal(page.dataAt, iso(-3));
  assert.deepEqual(page.truncated, ['Leads', CALLS_LABEL]);
  assert.equal(page.timezone, 'Europe/Berlin');
});

// ---- Leads ----

test('Leads: Suche nach Firma ohne Groß- und Kleinschreibung, nach Record-ID, Status und Kampagne', () => {
  const a = lead({ firma: 'TEST Musterbau GmbH', status: 'new' });
  const b = lead({ firma: 'TEST Beispiel Pflege AG', status: 'qualified', campaign: K2 });
  const c = lead({ firma: 'TEST Übung Bäckerei KG', status: 'new', campaign: null });
  const data = raw({ leads: [a, b, c] });
  const find = (query: Partial<{ q: string; status: string; campaign: string }>) =>
    buildLeads(data, NOW, 'all', { q: '', status: '', campaign: '', ...query }).items.map((l) => l.firma);
  assert.equal(find({}).length, 3);
  assert.deepEqual(find({ q: 'pflege' }), ['TEST Beispiel Pflege AG']);
  assert.deepEqual(find({ q: 'BÄCKEREI' }), ['TEST Übung Bäckerei KG']);
  assert.deepEqual(find({ q: b.id.toLowerCase() }), ['TEST Beispiel Pflege AG']);
  assert.deepEqual(find({ status: 'new' }).sort(), ['TEST Musterbau GmbH', 'TEST Übung Bäckerei KG']);
  assert.deepEqual(find({ campaign: K2 }), ['TEST Beispiel Pflege AG']);
  assert.deepEqual(find({ campaign: 'none' }), ['TEST Übung Bäckerei KG']);
  assert.deepEqual(find({ q: 'test', status: 'new', campaign: K1 }), ['TEST Musterbau GmbH']);
  assert.deepEqual(find({ q: 'gibt es nicht' }), []);
});

test('Leads: zuletzt bearbeitete zuerst, höchstens 100 Zeilen, Zahlen und Auswahl im gewählten Filter', () => {
  const many = Array.from({ length: LEADS_LIMIT + 5 }, (_, i) => lead({ firma: `TEST Firma ${String(i).padStart(3, '0')}` }));
  const recent = lead({ firma: 'TEST Zuletzt GmbH', lastAttempt: iso(-5), status: 'reached' });
  const older = lead({ firma: 'TEST Früher GmbH', lastAttempt: iso(-500), status: 'reached', test: true });
  const page = buildLeads(raw({ leads: [...many, older, recent] }), NOW, 'all', { q: '', status: '', campaign: '' });
  assert.equal(page.total, LEADS_LIMIT + 7);
  assert.equal(page.matches, LEADS_LIMIT + 7);
  assert.equal(page.items.length, LEADS_LIMIT);
  assert.deepEqual(page.items.slice(0, 3).map((l) => l.firma), ['TEST Zuletzt GmbH', 'TEST Früher GmbH', 'TEST Firma 000']);
  assert.deepEqual(page.statuses, [{ status: 'new', count: LEADS_LIMIT + 5 }, { status: 'reached', count: 2 }]);
  assert.deepEqual(page.campaigns.map((c) => c.name), ['TEST Kampagne Eins', 'TEST Kampagne Zwei']);

  const real = buildLeads(raw({ leads: [older, recent] }), NOW, 'real', { q: '', status: '', campaign: '' });
  assert.deepEqual([real.total, real.items[0].firma], [1, 'TEST Zuletzt GmbH']);
});

test('Leads: eine Zeile enthält nur die vorgesehenen Felder', () => {
  const page = buildLeads(raw({ leads: [lead()] }), NOW, 'all', { q: '', status: '', campaign: '' });
  assert.deepEqual(Object.keys(page.items[0]).sort(), [
    'attempts', 'callbackAt', 'campaign', 'dialable', 'dnc', 'eligibility', 'firma', 'hasPhone', 'id', 'lastAttempt', 'nextAttempt', 'nextStep',
    'note', 'status', 'test',
  ]);
});

test('Leads: Eingaben aus der Adresszeile werden gekürzt', () => {
  const query = parseLeadsQuery(new URLSearchParams({ q: `  ${'x'.repeat(200)}  `, status: ' new ', campaign: K1, sonst: 'egal' }));
  assert.equal(query.q.length, 80);
  assert.deepEqual([query.status, query.campaign], ['new', K1]);
  assert.deepEqual(parseLeadsQuery(new URLSearchParams()), { q: '', status: '', campaign: '' });
});

test('Historie eines Leads: seine Anrufe neueste zuerst, Angebote und Zahlungen, ohne fremde Datensätze', () => {
  const mine = lead({ firma: 'TEST Historie GmbH', attempts: 2 });
  const other = lead();
  const detail = buildLeadDetail(
    raw({
      leads: [mine, other],
      offers: [offer({ lead: mine.id, status: 'accepted', finalPrice: 1490 }), offer({ lead: other.id })],
      payments: [payment({ lead: mine.id, status: 'paid', expected: 1490, received: 1490 }), payment({ lead: other.id })],
    }),
    extra({
      calls: [
        call({ lead: mine.id, start: iso(-600), outcome: 'no_answer' }),
        call({ lead: mine.id, start: iso(-30), outcome: 'offer_promised', type: 'rueckruf', durationSec: 245 }),
        call({ lead: other.id }),
        call({ lead: null }),
      ],
    }),
    mine.id,
    NOW,
    'all',
  );
  assert.ok(detail);
  assert.equal(detail.lead.firma, 'TEST Historie GmbH');
  assert.equal(detail.campaignName, 'TEST Kampagne Eins');
  assert.deepEqual(detail.calls.map((c) => c.outcome), ['offer_promised', 'no_answer']);
  assert.deepEqual(Object.keys(detail.calls[0]).sort(), ['agent', 'campaignName', 'durationSec', 'id', 'outcome', 'start', 'test', 'type']);
  // Die Historie ist eine Seiten-Antwort wie die anderen: mit Filter, Datenstand, Zeitzone und gekürzten Tabellen.
  assert.deepEqual([detail.page, detail.scope, detail.timezone, detail.truncated], ['lead', 'all', 'Europe/Berlin', []]);
  assert.deepEqual([detail.calls[0].type, detail.calls[0].durationSec, detail.calls[0].campaignName], ['rueckruf', 245, 'TEST Kampagne Eins']);
  assert.deepEqual(detail.offers.map((o) => [o.status, o.finalPrice]), [['accepted', 1490]]);
  assert.deepEqual(detail.payments.map((p) => [p.status, p.received]), [['paid', 1490]]);
  assert.equal(detail.callsTruncated, false);
});

test('Historie eines Leads: unbekannter Lead ergibt nichts; gekürzte Anrufe werden gemeldet', () => {
  const mine = lead();
  assert.equal(buildLeadDetail(raw({ leads: [mine] }), extra(), 'recUNBEKANNT00001', NOW, 'all'), null);
  assert.equal(buildLeadDetail(raw({ leads: [mine] }), extra({ truncated: [CALLS_LABEL] }), mine.id, NOW, 'all')?.callsTruncated, true);
});

test('Historie eines Leads folgt dem Filter: Lead außerhalb des Filters ergibt nichts, verknüpfte Datensätze nach eigenem Kennzeichen', () => {
  const real = lead({ firma: 'TEST Echt GmbH' });
  const data = raw({
    leads: [real],
    offers: [offer({ lead: real.id, finalPrice: 790 }), offer({ lead: real.id, finalPrice: 1490, test: true })],
    payments: [payment({ lead: real.id, expected: 790 }), payment({ lead: real.id, expected: 1490, test: true })],
  });
  const calls = extra({ calls: [call({ lead: real.id, outcome: 'no_answer' }), call({ lead: real.id, outcome: 'closed', test: true })] });
  const of = (scope: 'all' | 'real' | 'test') => buildLeadDetail(data, calls, real.id, NOW, scope);

  assert.deepEqual([of('all')?.calls.length, of('all')?.offers.length, of('all')?.payments.length, of('all')?.scope], [2, 2, 2, 'all']);
  assert.deepEqual(of('real')?.calls.map((c) => c.outcome), ['no_answer']);
  assert.deepEqual(of('real')?.offers.map((o) => o.finalPrice), [790]);
  assert.deepEqual(of('real')?.payments.map((p) => p.expected), [790]);
  assert.equal(of('test'), null); // der Lead selbst ist kein Test-Lead

  const testLead = lead({ test: true });
  const other = raw({ leads: [testLead] });
  assert.equal(buildLeadDetail(other, extra(), testLead.id, NOW, 'real'), null);
  assert.equal(buildLeadDetail(other, extra(), testLead.id, NOW, 'test')?.lead.id, testLead.id);
});

test('Leads: „ohne Kampagne“ trifft auch eine Verknüpfung auf eine unbekannte Kampagne, wie die Seite „Kampagnen“', () => {
  const none = lead({ firma: 'TEST Ohne GmbH', campaign: null });
  const gone = lead({ firma: 'TEST Gelöscht GmbH', campaign: 'recGELOESCHT00001' });
  const assigned = lead({ firma: 'TEST Zugeordnet GmbH', campaign: K1 });
  const data = raw({ leads: [none, gone, assigned] });
  const page = buildLeads(data, NOW, 'all', { q: '', status: '', campaign: 'none' });
  assert.deepEqual(page.items.map((l) => l.firma).sort(), ['TEST Gelöscht GmbH', 'TEST Ohne GmbH']);
  assert.equal(page.matches, buildCampaigns(data, extra(), NOW, 'all').unassigned.leads);
  assert.deepEqual(buildLeads(data, NOW, 'all', { q: '', status: '', campaign: K1 }).items.map((l) => l.firma), ['TEST Zugeordnet GmbH']);
});

// ---- Scraping ----

test('Scraping: Summen des Monats in der Zeitzone aus Config; fehlende Werte bleiben leer und werden nie 0', () => {
  const page = buildScraping(
    raw(),
    scraping({
      runs: [
        run({ source: 'indeed', read: 134, valid: 90, creditsUsed: 134 }),
        run({ source: 'stepstone', provider: 'apify', status: 'failed', read: 0, valid: 0, creditsUsed: null, costUsd: null }),
        run({ source: 'stepstone', provider: 'apify', read: 40, valid: 30, creditsUsed: null, costUsd: 0.42 }),
        run({ source: 'indeed', started: '2026-11-30T22:59:00.000Z', read: 500, valid: 400, creditsUsed: 500 }), // 30.11., 23:59 Uhr in Berlin
        run({ source: 'indeed', started: '2026-11-30T23:01:00.000Z', read: 7, valid: 7, creditsUsed: 7 }), // 01.12., 00:01 Uhr in Berlin
      ],
    }),
    NOW,
    'all',
  );
  assert.equal(page.month, '2026-12');
  assert.deepEqual(page.totals.month, { runs: 4, failed: 1, read: 181, valid: 127, costUsd: 0.42, creditsUsed: 141 });
  assert.deepEqual(page.totals.loaded, { runs: 5, failed: 1, read: 681, valid: 527, costUsd: 0.42, creditsUsed: 641 });
  assert.deepEqual(page.bySource.map((s) => [s.source, s.runs, s.failed, s.read, s.costUsd, s.creditsUsed]), [
    ['indeed', 3, 0, 641, null, 641],
    ['stepstone', 2, 1, 40, 0.42, null],
  ]);

  const empty = buildScraping(raw(), scraping({ runs: [run({ read: null, valid: null, creditsUsed: null })] }), NOW, 'all');
  assert.deepEqual(empty.totals.month, { runs: 1, failed: 0, read: null, valid: null, costUsd: null, creditsUsed: null });
});

test('Scraping: neueste Läufe zuerst, höchstens 50 Zeilen, Name der Kampagne statt ID, Filter Testdaten', () => {
  const runs = Array.from({ length: RUNS_LIMIT + 3 }, (_, i) => run({ started: iso(-10 - i), test: i % 2 === 0, campaign: i === 0 ? K2 : K1 }));
  const page = buildScraping(raw(), scraping({ runs: [...runs].reverse() }), NOW, 'all');
  assert.equal(page.runCount, RUNS_LIMIT + 3);
  assert.equal(page.runs.length, RUNS_LIMIT);
  assert.equal(page.runs[0].started, iso(-10));
  assert.equal(page.runs[0].campaignName, 'TEST Kampagne Zwei');
  assert.ok(!('campaign' in page.runs[0]));
  assert.equal(buildScraping(raw(), scraping({ runs }), NOW, 'test').runCount, Math.ceil((RUNS_LIMIT + 3) / 2));
  assert.equal(buildScraping(raw(), scraping({ runs }), NOW, 'real').runCount, Math.floor((RUNS_LIMIT + 3) / 2));
});

test('Scraping: Lead-Regeln mit Grenzen, unabhängig vom Filter', () => {
  const rules = [rule({ name: 'TEST Regel B', capMonthUsd: 20 }), rule({ name: 'TEST Regel A', campaign: null, scraping: false })];
  const page = buildScraping(raw(), scraping({ rules }), NOW, 'real');
  assert.deepEqual(page.rules.map((r) => [r.name, r.campaignName, r.scraping, r.limitPerRun, r.capMonthUsd]), [
    ['TEST Regel A', '', false, 134, null],
    ['TEST Regel B', 'TEST Kampagne Eins', true, 134, 20],
  ]);
});

// ---- Fehler und Alerts ----

test('Fehler und Alerts: Alert steht aus bei offenen Einträgen error und critical ohne „Alert gesendet“ (wie alert.ts)', () => {
  const page = buildAlerts(
    raw({
      errors: [
        errorRow({ level: 'critical', alertSent: false, time: iso(-1), short: 'TEST neu' }),
        errorRow({ level: 'error', alertSent: true, workflow: 'StepSales – Alert' }),
        errorRow({ level: 'error', alertSent: false, source: 'agent', workflow: 'stepsales-gptlive' }),
        errorRow({ level: 'warn', alertSent: false }),
        errorRow({ level: 'info', alertSent: false, source: '' }),
      ],
    }),
    alerts({ resolved: [errorRow({ short: 'TEST erledigt alt', time: iso(-900) }), errorRow({ short: 'TEST erledigt neu', time: iso(-100) })] }),
    NOW,
    'all',
  );
  assert.deepEqual(page.open, { critical: 1, error: 2, warn: 1, info: 1, other: 0 });
  assert.equal(page.alertPending, 2);
  assert.equal(page.workflowCount, 3);
  assert.equal(page.alertSent, 1);
  assert.equal(page.openCount, 5);
  assert.equal(page.items[0].short, 'TEST neu');
  assert.ok(!('test' in page.items[0]));
  assert.deepEqual(page.bySource, [{ status: 'n8n', count: 3 }, { status: '(leer)', count: 1 }, { status: 'agent', count: 1 }]);
  assert.deepEqual(page.byWorkflow[0], { status: 'StepSales – Dispatcher', count: 3 });
  assert.equal(page.resolvedCount, 2);
  assert.deepEqual(page.resolved.map((e) => e.short), ['TEST erledigt neu', 'TEST erledigt alt']);
});

test('Fehler und Alerts: Filter Echtdaten und Testdaten gilt für offene und erledigte Einträge', () => {
  const data = raw({ errors: [errorRow(), errorRow({ test: true })] });
  const done = alerts({ resolved: [errorRow({ test: true })] });
  assert.deepEqual([buildAlerts(data, done, NOW, 'real').openCount, buildAlerts(data, done, NOW, 'real').resolvedCount], [1, 0]);
  assert.deepEqual([buildAlerts(data, done, NOW, 'test').openCount, buildAlerts(data, done, NOW, 'test').resolvedCount], [1, 1]);
});

test('Fehler und Alerts: nur die vier Stufen zählen; „toString“ oder eine leere Stufe verfälscht nichts und verschwindet nicht', () => {
  const page = buildAlerts(
    raw({
      errors: [
        errorRow({ level: 'error' }), errorRow({ level: 'toString', short: 'TEST seltsame Stufe' }), errorRow({ level: 'constructor' }),
        errorRow({ level: '' }), errorRow({ level: 'other' }), errorRow({ level: 'fatal' }),
      ],
    }),
    alerts(),
    NOW,
    'all',
  );
  assert.deepEqual(page.open, { critical: 0, error: 1, warn: 0, info: 0, other: 5 });
  assert.deepEqual(JSON.parse(JSON.stringify(page.open)), { critical: 0, error: 1, warn: 0, info: 0, other: 5 });
  assert.equal(page.openCount, 6);
  assert.equal(page.items.length, 6);
  assert.ok(page.items.some((e) => e.level === 'toString' && e.short === 'TEST seltsame Stufe'));
  assert.equal(page.alertPending, 1); // unbekannte Stufen lösen keinen Alert aus (alert.ts: nur error und critical)
});

test('Übersicht: eine Stufe wie „toString“ verfälscht die Zähler der offenen Fehler nicht', () => {
  const summary = buildSummary(raw({ errors: [errorRow({ level: 'warn' }), errorRow({ level: 'toString' }), errorRow({ level: 'constructor' })] }), NOW, 'all');
  assert.deepEqual(summary.errors.open, { critical: 0, error: 0, warn: 1, info: 0 });
  assert.deepEqual(Object.keys(summary.errors.open), ['critical', 'error', 'warn', 'info']);
  assert.equal(summary.errors.items.length, 3); // in der Liste bleiben sie stehen
});

test('Fehler und Alerts: mehr Workflows als gezeigt werden, wird gemeldet', () => {
  const errors = Array.from({ length: 12 }, (_, i) => errorRow({ workflow: `TEST Workflow ${String(i).padStart(2, '0')}` }));
  const page = buildAlerts(raw({ errors }), alerts(), NOW, 'all');
  assert.deepEqual([page.byWorkflow.length, page.workflowCount], [10, 12]);
});

// ---- Nachbesserung zu PR #300, zweite Runde ----

test('Historie eines Leads: ein Betrag, der in Airtable fehlt, bleibt leer (null) und wird nie 0', () => {
  const mine = lead();
  const detail = buildLeadDetail(
    raw({
      leads: [mine],
      offers: [offer({ lead: mine.id, finalPrice: 0, hasPrice: false }), offer({ lead: mine.id, finalPrice: 0, hasPrice: true })],
      payments: [
        payment({ lead: mine.id, status: 'paid', expected: 490, received: 0, hasReceived: false }),
        payment({ lead: mine.id, status: 'pending', expected: 0, hasExpected: false }),
      ],
    }),
    extra(),
    mine.id,
    NOW,
    'all',
  );
  assert.deepEqual(detail?.offers.map((o) => o.finalPrice), [null, 0]); // ein eingetragener Preis von 0 bleibt 0
  assert.deepEqual(detail?.payments.map((p) => [p.status, p.expected, p.received]), [['paid', 490, null], ['pending', null, null]]);
});

test('Kampagnen: Datensätze ohne Betrag werden gezählt, damit eine Summe nicht still zu klein ist', () => {
  const o1 = offer({ status: 'sent', finalPrice: 790 });
  const o2 = offer({ status: 'sent', finalPrice: 0, hasPrice: false });
  const page = buildCampaigns(
    raw({
      offers: [o1, o2, offer({ status: 'paid', finalPrice: 0, hasPrice: false })], // bezahlt: kein offenes Angebot, zählt nicht
      payments: [
        payment({ offer: o1.id, status: 'paid', expected: 790, received: 0, hasReceived: false }),
        payment({ offer: o1.id, status: 'pending', expected: 0, hasExpected: false }),
        payment({ offer: o1.id, status: 'pending', expected: 790 }),
        payment({ offer: o1.id, status: 'failed', expected: 0, hasExpected: false }), // steht in keiner Summe
      ],
    }),
    extra(),
    NOW,
    'all',
  );
  const k1 = page.campaigns[0];
  assert.equal(k1.missingAmounts, 3);
  assert.deepEqual([k1.offers.openValue, k1.payments.paidAmount, k1.payments.pendingAmount], [790, 0, 790]);
  assert.equal(page.campaigns[1].missingAmounts, 0);
  assert.equal(page.unassigned.missingAmounts, 0);
});

test('Kampagnen: eine Zahlung zählt nach ihrem eigenen Kennzeichen und gehört zur Kampagne ihres Angebots, auch wenn das Angebot ein anderes Kennzeichen trägt', () => {
  const testOffer = offer({ test: true, campaign: K1 });
  const data = raw({ offers: [testOffer], payments: [payment({ offer: testOffer.id, test: false, status: 'paid', expected: 790, received: 790 })] });
  const of = (scope: 'all' | 'real' | 'test') => buildCampaigns(data, extra(), NOW, scope);
  // Echtdaten: die Zahlung steht bei Kampagne 1, ihr Test-Angebot wird nicht mitgezählt.
  assert.deepEqual([of('real').campaigns[0].payments.total, of('real').campaigns[0].offers.total, of('real').unassigned.payments.total], [1, 0, 0]);
  // Testdaten: umgekehrt.
  assert.deepEqual([of('test').campaigns[0].payments.total, of('test').campaigns[0].offers.total, of('test').unassigned.payments.total], [0, 1, 0]);
  // Wie in der Übersicht: jeder Datensatz folgt seinem eigenen Kennzeichen.
  const summary = buildSummary(data, NOW, 'real');
  assert.deepEqual([summary.payments.paidAmount, summary.offers.openCount], [790, 0]);
});

test('Typen: jeder Wert des Felds page einer Antwort steht in PageName', () => {
  const types = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');
  const names = /export type PageName = ([^;]+);/.exec(types)?.[1].match(/'([a-z]+)'/g)?.map((x) => x.slice(1, -1)) ?? [];
  const used = [...types.matchAll(/^ {2}page: '([a-z]+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(used.sort(), ['alerts', 'calls', 'campaigns', 'jobgroups', 'lead', 'leads', 'scraping', 'transcript']);
  for (const page of used) assert.ok(names.includes(page), `page: '${page}' fehlt in PageName`);
  // Jede Antwort baut auf PageBase auf; ein eigenes Feld page außerhalb von PageName gibt es nicht.
  assert.match(types, /export interface LeadDetail extends PageBase \{/);
});

// ---- Berufsgruppen (#284) ----

const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: next('VOR'), term: 'TEST Begriff', kind: 'aufnehmen', rule: 'recTESTREGEL0001', group: 'TEST Gruppe', reason: '', metrics: '', dataDate: '2026-11-28',
  status: 'vorgeschlagen', expires: '2026-12-31', decidedAt: null, implementedAt: null, ...over,
});
const jobs = (over: Partial<JobGroupsExtra> = {}): JobGroupsExtra => ({
  fetchedAt: NOW.toISOString(), reports: [], proposals: [],
  rules: [{ id: 'recTESTREGEL0001', name: 'TEST Regel', campaign: K1, terms: ['TEST Eins', 'TEST Zwei'] }], truncated: [], ...over,
});

test('Berufsgruppen: der neueste Bericht zählt, gleich in welcher Reihenfolge Airtable liefert', () => {
  const report = (name: string, createdAt: string | null) => ({ id: next('BER'), name, createdAt, dataDate: null, stale: false, summary: '', credits: null });
  const page = buildJobGroups(raw(), jobs({ reports: [report('TEST alt', iso(-50000)), report('TEST neu', iso(-10)), report('TEST ohne Datum', null)] }), NOW, 'all');
  assert.deepEqual([page.report?.name, page.reportCount], ['TEST neu', 3]);
  assert.equal(buildJobGroups(raw(), jobs(), NOW, 'all').report, null);
});

test('Berufsgruppen: offene Vorschläge nach Verfallsdatum, abgelaufen erst ab dem Tag danach (Zeitzone aus Config)', () => {
  const page = buildJobGroups(raw(), jobs({ proposals: [
    proposal({ term: 'TEST ohne Datum', expires: null }), proposal({ term: 'TEST heute', expires: TODAY }),
    proposal({ term: 'TEST gestern', expires: '2026-12-09' }), proposal({ term: 'TEST später', expires: '2027-01-15' }),
  ] }), NOW, 'all');
  assert.deepEqual(page.open.map((p) => [p.term, p.expired]), [['TEST gestern', true], ['TEST heute', false], ['TEST später', false], ['TEST ohne Datum', false]]);
  assert.deepEqual([page.today, page.openCount, page.counts.vorgeschlagen], [TODAY, 4, 4]);
  assert.deepEqual([page.open[0].ruleName, page.open[0].campaignName], ['TEST Regel', 'TEST Kampagne Eins']);
});

test('Berufsgruppen: ein Vorschlag mit leerem oder unbekanntem Status verschwindet nicht', () => {
  const page = buildJobGroups(raw(), jobs({ proposals: [
    proposal({ term: 'TEST leer', status: '' }), proposal({ term: 'TEST fremd', status: 'toString' }),
    proposal({ term: 'TEST angenommen', status: 'angenommen', decidedAt: iso(-10) }), proposal({ term: 'TEST verfallen', status: 'verfallen', expires: '2026-11-01' }),
    proposal({ term: 'TEST ohne Regel', status: 'abgelehnt', rule: null, decidedAt: iso(-5) }), proposal({ term: 'TEST fremde Regel', status: 'umgesetzt', rule: 'recFREMDEREGEL001', implementedAt: iso(-1) }),
  ] }), NOW, 'all');
  assert.deepEqual(page.counts, { vorgeschlagen: 0, angenommen: 1, abgelehnt: 1, verfallen: 1, umgesetzt: 1, other: 2 });
  assert.deepEqual([page.openCount, page.historyCount], [0, 6]);
  // Neueste Änderung zuerst: umgesetzt, abgelehnt, angenommen, dann nach „Verfällt am“.
  assert.deepEqual(page.history.slice(0, 3).map((p) => p.term), ['TEST fremde Regel', 'TEST ohne Regel', 'TEST angenommen']);
  assert.deepEqual(page.history.filter((p) => p.term === 'TEST fremde Regel' || p.term === 'TEST ohne Regel').map((p) => [p.ruleName, p.campaignName]), [['', ''], ['', '']]);
});

test('Berufsgruppen: Listen sind begrenzt, die Zahlen nennen alle', () => {
  const many = (status: string, n: number) => Array.from({ length: n }, (_, i) => proposal({ term: `TEST ${status} ${String(i).padStart(3, '0')}`, status, decidedAt: iso(-i) }));
  const page = buildJobGroups(raw(), jobs({ proposals: [...many('vorgeschlagen', PROPOSALS_LIMIT + 5), ...many('abgelehnt', PROPOSAL_HISTORY_LIMIT + 7)] }), NOW, 'all');
  assert.deepEqual([page.open.length, page.openCount, page.history.length, page.historyCount], [PROPOSALS_LIMIT, PROPOSALS_LIMIT + 5, PROPOSAL_HISTORY_LIMIT, PROPOSAL_HISTORY_LIMIT + 7]);
});

test('Berufsgruppen: Suchbegriffe je Regel; leeres Feld heißt Liste aus dem Quelltext; der Filter ändert nichts', () => {
  const extra = jobs({
    rules: [
      { id: 'recTESTREGEL0002', name: 'TEST Regel B', campaign: null, terms: [] },
      { id: 'recTESTREGEL0001', name: 'TEST Regel A', campaign: K1, terms: ['TEST Eins', 'TEST Zwei'] },
    ],
    proposals: [proposal()],
    truncated: ['Suchbegriff-Vorschläge'],
  });
  const page = buildJobGroups(raw(), extra, NOW, 'all');
  assert.deepEqual(page.rules.map((r) => [r.name, r.campaignName, r.termCount, r.fromRepo]), [['TEST Regel A', 'TEST Kampagne Eins', 2, false], ['TEST Regel B', '', 0, true]]);
  assert.ok(page.truncated.includes('Suchbegriff-Vorschläge'));
  for (const scope of ['real', 'test'] as const) assert.deepEqual(buildJobGroups(raw(), extra, NOW, scope).open, page.open);
});

test('Berufsgruppen: Felder aus Airtable werden gekürzt und nie als etwas anderes als Text gelesen', () => {
  const long = 'x'.repeat(10_000);
  const p = toProposal({ id: 'recTESTVORSCHL99', fields: { Begriff: long, Begründung: long, Kennzahlen: long, Status: 7, 'Lead-Regel': 'kein Link', 'Verfällt am': '' } });
  assert.deepEqual([p.term.length, p.reason.length, p.metrics.length, p.status, p.rule, p.expires], [TERM_MAX_LENGTH, PROPOSAL_TEXT_MAX, PROPOSAL_TEXT_MAX, '', null, null]);
  assert.equal(toReport({ id: 'recTESTBERICHT99', fields: { Kurzfassung: long, 'Indeed veraltet': 'ja', 'TheirStack-Credits': '12' } }).summary.length, REPORT_SUMMARY_MAX);
  assert.deepEqual([toReport({ id: 'recTESTBERICHT98', fields: { 'Indeed veraltet': 'ja', 'TheirStack-Credits': '12' } }).stale, toReport({ id: 'recTESTBERICHT97', fields: {} }).credits], [false, null]);
  const terms = toRuleTerms({ id: 'recTESTREGEL0009', fields: { Regel: 'TEST', Suchbegriffe: ` TEST Eins \r\n\n${long}\nTEST Drei\n${Array.from({ length: TERMS_MAX + 20 }, (_, i) => `TEST ${i}`).join('\n')}` } }).terms;
  assert.deepEqual([terms[0], terms[1].length, terms[2], terms.length], ['TEST Eins', TERM_MAX_LENGTH, 'TEST Drei', TERMS_MAX]);
  assert.deepEqual(toRuleTerms({ id: 'recTESTREGEL0008', fields: { Suchbegriffe: ['kein Text'] } }).terms, []);
});

test('Kampagnen: Kosten je Anruf und je Lead (#233), Budget über alle Daten', () => {
  const config = { timezone: 'Europe/Berlin', max_call_seconds: '600', kosten_livekit_usd_je_min: '0.01', budget_theirstack_credits_monat: '200' };
  const page = buildCampaigns(
    raw({ config, campaigns: [campaign()], leads: [lead(), lead()] }),
    extra({
      calls: [call({ durationSec: 120 }), call({ durationSec: 60, test: true }), call({ durationSec: null })],
      runs: [
        run({ started: iso(-60), creditsUsed: 100 }),
        run({ started: iso(-90), creditsUsed: 50, test: true }),
      ],
    }),
    NOW, 'real',
  );
  const c = page.campaigns[0].costs;
  // Echtdaten: ein Anruf mit 2 Minuten, einer ohne Dauer.
  assert.deepEqual([c.calls.calls, c.calls.withDuration, c.calls.minutes, c.calls.totalUsd, c.calls.perCallUsd], [2, 1, 2, 0.02, 0.02]);
  assert.deepEqual([c.leads.theirstackCredits, c.leads.perLeadCredits, c.leads.apifyUsd], [100, 50, null]);
  // Das Budget zählt auch den Testlauf: 150 von 200 Credits.
  const ts = page.budget.items.find((i) => i.provider === 'theirstack');
  assert.deepEqual([ts?.used, ts?.percent, ts?.level], [150, 75, 'warn']);
  assert.equal(page.unassigned.costs.calls.calls, 0);
});
