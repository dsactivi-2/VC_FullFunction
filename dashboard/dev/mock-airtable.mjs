// Lokaler Airtable-Ersatz für die Entwicklung: npm run mock
//
// Liefert ausschließlich FIKTIVE Daten (TEST-Firmen, erfundene Nummern aus dem
// Bereich +49 30 0000…). Kennt POST /v0/<base>/<tabelle>/listRecords und für die Knöpfe der Karte
// „Leads in Prüfung“ (#288) das Lesen und Ändern einzelner Datensätze und neue Einträge im Fehler-Log; Änderungen
// bleiben nur im Speicher. Er ignoriert Formeln und Sortierung; die Daten sind so gebaut, dass das Ergebnis trotzdem passt.
// Einzige Ausnahme: im Fehler-Log trennt {Erledigt} offene von erledigten Einträgen (Seite „Fehler und Alerts“);
// eine andere Formel für diese Tabelle beantwortet der Ersatz mit 422.
// Mit MOCK_FAIL=429 antwortet jede Anfrage mit diesem Status.

import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 8799);
const FAIL = Number(process.env.MOCK_FAIL || 0);
const T = {
  config: 'tblVCDEMO00000001', packages: 'tblVCDEMO00000002', leads: 'tblVCDEMO00000003', calls: 'tblVCDEMO00000004',
  offers: 'tblVCDEMO00000005', payments: 'tblVCDEMO00000006', errors: 'tblVCDEMO00000007', campaigns: 'tblVCDEMO00000008',
  actions: 'tblVCDEMO00000009', rules: 'tblVCDEMO00000010', runs: 'tblVCDEMO00000011',
  companies: 'tblVCDEMO00000012', proposals: 'tblVCDEMO00000013', reports: 'tblVCDEMO00000014',
};

// Fester Startwert: jede Ausführung zeigt dieselben Zahlen.
let seed = 20261201;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = (list) => list[Math.floor(rnd() * list.length)];
const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
// Wie bei Airtable: „rec“ und 14 Zeichen.
const id = (prefix, n) => `rec${prefix}${String(n).padStart(14 - prefix.length, '0')}`;

const BRANCHES = ['Musterbau', 'Beispiel Logistik', 'Demo Pflege', 'Probe Elektro', 'Vorlage Metall', 'Muster Gastro', 'Test Handel', 'Entwurf IT'];
const FORMS = ['GmbH', 'AG', 'KG', 'GmbH & Co. KG'];
const firma = (n) => `TEST ${pick(BRANCHES)} ${n} ${pick(FORMS)}`;

function build() {
  const config = Object.entries({
    dial_enabled: 'true', test_mode: 'true', timezone: 'Europe/Berlin', call_days: '1,2,3,4,5,6,7',
    call_window_start: '00:00', call_window_end: '23:59', max_parallel_calls: '3', max_parallel_hard_limit: '3', max_attempts: '12', max_call_seconds: '600',
    retry_slots: '00:00-23:59', anzeigenummer: '', livekit_api_key: 'APIMOCKKEY0001',
  }).map(([k, v], i) => ({ id: id('CFG', i), fields: { Schlüssel: k, Wert: v } }));

  const leads = [];
  // Jeder fünfte Lead gehört zur zweiten Kampagne, jeder siebte hat keine: so zeigt die Seite „Kampagnen“ alle Fälle.
  const campaignOf = (n) => (n % 7 === 0 ? undefined : [id('KAMP', n % 5 === 0 ? 2 : 1)]);
  const lead = (fields) => leads.push({ id: id('LEAD', leads.length + 1), fields: { Firma: firma(leads.length + 1), Telefon: '+4930000000' + String(leads.length).padStart(3, '0'), Testdaten: true, Kampagne: campaignOf(leads.length + 1), ...fields } });
  for (let i = 0; i < 14; i += 1) lead({ Status: 'new', Wählbar: true });
  for (let i = 0; i < 9; i += 1) lead({ Status: 'new', Wählbar: true, Versuche: 1 + (i % 4), 'Letzter Versuch': at(-200 - i * 60), 'Nächster Versuch': at(120 + i * 300) });
  lead({ Status: 'reached', Wählbar: true, Versuche: 1, 'Reserviert bis': at(7), 'Letzter Versuch': at(-3) });
  lead({ Status: 'new', Wählbar: true, Versuche: 2, 'Reserviert bis': at(9), 'Letzter Versuch': at(-1) });
  lead({ Status: 'reached', Wählbar: true, Versuche: 1, 'Nächster Schritt': 'callback_agreed', 'Rückruf am': at(-15), 'Nächster Versuch': at(-15) });
  lead({ Status: 'reached', Wählbar: true, Versuche: 2, 'Nächster Schritt': 'callback_agreed', 'Rückruf am': at(-140), 'Nächster Versuch': at(-140) });
  lead({ Status: 'qualified', Wählbar: true, Versuche: 1, 'Nächster Schritt': 'callback_agreed', 'Rückruf am': at(1500), 'Nächster Versuch': at(1500) });
  lead({ Status: 'reached', Versuche: 1, 'Nächster Schritt': 'callback_agreed', 'Rückruf am': at(-60), Fehlernotiz: 'Dispatch fehlgeschlagen: LiveKit 503', 'Letzter Versuch': at(-65) });
  lead({ Status: 'qualified', Versuche: 12, Fehlernotiz: 'Nach 12 Versuchen nicht erreicht – inaktiv', 'Letzter Versuch': at(-1500) });
  lead({ Status: 'new', Versuche: 1, Fehlernotiz: 'Anruf ohne Ergebnis beendet (SIP 408)', 'Letzter Versuch': at(-400) });
  lead({ Status: 'second_call_scheduled', Wählbar: true, Versuche: 1 });
  for (const status of ['qualified', 'qualified', 'proposal_pending', 'proposal_pending', 'proposal_pending', 'negotiating', 'verbally_closed', 'payment_pending', 'payment_pending', 'paid', 'onboarding_pending', 'fulfilled', 'fulfilled']) {
    lead({ Status: status, Wählbar: !['paid', 'onboarding_pending', 'fulfilled'].includes(status), Versuche: 1 + Math.floor(rnd() * 3), 'Nächster Versuch': at(2000 + rnd() * 4000) });
  }
  for (let i = 0; i < 6; i += 1) lead({ Status: pick(['closed_lost', 'no_fit', 'dnc', 'inactive']), DNC: i % 3 === 0, Versuche: 3 + i });
  // Leads in Prüfung (#288): zwei lassen sich freigeben, beim dritten steht DNC an der Firma.
  const companies = [{}, { DNC: true }].map((fields, i) => ({ id: id('FIRMA', i + 1), fields: { Firma: `TEST Firma ${i + 1}`, ...fields } }));
  [['company_match_needs_review', 1, -30], ['large_legal_form_unknown_size\nsize_in_ad_text_above_max', 1, -90], ['ad_age_unknown', 2, -200]].forEach(([reasons, company, minutes]) => lead({
    Status: 'new', 'Eligibility Status': 'needs_review', 'Eligibility Gründe': reasons, 'Geprüft am': at(minutes), 'Firma (Datensatz)': [id('FIRMA', company)],
  }));

  const OUTCOMES = [
    ['no_answer', 34], ['voicemail', 18], ['no_interest', 12], ['callback_agreed', 9], ['offer_promised', 7], ['material_promised', 5],
    ['wrong_person', 4], ['no_fit', 4], ['second_appointment_booked', 3], ['failed', 3], ['dnc_requested', 2], ['closed', 2],
  ];
  const bag = OUTCOMES.flatMap(([name, weight]) => Array(weight).fill(name));
  const calls = [];
  const perDay = [9, 14, 0, 0, 17, 21, 12];
  perDay.forEach((count, dayIndex) => {
    for (let i = 0; i < count; i += 1) {
      const minutes = -(6 - dayIndex) * 1440 - Math.floor(rnd() * 420) - 20;
      const callLead = leads[Math.floor(rnd() * leads.length)];
      calls.push({ id: id('CALL', calls.length + 1), fields: { Start: at(minutes), Ergebnis: pick(bag), Agent: pick(['stepsales-gptlive', 'stepsales-gemini']), Testdaten: true, Lead: [callLead.id], Kampagne: callLead.fields.Kampagne, Typ: pick(['erstgespraech', 'erstgespraech', 'rueckruf']), 'Dauer Sek': 20 + Math.floor(rnd() * 400) } });
    }
  });
  calls.push({ id: id('CALL', calls.length + 1), fields: { Start: at(-3), Agent: 'stepsales-gemini', Testdaten: true } });
  calls.push({ id: id('CALL', calls.length + 1), fields: { Start: at(-1), Agent: 'stepsales-gptlive', Testdaten: true } });
  calls.push({ id: id('CALL', calls.length + 1), fields: { Start: at(-95), Agent: 'stepsales-gemini', Testdaten: true } });

  const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const offers = [
    ['draft', 790, 5], ['sent', 790, 6], ['sent', 1490, 1], ['sent', 2490, 4], ['accepted', 1490, 3], ['payment_pending', 790, -1],
    ['payment_pending', 2490, 5], ['paid', 1490, 2], ['paid', 790, 2], ['rejected', 1490, -3], ['expired', 790, -9],
  ].map(([Status, Endpreis, valid], i) => ({ id: id('OFFER', i + 1), fields: { Status, Endpreis, 'Gültig bis': day(valid), Testdaten: true, Lead: [leads[30 + i].id], Kampagne: leads[30 + i].fields.Kampagne } }));
  const payments = [
    ['pending', 790, 0], ['pending', 2490, 0], ['paid', 1490, 1490], ['paid', 790, 790], ['amount_mismatch', 1490, 1400], ['failed', 790, 0],
  ].map(([Status, expected, received], i) => ({ id: id('PAY', i + 1), fields: { Status, 'Betrag erwartet': expected, 'Betrag erhalten': received, Testdaten: true, Angebot: [offers[5 + i].id], Lead: offers[5 + i].fields.Lead } }));

  const errors = [
    ['critical', 'n8n', 'StepSales – Fehler-Stopp', 'Kill-Switch ausgelöst', 'TEST: drei Dispatch-Fehler in Folge, dial_enabled auf false gesetzt', -12, true],
    ['error', 'n8n', 'StepSales – Dispatcher', 'Dispatch fehlgeschlagen', 'TEST: LiveKit antwortet mit 503', -14, true],
    ['error', 'agent', 'stepsales-gemini', 'Anruf ohne Ergebnis', 'TEST: Gespräch beendet, kein log_call_outcome', -96, false],
    ['warn', 'n8n', 'StepSales – Dispatcher', 'Rückruf überfällig', 'TEST: Rückruf seit über 60 Minuten fällig', -80, false],
    ['warn', 'stripe', 'StepSales – Stripe-Webhook', 'Betrag weicht ab', 'TEST: erwartet 1490, erhalten 1400', -300, true],
    ['info', 'n8n', 'StepSales – Dispatcher', 'Tagesstart', 'TEST: Wählbetrieb gestartet', -420, false],
  ].map(([Stufe, Quelle, Workflow, Kurztext, Meldung, minutes, alert], i) => ({
    id: id('ERR', i + 1),
    fields: { Stufe, Quelle, Workflow, Kurztext, Meldung, Zeit: at(minutes), 'Alert gesendet': alert, Testdaten: true, 'Lead-ID': i === 1 ? id('LEAD', 29) : '', 'Call-ID': i === 2 ? 'TEST-call-0001' : '' },
  }));

  // Erledigte Einträge für die Seite „Fehler und Alerts“.
  [['error', 'n8n', 'StepSales – Mail senden', 'Mail nicht zugestellt', 'TEST: Postfach voll', -1500, true], ['warn', 'n8n', 'StepSales – Dispatcher', 'Rückruf überfällig', 'TEST: erledigt nach Rückruf', -3000, false]]
    .forEach(([Stufe, Quelle, Workflow, Kurztext, Meldung, minutes, alert], i) => errors.push({
      id: id('ERRDONE', i + 1), fields: { Stufe, Quelle, Workflow, Kurztext, Meldung, Zeit: at(minutes), 'Alert gesendet': alert, Erledigt: true, Testdaten: true },
    }));

  const legal = 'uwg7_b2b_presumed_consent_job_ad';
  const campaigns = [
    { Kampagne: 'TEST Kampagne Multiposting', 'Kampagnen-ID': 'TEST_K1_MULTIPOSTING', Status: 'Test', Start: day(-30), 'Priorität': 2, 'Tageslimit Anrufe': 40, 'Anteil Leitungen %': 50, Rechtsgrundlage: legal },
    { Kampagne: 'TEST Kampagne Reposting', 'Kampagnen-ID': 'TEST_K2_REPOSTING', Status: 'Test', Start: day(-10), Ende: day(20), 'Priorität': 1, Rechtsgrundlage: legal },
    { Kampagne: 'TEST Kampagne Frühjahr', 'Kampagnen-ID': 'TEST_K3_FRUEHJAHR', Status: 'Entwurf', 'Priorität': 3 },
    { Kampagne: 'TEST Kampagne Herbst', 'Kampagnen-ID': 'TEST_K4_HERBST', Status: 'Aktiv', Start: day(14), 'Priorität': 4, Rechtsgrundlage: legal },
  ].map((fields, i) => ({ id: id('KAMP', i + 1), fields: { Testdaten: true, ...fields } }));
  const actions = [
    { Aktion: 'TEST Winteraktion', Kampagne: [id('KAMP', 1)], Aktiv: true, Prozent: 10, Art: 'verhandlungsrabatt_bis', 'Gilt für': 'kampagne', 'Gültig von': day(-5), 'Gültig bis': day(10) },
    { Aktion: 'TEST Frühbucher', Kampagne: [id('KAMP', 1)], Aktiv: true, Prozent: 5, Art: 'fester_aktionsrabatt', 'Gilt für': 'kampagne', 'Gültig von': day(20), 'Gültig bis': day(40) },
    { Aktion: 'TEST Alte Aktion', Kampagne: [id('KAMP', 2)], Aktiv: false, Prozent: 5, Art: 'fester_aktionsrabatt', 'Gilt für': 'kampagne' },
  ].map((fields, i) => ({ id: id('AKT', i + 1), fields }));
  const rules = [
    { Regel: 'TEST K1 – letzte 7 Tage', Kampagne: [id('KAMP', 1)], Aktiv: true, 'Scraping aktiv': true, Lieferant: 'theirstack', Quellen: ['indeed', 'stepstone', 'stellenanzeigen'], 'Anzeige Alter bis Tage': 7, 'Limit Anzeigen je Lauf': 134, Zeitplan: 'manuell' },
    { Regel: 'TEST K2 – 60 bis 90 Tage', Kampagne: [id('KAMP', 2)], Aktiv: true, 'Scraping aktiv': false, Lieferant: 'theirstack', Quellen: ['indeed', 'stepstone'], 'Anzeige Alter von Tage': 60, 'Anzeige Alter bis Tage': 90, 'Limit Anzeigen je Lauf': 67, Zeitplan: 'manuell' },
    { Regel: 'TEST Apify täglich', Kampagne: [id('KAMP', 3)], Aktiv: false, 'Scraping aktiv': true, Quellen: ['stellenanzeigen'], 'Limit Anzeigen je Lauf': 100, 'Kostendeckel USD je Lauf': 1, 'Kostendeckel USD je Monat': 20, Zeitplan: 'taeglich' },
  ].map((fields, i) => ({ id: id('RULE', i + 1), fields }));
  const runs = [
    { Quelle: 'indeed', Provider: 'theirstack', Status: 'succeeded', Gestartet: at(-90), Beendet: at(-88), 'Anzeigen vorhanden': 412, 'Anzeigen gelesen': 134, 'Anzeigen gültig': 97, 'Credits geplant': 134, 'Credits verbraucht': 134, Topf: 'TEST K1 · 0–7 Tage · indeed', Kampagne: [id('KAMP', 1)] },
    { Quelle: 'stepstone', Provider: 'theirstack', Status: 'partial', Gestartet: at(-80), Beendet: at(-79), 'Anzeigen vorhanden': 51, 'Anzeigen gelesen': 40, 'Anzeigen gültig': 22, 'Credits geplant': 67, 'Credits umgelegt': -27, 'Credits verbraucht': 40, Topf: 'TEST K2 · 60–90 Tage · stepstone', Kampagne: [id('KAMP', 2)], Fehler: 'TEST: Seite 3 nicht gelesen (Timeout)' },
    { Quelle: 'stellenanzeigen', Provider: 'apify', Status: 'succeeded', Gestartet: at(-3000), Beendet: at(-2998), 'Anzeigen gelesen': 109, 'Anzeigen gültig': 109, 'Kosten USD': 0.42, 'Kostendeckel USD': 4 },
    { Quelle: 'stepstone', Provider: 'apify', Status: 'failed', Gestartet: at(-3000), Beendet: at(-2999), 'Anzeigen gelesen': 0, 'Anzeigen gültig': 0, 'Kostendeckel USD': 1, Fehler: 'TEST: Actor antwortet mit 402' },
    { Quelle: 'stellenanzeigen', Provider: 'apify', Status: 'succeeded', Gestartet: at(-60000), Beendet: at(-59998), 'Anzeigen gelesen': 10, 'Anzeigen gültig': 10, 'Kostendeckel USD': 0.3 },
  ].map((fields, i) => ({ id: id('RUN', i + 1), fields: { Testdaten: true, ...fields } }));

  // Seite „Berufsgruppen“ (#284): ein Bericht, Vorschläge in jedem Status. Alles fiktiv.
  const reports = [
    { Bericht: 'TEST Bericht ' + day(0).slice(0, 7), 'Erstellt am': at(-2000), 'Datenstand Indeed': day(-12), 'Indeed veraltet': false, Kurzfassung: 'TEST: Bau und Handwerk legen zu, Büroberufe gehen leicht zurück.\nDrei Vorschläge, davon zwei zum Aufnehmen.', 'TheirStack-Credits': 12 },
  ].map((fields, i) => ({ id: id('REPORT', i + 1), fields }));
  const proposals = [
    ['TEST Dachdecker', 'aufnehmen', 1, 'vorgeschlagen', 20, 'TEST Bau', 'TEST: Indeed +12 % zum Vormonat', 'TEST: fehlt bisher in der Liste'],
    ['TEST Elektroniker', 'aufnehmen', 1, 'vorgeschlagen', 20, 'TEST Elektro', 'TEST: 340 Anzeigen bei TheirStack', 'TEST: hohe Nachfrage'],
    ['TEST Datentypist', 'streichen', 2, 'vorgeschlagen', -2, 'TEST Büro', 'TEST: Indeed −18 %', 'TEST: kaum noch Anzeigen'],
    ['TEST Anlagenmechaniker', 'aufnehmen', 1, 'angenommen', 10, 'TEST SHK', '', ''],
    ['TEST Zahntechniker', 'aufnehmen', 2, 'umgesetzt', -20, 'TEST Zahnmedizin', '', ''],
    ['TEST Florist', 'aufnehmen', 1, 'abgelehnt', -25, 'TEST Garten', '', ''],
    ['TEST Reiseverkehr', 'aufnehmen', 2, 'verfallen', -40, 'TEST Reise', '', ''],
  ].map(([Begriff, Art, rule, Status, expires, Berufsgruppe, Kennzahlen, reason], i) => ({
    id: id('PROP', i + 1),
    fields: {
      Begriff, Art, 'Lead-Regel': [id('RULE', rule)], Status, 'Verfällt am': day(expires), Berufsgruppe, Kennzahlen, 'Begründung': reason, Datenstand: day(-12),
      ...(Status === 'vorgeschlagen' || Status === 'verfallen' ? {} : { 'Entschieden am': at(-3000 + i * 60) }),
      ...(Status === 'umgesetzt' ? { 'Umgesetzt am': at(-3000 + i * 60 + 45) } : {}), // 45 Minuten nach der Entscheidung
    },
  }));
  rules[0].fields.Suchbegriffe = 'TEST Bauleiter\nTEST Polier\nTEST Maurer';

  return {
    [T.companies]: companies, [T.proposals]: proposals, [T.reports]: reports,
    [T.config]: config, [T.packages]: [{ id: id('PKG', 1), fields: { Platzhalter: true } }], [T.leads]: leads, [T.calls]: calls, [T.offers]: offers,
    [T.payments]: payments, [T.errors]: errors, [T.campaigns]: campaigns, [T.actions]: actions, [T.rules]: rules, [T.runs]: runs,
  };
}

const data = build();

/** Einen Datensatz lesen (GET), ändern (PATCH) oder im Fehler-Log anlegen (POST), nur im Speicher. */
function record(request, send, table, recordId) {
  const find = (wanted) => (data[table] || []).find((row) => row.id === wanted);
  if (request.method === 'GET') return find(recordId) ? send(200, find(recordId)) : send(404, { error: 'NOT_FOUND' });
  let raw = '';
  request.on('data', (chunk) => { raw += chunk; });
  request.on('end', () => {
    const records = raw ? JSON.parse(raw).records || [] : [];
    if (request.method === 'POST' && table === T.errors) {
      const added = records.map(({ fields }, i) => ({ id: id('NEW', data[table].length + i + 1), fields }));
      data[table].push(...added);
      return send(200, { records: added });
    }
    if (request.method !== 'PATCH' || !records.every((row) => find(row.id))) return send(404, { error: 'NOT_FOUND' });
    for (const row of records) Object.assign(find(row.id).fields, row.fields);
    send(200, { records: records.map((row) => find(row.id)) });
  });
}

createServer((request, response) => {
  const send = (status, body) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const path = new URL(request.url, 'http://x').pathname;
  const single = /^\/v0\/[^/]+\/([^/]+)(?:\/(rec[A-Za-z0-9]{14}))?$/.exec(path);
  if (single) return FAIL ? send(FAIL, { error: { type: 'MOCK_FAILURE' } }) : record(request, send, single[1], single[2]);
  const match = /^\/v0\/[^/]+\/([^/]+)\/listRecords$/.exec(path);
  if (request.method !== 'POST' || !match) return send(404, { error: 'NOT_FOUND' });
  if (FAIL) return send(FAIL, { error: { type: 'MOCK_FAILURE' } });
  let raw = '';
  request.on('data', (chunk) => { raw += chunk; });
  request.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    let all = data[match[1]] || [];
    if (match[1] === T.errors) {
      // Nur die zwei Formeln des Dashboards sind bekannt. Jede andere scheitert laut, statt still die offenen
      // Einträge zu liefern: der Ersatz rechnet keine Formeln.
      const formula = String(body.filterByFormula || '');
      const resolved = formula.startsWith('AND({Erledigt}, ');
      if (!resolved && formula !== 'NOT({Erledigt})') {
        console.error(`${new Date().toISOString().slice(11, 19)} ${match[1]} unbekannte Formel: ${formula}`);
        return send(422, { error: { type: 'MOCK_UNKNOWN_FORMULA', message: `Der Airtable-Ersatz kennt diese Formel für das Fehler-Log nicht: ${formula}` } });
      }
      all = all.filter((record) => (record.fields.Erledigt === true) === resolved);
    }
    if (match[1] === T.proposals && body.filterByFormula !== undefined) {
      // Zahl der offenen Vorschläge für die Übersicht (#284): die einzige Formel, die das Dashboard hier schickt.
      if (body.filterByFormula !== "{Status}='vorgeschlagen'") {
        return send(422, { error: { type: 'MOCK_UNKNOWN_FORMULA', message: `Der Airtable-Ersatz kennt diese Formel für die Vorschläge nicht: ${body.filterByFormula}` } });
      }
      all = all.filter((record) => record.fields.Status === 'vorgeschlagen');
    }
    const start = Number(body.offset || 0);
    const records = all.slice(start, start + 100);
    const next = start + 100 < all.length ? String(start + 100) : undefined;
    console.log(`${new Date().toISOString().slice(11, 19)} ${match[1]} offset=${start} → ${records.length}`);
    send(200, next ? { records, offset: next } : { records });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`Mock-Airtable mit fiktiven Daten auf http://127.0.0.1:${PORT}`));
