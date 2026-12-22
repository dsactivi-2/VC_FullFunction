// Testhilfen. Alle Daten sind fiktiv: TEST-Firmen, example.com, erfundene Nummern.
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';

import { TABLES } from '../src/airtable.ts';

export const TEAM_DOMAIN = 'https://stepsales-test.cloudflareaccess.com';
export const POLICY_AUD = 'aud-test-0000000000000000';
export const ALLOWED = 'denis@example.com, Adel@Example.com';

export interface Keys {
  resolver: ReturnType<typeof createLocalJWKSet>;
  sign: (claims?: Record<string, unknown>, options?: { issuer?: string; audience?: string; expiresIn?: string }) => Promise<string>;
}

export async function makeKeys(kid = 'test-key-1'): Promise<Keys> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  return {
    resolver: createLocalJWKSet({ keys: [jwk] }),
    sign: (claims = { email: 'denis@example.com' }, options = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(options.issuer ?? TEAM_DOMAIN)
        .setAudience(options.audience ?? POLICY_AUD)
        .setIssuedAt()
        .setExpirationTime(options.expiresIn ?? '5m')
        .sign(privateKey),
  };
}

export const SECRET_MARKERS = ['+4930123456789', 'kontakt@example.com', 'APITESTKEY0001', 'absender@example.com'];
/** Inhalte, die auf keiner Seite erscheinen dürfen: Gespräch, Hinweise nur für die Agentin, Namen von Personen. */
export const CONTENT_MARKERS = ['TEST Produkt der Kampagne', 'TEST Gesprächsinhalt', 'TEST Hinweis nur für die Agentin', 'TEST Person', 'TEST Suchbegriff', 'TEST Notiz zum Vorschlag', 'TEST Kennzahlen je Sektor'];

/** Antworten des nachgestellten Airtable, je Tabelle eine Liste von Seiten. */
export function fixtures(now: Date): Record<string, { id: string; fields: Record<string, unknown> }[][]> {
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
  return {
    [TABLES.config]: [[
      ['dial_enabled', 'false'], ['test_mode', 'true'], ['timezone', 'Europe/Berlin'], ['max_parallel_calls', '2'],
      ['livekit_api_key', 'APITESTKEY0001'], ['absender_adresse', 'absender@example.com'],
    ].map(([k, v], i) => ({ id: `recCFG${i}`, fields: { Schlüssel: k, Wert: v } }))],
    // #219: kein anbietbarer Kanal = Testbetrieb (wie früher das aktive Platzhalter-Paket).
    [TABLES.channels]: [[]],
    [TABLES.leads]: [
      [
        { id: 'recTESTLEAD000001', fields: { Firma: 'TEST Musterbau GmbH', Status: 'new', Wählbar: true, Telefon: '+4930123456789', 'E-Mail': 'kontakt@example.com', Testdaten: true, Kampagne: ['recTESTKAMPAGNE1'] } },
        { id: 'recTESTLEAD000002', fields: { Firma: 'TEST Beispiel AG', Status: 'reached', Testdaten: true, 'Reserviert bis': at(8), Telefon: '+4930123456789' } },
      ],
      [
        { id: 'recTESTLEAD000003', fields: { Firma: 'TEST Gesperrt KG', Status: 'qualified', Fehlernotiz: 'Dispatch fehlgeschlagen', Testdaten: true, 'Letzter Versuch': at(-20) } },
      ],
    ],
    // Kampagne, Lead, Typ und Dauer liest nur die Seite „Kampagnen“ bzw. die Historie (#222).
    [TABLES.calls]: [[
      { id: 'recTESTCALL1', fields: { Start: at(-30), Ergebnis: 'offer_promised', Agent: 'stepsales-gemini', Testdaten: true, Kampagne: ['recTESTKAMPAGNE1'], Lead: ['recTESTLEAD000001'], Typ: 'erstgespraech', 'Dauer Sek': 184, Zusammenfassung: 'TEST Gesprächsinhalt', 'Call-ID': 'call-TESTCALL1-abc1' } },
      { id: 'recTESTCALL2', fields: { Start: at(-20), Ergebnis: 'no_answer', Agent: 'stepsales-gptlive', Testdaten: true, Lead: ['recTESTLEAD000002'], Typ: 'erstgespraech', 'Anrufer-Nummer': '+4930123456789' } },
    ]],
    // Angebot 2 und Zahlung 2 haben keinen Betrag: Die Historie zeigt dann einen Strich, nie 0 €.
    [TABLES.offers]: [[
      { id: 'recTESTOFFER1', fields: { Status: 'sent', Endpreis: 790, 'Gültig bis': '2026-12-10', Testdaten: true, Kampagne: ['recTESTKAMPAGNE1'], Lead: ['recTESTLEAD000001'] } },
      { id: 'recTESTOFFER2', fields: { Status: 'sent', Testdaten: true, Lead: ['recTESTLEAD000002'] } },
    ]],
    [TABLES.payments]: [[
      { id: 'recTESTPAY1', fields: { Status: 'pending', 'Betrag erwartet': 790, Testdaten: true, Angebot: ['recTESTOFFER1'], Lead: ['recTESTLEAD000001'] } },
      { id: 'recTESTPAY2', fields: { Status: 'paid', 'Betrag erwartet': 490, Testdaten: true, Angebot: ['recTESTOFFER2'], Lead: ['recTESTLEAD000002'] } },
    ]],
    [TABLES.campaigns]: [[
      { id: 'recTESTKAMPAGNE1', fields: { Kampagne: 'TEST Kampagne Eins', 'Kampagnen-ID': 'TEST_K1', Produkt: 'TEST Produkt der Kampagne', Status: 'Aktiv', Start: '2026-11-01', 'Priorität': 1, 'Tageslimit Anrufe': 20, Rechtsgrundlage: 'uwg7_b2b_presumed_consent_job_ad' } },
      { id: 'recTESTKAMPAGNE2', fields: { Kampagne: 'TEST Kampagne Zwei', 'Kampagnen-ID': 'TEST_K2', Status: 'Entwurf', 'Priorität': 2 } },
    ]],
    // Der Nachbau trennt hier als einzige Stelle nach Formel: offene und erledigte Einträge (mockAirtable).
    [TABLES.errors]: [[
      { id: 'recTESTERR1', fields: { Kurztext: 'TEST Dispatch-Fehler', Zeit: at(-5), Stufe: 'error', Quelle: 'n8n', Workflow: 'StepSales – Dispatcher', Meldung: 'TEST', Testdaten: true } },
      { id: 'recTESTERR2', fields: { Kurztext: 'TEST erledigter Fehler', Zeit: at(-600), Stufe: 'critical', Quelle: 'agent', Workflow: 'stepsales-gptlive', Meldung: 'TEST', 'Alert gesendet': true, Erledigt: true, 'Erledigt von': 'TEST Person', Testdaten: true } },
    ]],
    [TABLES.actions]: [[
      { id: 'recTESTAKTION001', fields: { Aktion: 'TEST Aktion', Kampagne: ['recTESTKAMPAGNE1'], Aktiv: true, Prozent: 10, Art: 'verhandlungsrabatt_bis', 'Gilt für': 'kampagne', 'Gültig von': '2026-11-15', 'Gültig bis': '2026-12-31', 'Info für die Agentin': 'TEST Hinweis nur für die Agentin' } },
    ]],
    [TABLES.rules]: [[
      { id: 'recTESTREGEL0001', fields: { Regel: 'TEST Regel', Kampagne: ['recTESTKAMPAGNE1'], Aktiv: true, 'Scraping aktiv': true, Lieferant: 'theirstack', Quellen: ['indeed', 'stepstone'], 'Anzeige Alter bis Tage': 7, 'Limit Anzeigen je Lauf': 134, Zeitplan: 'manuell', Suchbegriffe: 'TEST Suchbegriff' } },
    ]],
    // Seite „Berufsgruppen“ (#284). „Entschieden von“ und „Notiz“ liest das Dashboard nicht.
    [TABLES.reports]: [[
      { id: 'recTESTBERICHT01', fields: { Bericht: 'TEST Bericht 2026-12', 'Erstellt am': at(-600), 'Datenstand Indeed': '2026-11-28', 'Indeed veraltet': false, Kurzfassung: 'TEST Kurzfassung\nzweite Zeile', 'TheirStack-Credits': 12, 'Kennzahlen je Sektor': 'TEST Kennzahlen je Sektor' } },
      { id: 'recTESTBERICHT02', fields: { Bericht: 'TEST Bericht 2026-11', 'Erstellt am': at(-50000), 'Datenstand Indeed': '2026-10-30', 'Indeed veraltet': true, Kurzfassung: 'TEST alter Bericht' } },
    ]],
    [TABLES.proposals]: [[
      { id: 'recTESTVORSCHL01', fields: { Vorschlag: 'TEST 1', Begriff: 'TEST Vorschlag Dachdecker', Art: 'aufnehmen', 'Lead-Regel': ['recTESTREGEL0001'], Berufsgruppe: 'TEST Bau', Begründung: 'TEST Begründung', Kennzahlen: 'TEST +12 %', Datenstand: '2026-11-28', Status: 'vorgeschlagen', 'Verfällt am': '2026-12-31', Notiz: 'TEST Notiz zum Vorschlag' } },
      { id: 'recTESTVORSCHL02', fields: { Vorschlag: 'TEST 2', Begriff: 'TEST Vorschlag Alt', Art: 'streichen', 'Lead-Regel': ['recTESTREGEL0001'], Status: 'vorgeschlagen', 'Verfällt am': '2026-11-15' } },
      { id: 'recTESTVORSCHL03', fields: { Vorschlag: 'TEST 3', Begriff: 'TEST Vorschlag Umgesetzt', Art: 'aufnehmen', 'Lead-Regel': ['recTESTREGEL0001'], Status: 'umgesetzt', 'Entschieden am': at(-3000), 'Umgesetzt am': at(-2900), 'Entschieden von': 'TEST Person' } },
      { id: 'recTESTVORSCHL04', fields: { Vorschlag: 'TEST 4', Begriff: 'TEST Vorschlag Abgelehnt', Art: 'aufnehmen', Status: 'abgelehnt', 'Entschieden am': at(-100) } },
    ]],
    [TABLES.runs]: [[
      { id: 'recTESTLAUF00001', fields: { Quelle: 'indeed', Provider: 'theirstack', Status: 'succeeded', Gestartet: at(-120), Beendet: at(-118), 'Anzeigen vorhanden': 300, 'Anzeigen gelesen': 134, 'Anzeigen gültig': 90, 'Credits geplant': 134, 'Credits verbraucht': 134, Topf: 'TEST Topf', Kampagne: ['recTESTKAMPAGNE1'], Testdaten: true } },
      { id: 'recTESTLAUF00002', fields: { Quelle: 'stepstone', Provider: 'apify', Status: 'failed', Gestartet: at(-240), 'Anzeigen gelesen': 0, 'Anzeigen gültig': 0, 'Kostendeckel USD': 1, Fehler: 'TEST Fehler im Lauf', Testdaten: true } },
    ]],
  };
}

export interface MockAirtable {
  fetchImpl: typeof fetch;
  calls: { table: string; body: Record<string, unknown>; authorization: string | null; method: string }[];
  /** Wenn gesetzt, antwortet jede Anfrage mit diesem Status. */
  failWith: number | null;
}

type Fixtures = ReturnType<typeof fixtures>;

/** `adjust` ändert die Antworten vor dem Start, zum Beispiel für eine Tabelle mit vielen Seiten. */
export function mockAirtable(now: Date, adjust?: (data: Fixtures) => void): MockAirtable {
  const data = fixtures(now);
  adjust?.(data);
  const mock: MockAirtable = {
    calls: [],
    failWith: null,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const table = url.pathname.split('/')[3];
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      mock.calls.push({ table, body, authorization: new Headers(init?.headers).get('authorization'), method: init?.method ?? 'GET' });
      if (mock.failWith) {
        return new Response(JSON.stringify({ error: { type: 'MODEL_ERROR' } }), { status: mock.failWith });
      }
      let pages = data[table] ?? [[]];
      if (table === TABLES.errors) {
        const formula = String(body.filterByFormula ?? '');
        const resolved = formula.startsWith('AND({Erledigt}, ');
        // Unbekannte Formel: laut scheitern, statt still die offenen Einträge zu liefern.
        if (!resolved && formula !== 'NOT({Erledigt})') throw new Error(`Nachbau kennt die Formel für das Fehler-Log nicht: ${formula}`);
        pages = pages.map((page) => page.filter((record) => (record.fields.Erledigt === true) === resolved));
      }
      // Zweite Stelle, an der der Nachbau die Formel beachtet: nur Kampagnen, die gewählt werden können.
      if (table === TABLES.campaigns && String(body.filterByFormula ?? '').includes("{Status}='Aktiv'")) {
        pages = [pages.flat().filter((record) => record.fields.Status === 'Aktiv' || record.fields.Status === 'Test')];
      }
      // Dritte Stelle: die offenen Vorschläge für die Übersicht (#284). Jede andere Formel scheitert laut.
      if (table === TABLES.proposals && body.filterByFormula !== undefined) {
        if (body.filterByFormula !== "{Status}='vorgeschlagen'") throw new Error(`Nachbau kennt die Formel für die Vorschläge nicht: ${String(body.filterByFormula)}`);
        pages = pages.map((page) => page.filter((record) => record.fields.Status === 'vorgeschlagen'));
      }
      const index = body.offset ? Number(body.offset) : 0;
      const next = index + 1 < pages.length ? String(index + 1) : undefined;
      return new Response(JSON.stringify({ records: pages[index] ?? [], ...(next ? { offset: next } : {}) }), { status: 200 });
    }) as typeof fetch,
  };
  return mock;
}

export function makeEnv(over: Record<string, unknown> = {}): { env: any; assetRequests: string[] } {
  const assetRequests: string[] = [];
  const env = {
    ASSETS: {
      fetch: async (request: Request) => {
        assetRequests.push(new URL(request.url).pathname);
        return new Response('<!doctype html><title>TEST</title>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      },
    },
    AIRTABLE_BASE_ID: 'appTESTBASE0000000',
    AIRTABLE_API_URL: 'https://airtable.test',
    CACHE_TTL_SECONDS: '60',
    DEV_NO_AUTH: 'false',
    AIRTABLE_TOKEN: 'test-token-kein-echter',
    TEAM_DOMAIN,
    POLICY_AUD,
    ALLOWED_EMAILS: ALLOWED,
    ...over,
  };
  return { env, assetRequests };
}
