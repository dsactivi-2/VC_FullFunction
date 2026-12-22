// Voice Control (#221): fünf Schalter mit Nachfrage und Protokoll (der fünfte, Hormon-Modul, seit #360).
// Seit #510 kann der Wählbetrieb auch eingeschaltet werden (Entscheidung Denis 2026-12-17); ein gleichzeitiges
// Ausschalten gewinnt immer: siehe Abschnitt „Einschalten“ unten.
//
// Schreibt mit einem eigenen Token (AIRTABLE_WRITE_TOKEN), getrennt vom Lese-Token.
// Nötige Rechte: data.records:read und data.records:write, nur für die Base StepSales.
// Jede Änderung wird im Fehler-Log protokolliert (Stufe info, Erledigt = an): wer, wann, was, alt, neu.
// Reihenfolge seit #364: zuerst der Eintrag, dann die Änderung. Ohne Eintrag wird nichts geschrieben,
// eine Rücknahme gibt es nicht mehr. Scheitert danach die Änderung, sagt ein zweiter Eintrag „nicht ausgeführt“.
// Ausnahme: Ausschalten des Wählbetriebs schreibt zuerst den Wert und dann den Eintrag (Kill-Switch wartet nicht).
//
// Fail-closed: Was nicht eindeutig geprüft werden kann, wird nicht geschrieben.
// Das Einschalten des Wählbetriebs setzt nur Config.dial_enabled; ob gewählt wird,
// entscheidet weiterhin der Dispatcher mit allen Prüfungen (Anrufzeiten, test_mode,
// Kampagnen, Reservierung, ADR-0020).

import { TABLES } from './airtable.ts';

export const LEAD_RULES_TABLE = 'tblVCDEMO00000010';
const RECORD_ID = /^rec[A-Za-z0-9]{14}$/;
const REQUEST_TIMEOUT_MS = 10_000;
/** Obergrenze im Code, wie im Dispatcher: nie mehr als 20 Leitungen. */
export const HARD_LIMIT_MAX = 20;
const HARD_LIMIT_DEFAULT = 3;

/** Wirksame Obergrenze: Config-Wert (auch 0), ohne gültigen Wert 3, nie über 20. Gleich für Anzeige und Schreiben. */
export function hardLimitOf(value: string | null | undefined): number {
  const v = (value ?? '').trim();
  return Math.min(/^\d+$/.test(v) ? Number(v) : HARD_LIMIT_DEFAULT, HARD_LIMIT_MAX);
}

export type ControlRequest =
  | { action: 'dial_enabled'; value: boolean }
  | { action: 'max_parallel_calls'; value: number }
  | { action: 'campaign_status'; id: string; value: 'Aktiv' | 'Pausiert' }
  | { action: 'scraping'; id: string; value: boolean }
  | { action: 'hormones_enabled'; value: boolean };

/**
 * #288: Lead in Prüfung freigeben oder ablehnen; ausgeführt in review.ts. `seen` ist, was die Person beim Klick sah:
 * Hat sich davon etwas geändert, gilt eine Freigabe nicht.
 */
export interface ReviewRequest {
  action: 'review';
  id: string;
  value: 'freigegeben' | 'abgelehnt';
  seen: { reasons: string[]; checkedAt: string | null };
}

const SEEN_REASONS_MAX = 50;
function parseSeen(value: unknown): ReviewRequest['seen'] | null {
  if (!value || typeof value !== 'object') return null;
  const { reasons, checkedAt } = value as Record<string, unknown>;
  if (!Array.isArray(reasons) || reasons.length > SEEN_REASONS_MAX || !reasons.every((r) => typeof r === 'string')) return null;
  if (checkedAt !== null && (typeof checkedAt !== 'string' || !Number.isFinite(Date.parse(checkedAt)))) return null;
  return { reasons: reasons as string[], checkedAt };
}

export type ControlResult =
  | { ok: true; changed: boolean; action: string; old: unknown; new: unknown; logged: boolean }
  | { ok: false; status: number; code: string };

export interface ControlEnv {
  AIRTABLE_WRITE_TOKEN?: string;
  AIRTABLE_BASE_ID?: string;
  AIRTABLE_API_URL?: string;
}

export const fail = (status: number, code: string): ControlResult => ({ ok: false, status, code });

/** Prüft den Rumpf. Ohne confirm = true wird nichts geschrieben: die Oberfläche fragt vorher nach. */
export function parseControl(body: unknown): ControlRequest | ReviewRequest | string {
  if (!body || typeof body !== 'object') return 'bad_body';
  const b = body as Record<string, unknown>;
  if (b.confirm !== true) return 'confirm_missing';
  switch (b.action) {
    case 'dial_enabled':
      // #510 (Entscheidung Denis 2026-12-17): ein- und ausschalten. Früher nur ausschalten (Adel, 2026-12-10), damit
      // das Dashboard ein gleichzeitiges Ausschalten nie aufhebt; das sichert jetzt die Prüfung nach dem Einschalten.
      return typeof b.value === 'boolean' ? { action: 'dial_enabled', value: b.value } : 'bad_value';
    case 'max_parallel_calls':
      return Number.isInteger(b.value) && (b.value as number) >= 0 && (b.value as number) <= HARD_LIMIT_MAX
        ? { action: 'max_parallel_calls', value: b.value as number }
        : 'bad_value';
    case 'campaign_status':
      if (typeof b.id !== 'string' || !RECORD_ID.test(b.id)) return 'bad_id';
      return b.value === 'Aktiv' || b.value === 'Pausiert' ? { action: 'campaign_status', id: b.id, value: b.value } : 'bad_value';
    case 'scraping':
      if (typeof b.id !== 'string' || !RECORD_ID.test(b.id)) return 'bad_id';
      return typeof b.value === 'boolean' ? { action: 'scraping', id: b.id, value: b.value } : 'bad_value';
    case 'hormones_enabled':
      // #360: Hormon-Modul der Agentin an oder aus; wirkt ab dem nächsten Anruf
      return typeof b.value === 'boolean' ? { action: 'hormones_enabled', value: b.value } : 'bad_value';
    case 'review': {
      if (typeof b.id !== 'string' || !RECORD_ID.test(b.id)) return 'bad_id';
      if (b.value !== 'freigegeben' && b.value !== 'abgelehnt') return 'bad_value';
      const seen = parseSeen(b.seen);
      return seen ? { action: 'review', id: b.id, value: b.value, seen } : 'bad_seen';
    }
    default:
      return 'bad_action';
  }
}

export type Rec = { id: string; fields: Record<string, unknown> };

export class WriteError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Airtable ${status}`);
    this.status = status;
  }
}

/** Höchstens so viele Seiten (je 100 Zeilen) liest configRows für die gesuchten Schlüssel. */
const CONFIG_MAX_PAGES = 10;

/** `pace` wartet vor jeder Anfrage, zum Beispiel auf den gemeinsamen Takt; die Schalter schreiben ohne Warten. */
export function writer(env: ControlEnv, doFetch: typeof fetch, pace?: () => Promise<void>) {
  const base = `${env.AIRTABLE_API_URL}/v0/${env.AIRTABLE_BASE_ID}`;
  const call = async (path: string, method: string, body?: unknown): Promise<any> => {
    await pace?.();
    let response: Response;
    try {
      response = await doFetch(`${base}/${path}`, {
        method,
        headers: { Authorization: `Bearer ${env.AIRTABLE_WRITE_TOKEN}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new WriteError(0);
    }
    if (!response.ok) throw new WriteError(response.status);
    try {
      return await response.json();
    } catch {
      throw new WriteError(0);
    }
  };
  return {
    async configRows(keys: string[], extra: string[] = []): Promise<Rec[]> {
      const formula = `OR(${keys.map((k) => `{Schlüssel}='${k}'`).join(',')})`;
      // Alle Seiten lesen: Der Kill-Switch muss jede Zeile eines doppelten Schlüssels sehen, auch nach der 100.
      // Mehr als CONFIG_MAX_PAGES Seiten gelten als Fehler, damit nie ein Teil als „alles“ durchgeht.
      const rows: Rec[] = [];
      let offset: string | undefined;
      for (let page = 0; page < CONFIG_MAX_PAGES; page += 1) {
        const body = await call(`${TABLES.config}/listRecords`, 'POST', { fields: ['Schlüssel', 'Wert', ...extra], filterByFormula: formula, pageSize: 100, ...(offset ? { offset } : {}) });
        rows.push(...(body.records ?? []));
        offset = typeof body.offset === 'string' && body.offset ? body.offset : undefined;
        if (!offset) return rows;
      }
      throw new WriteError(-1);
    },
    /** #510: Einträge im Fehler-Log, die den Wählbetrieb seit `since` ausschalten (Voice Control). */
    async dialOffSince(since: string): Promise<Rec[]> {
      const formula = `AND(IS_AFTER({Zeit}, '${since}'), FIND('Config.dial_enabled', {Kurztext}), FIND('→ false', {Kurztext}))`;
      const body = await call(`${TABLES.errors}/listRecords`, 'POST', { fields: ['Kurztext', 'Zeit'], filterByFormula: formula, pageSize: 10 });
      return body.records ?? [];
    },
    async get(table: string, id: string): Promise<Rec> {
      return call(`${table}/${id}`, 'GET');
    },
    /** Gibt den Datensatz zurück, wie Airtable ihn danach gespeichert hat; null, wenn die Antwort ihn nicht nennt. */
    async patch(table: string, id: string, fields: Record<string, unknown>): Promise<Rec | null> {
      const body = await call(table, 'PATCH', { records: [{ id, fields }] });
      const rec = body?.records?.[0];
      return rec?.id === id && rec.fields ? rec : null;
    },
    /** Mehrere Datensätze in einem Aufruf (höchstens 10, Grenze von Airtable). */
    async patchMany(table: string, records: { id: string; fields: Record<string, unknown> }[]): Promise<void> {
      await call(table, 'PATCH', { records });
    },
    async log(fields: Record<string, unknown>): Promise<void> {
      await call(TABLES.errors, 'POST', { records: [{ fields }] });
    },
  };
}

/** Alle Zeilen eines Schlüssels. Der Dispatcher nimmt bei doppeltem Schlüssel die letzte gelesene Zeile. */
const configRowsOf = (rows: Rec[], key: string): Rec[] => rows.filter((r) => r.fields['Schlüssel'] === key);
const rowValue = (r: Rec): string => (typeof r.fields['Wert'] === 'string' ? (r.fields['Wert'] as string).trim() : '');

const configValue = (rows: Rec[], key: string): { id: string; value: string } | null => {
  const matches = rows.filter((r) => r.fields['Schlüssel'] === key);
  // Doppelte Schlüssel sind nicht eindeutig: nicht schreiben.
  if (matches.length !== 1) return null;
  const v = matches[0].fields['Wert'];
  return { id: matches[0].id, value: typeof v === 'string' ? v.trim() : '' };
};

export const errorCode = (status: number): ControlResult => {
  if (status === 404) return fail(404, 'record_not_found');
  return fail(502, status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate_limit' : 'airtable_error');
};

/** #510: Wartezeit vor der Prüfung nach dem Einschalten, damit ein Ausschalten mit spätem Protokoll noch gefunden wird. */
export const DIAL_ON_CHECK_DELAY_MS = 3_000;

export async function runControl(req: ControlRequest, env: ControlEnv, viewer: string, now: Date, doFetch: typeof fetch, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<ControlResult> {
  // #510: Stand vor dem Einschalten (Beschreibung schreibt der Fehler-Stopp bei jedem automatischen Stopp).
  let dialBefore: { id: string; desc: string } | null = null;
  if (!env.AIRTABLE_WRITE_TOKEN || !env.AIRTABLE_BASE_ID || !env.AIRTABLE_API_URL) return fail(503, 'not_configured');
  const w = writer(env, doFetch);
  let table: string;
  let id: string;
  let fields: Record<string, unknown>;
  let oldValue: unknown;
  let label: string;
  try {
    if (req.action === 'dial_enabled' || req.action === 'max_parallel_calls') {
      // #510: Beschreibung im selben Lesen wie der Wert, damit ein Fehler-Stopp danach sicher als Änderung gilt.
      const rows = await w.configRows(['dial_enabled', 'max_parallel_calls', 'max_parallel_hard_limit'], ['Beschreibung']);
      // #524 (G14): Der Kill-Switch greift auch, wenn dial_enabled doppelt in Config steht. Vorher antwortete er dann
      // mit 409 und schrieb nichts. Ausschalten setzt jede Zeile des Schlüssels auf false.
      if (req.action === 'dial_enabled' && req.value === false) {
        const all = configRowsOf(rows, 'dial_enabled');
        if (all.length > 1) return dialOffAll(w, all, viewer, now);
      }
      const row = configValue(rows, req.action);
      if (!row) return fail(409, configRowsOf(rows, req.action).length > 1 ? 'config_key_duplicate' : 'config_key_missing');
      table = TABLES.config;
      id = row.id;
      label = `Config.${req.action}`;
      if (req.action === 'dial_enabled') {
        oldValue = row.value === 'true';
        fields = { Wert: String(req.value) };
        // Ausschalten wird immer geschrieben, auch wenn schon aus: der Kill-Switch soll sicher greifen.
        // Einschalten nur, wenn noch nicht an (#510).
        if (req.value === true && row.value === 'true') return { ok: true, changed: false, action: req.action, old: true, new: true, logged: false };
        if (req.value === true) {
          const rec = rows.find((r) => r.id === row.id);
          dialBefore = { id: row.id, desc: String(rec?.fields['Beschreibung'] ?? '') };
        }
      } else {
        // Die Grenze muss eindeutig sein: fehlt der Schlüssel, steht er doppelt oder ist er keine Zahl, wird nicht geschrieben.
        const hard = configValue(rows, 'max_parallel_hard_limit');
        if (!hard || !/^\d+$/.test(hard.value)) return fail(409, 'hard_limit_unclear');
        const limit = hardLimitOf(hard.value);
        if (req.value > limit) return fail(422, 'over_hard_limit');
        oldValue = /^\d+$/.test(row.value) ? Number(row.value) : row.value;
        fields = { Wert: String(req.value) };
        if (oldValue === req.value) return { ok: true, changed: false, action: req.action, old: oldValue, new: req.value, logged: false };
      }
    } else if (req.action === 'hormones_enabled') {
      // Fail-closed: Der Schlüssel muss in Airtable genau einmal stehen; anlegen bleibt Handarbeit in Airtable.
      const row = configValue(await w.configRows([req.action]), req.action);
      if (!row) return fail(409, 'config_key_missing');
      table = TABLES.config;
      id = row.id;
      label = `Config.${req.action}`;
      // Protokoll zeigt den echten alten Wert: 'true'/'false' als Boolean, sonst den Text (Graphify-Fund zu #363)
      oldValue = row.value === 'true' ? true : row.value === 'false' ? false : row.value;
      fields = { Wert: String(req.value) };
      // Unverändert nur bei genau demselben Text; '1', 'ja' oder leer wird auf 'true'/'false' gestellt (Graphify-Fund zu #363).
      if (row.value === String(req.value)) return { ok: true, changed: false, action: req.action, old: oldValue, new: req.value, logged: false };
    } else if (req.action === 'campaign_status') {
      table = TABLES.campaigns;
      id = req.id;
      const rec = await w.get(table, id);
      oldValue = rec.fields['Status'] ?? '';
      label = `Kampagnen.Status (${String(rec.fields['Kampagnen-ID'] ?? rec.fields['Kampagne'] ?? id)})`;
      if (oldValue === req.value) return { ok: true, changed: false, action: req.action, old: oldValue, new: req.value, logged: false };
      // Nur pausieren und fortsetzen; Entwurf, Test und Beendet bleiben in Airtable.
      const allowed = (oldValue === 'Aktiv' && req.value === 'Pausiert') || (oldValue === 'Pausiert' && req.value === 'Aktiv');
      if (!allowed) return fail(409, 'status_transition_not_allowed');
      fields = { Status: req.value };
    } else {
      table = LEAD_RULES_TABLE;
      id = req.id;
      const rec = await w.get(table, id);
      oldValue = rec.fields['Scraping aktiv'] === true;
      label = `Lead-Regeln.Scraping aktiv (${String(rec.fields['Regel'] ?? id)})`;
      if (oldValue === req.value) return { ok: true, changed: false, action: req.action, old: oldValue, new: req.value, logged: false };
      if (req.value && rec.fields['Aktiv'] !== true) return fail(409, 'rule_inactive');
      fields = { 'Scraping aktiv': req.value };
    }
  } catch (error) {
    return errorCode(error instanceof WriteError ? error.status : -1);
  }

  const newValue = req.value;
  const stamp = now.toISOString();
  const entry = (kurz: string, extra: Record<string, unknown> = {}) => ({
    Kurztext: kurz.slice(0, 250),
    Zeit: stamp,
    Stufe: 'info',
    Workflow: 'Voice Control (Dashboard)',
    Meldung: JSON.stringify({ wer: viewer, wann: stamp, was: label, alt: oldValue, neu: newValue, ...extra }),
    Erledigt: true,
    'Erledigt von': 'Voice Control',
  });
  const change = `${label} ${JSON.stringify(oldValue)} → ${JSON.stringify(newValue)}`;

  /** Schreibt den Wert. failed = Fehler; unclear = Zeitüberschreitung, und der Stand ließ sich nicht neu lesen. */
  const write = async (): Promise<{ failed: WriteError | null; unclear: boolean }> => {
    try {
      await w.patch(table, id, fields);
      return { failed: null, unclear: false };
    } catch (error) {
      const failed = error instanceof WriteError ? error : new WriteError(-1);
      if (failed.status !== 0) return { failed, unclear: false };
      // Zeitüberschreitung oder Netzfehler: die Änderung kann trotzdem angekommen sein. Neu lesen und danach entscheiden.
      try {
        const want = Object.values(fields)[0];
        const current = table === TABLES.config
          ? configValue(await w.configRows([req.action]), req.action)?.value
          : (await w.get(table, id)).fields[Object.keys(fields)[0]];
        // Airtable lässt ein Häkchen-Feld ohne Haken in der Antwort weg: fehlt es, gilt false.
        const arrived = typeof want === 'boolean' ? (current === true) === want : current === want;
        return { failed: arrived ? null : failed, unclear: false };
      } catch {
        return { failed, unclear: true };
      }
    }
  };
  const done = (logged: boolean): ControlResult => ({ ok: true, changed: true, action: req.action, old: oldValue, new: newValue, logged });

  /** Antwort nach einem gescheiterten Schreiben. */
  const failedResult = (failed: WriteError, unclear: boolean): ControlResult => (unclear ? fail(502, 'change_unclear') : errorCode(failed.status));
  /** Eintrag, der sagt, dass die Änderung nicht (sicher) steht. unclear = Zeitüberschreitung ohne lesbaren Stand. */
  const notDone = (unclear: boolean, grund: string) => entry(`Voice Control: ${unclear ? 'Ausführung unklar' : 'nicht ausgeführt'}: ${change}`, {
    ausgefuehrt: unclear ? null : false,
    grund,
  });
  const codeOf = (r: ControlResult): string => (r.ok ? '' : r.code);

  // Ausnahme Kill-Switch: Ausschalten des Wählbetriebs wird zuerst geschrieben und wartet nie auf das Fehler-Log.
  // Es gab dort nie eine Rücknahme; fehlt der Eintrag, bleibt der sichere Zustand stehen.
  if (req.action === 'dial_enabled' && req.value === false) {
    const { failed, unclear } = await write();
    if (failed) {
      const result = failedResult(failed, unclear);
      // Der Kill-Switch hat nicht (sicher) gegriffen: das soll im Fehler-Log stehen. Scheitert der Eintrag, bleibt der Fehlercode.
      try {
        await w.log(notDone(unclear, codeOf(result)));
      } catch {
        // nichts weiter: die Antwort nennt den Fehler schon
      }
      return result;
    }
    try {
      await w.log(entry(`Voice Control: ${change}`));
    } catch {
      return done(false);
    }
    return done(true);
  }

  // #364: erst protokollieren, dann schreiben. Ohne Eintrag wird nichts geschrieben; so gibt es keine Rücknahme,
  // die den gleichen Wert einer anderen Person zurücksetzen könnte.
  try {
    await w.log(entry(`Voice Control: ${change}`));
  } catch (error) {
    // Zeitüberschreitung oder Netzfehler: Der Eintrag kann trotzdem angekommen sein. Dann stünde eine Änderung im
    // Fehler-Log, die es nicht gibt. Ein zweiter Eintrag stellt das richtig; mehr als ein Versuch ist nicht möglich.
    if (error instanceof WriteError && error.status === 0) {
      try {
        await w.log(notDone(false, 'log_failed_not_changed'));
      } catch {
        // nichts weiter: die Antwort nennt den Fehler schon
      }
    }
    return fail(502, 'log_failed_not_changed');
  }
  const { failed, unclear } = await write();
  if (!failed) {
    if (dialBefore) {
      await sleep(DIAL_ON_CHECK_DELAY_MS);
      return checkDialOn(w, dialBefore, stamp, entry, change);
    }
    return done(true);
  }

  const result = failedResult(failed, unclear);
  // #510: Einschalten mit unklarem Ausgang (Zeitüberschreitung, Stand nicht lesbar): die Prüfung auf ein
  // gleichzeitiges Ausschalten ist nicht möglich, also sicherheitshalber wieder aus (fail-closed).
  if (unclear && dialBefore) {
    try {
      await w.patch(TABLES.config, dialBefore.id, { Wert: 'false' });
    } catch {
      // Die Antwort change_unclear fordert ohnehin zur Prüfung auf.
    }
  }
  try {
    // Der erste Eintrag nennt eine Änderung, die nicht (sicher) steht: ein zweiter Eintrag stellt das richtig.
    await w.log(notDone(unclear, codeOf(result)));
  } catch {
    // Auch der zweite Eintrag fehlt: Im Fehler-Log steht eine Änderung, die es (bei unklar: vielleicht) nicht gibt.
    return unclear ? result : fail(502, 'not_changed_log_stale');
  }
  return result;
}

/**
 * #524 (G14) Ausschalten bei doppeltem Schlüssel dial_enabled: jede Zeile wird auf false gesetzt, in einem Aufruf
 * (Airtable schreibt bis zu 10 Datensätze je Aufruf ganz oder gar nicht). Wie beim einfachen Ausschalten: erst
 * schreiben, dann protokollieren. Der Eintrag nennt die doppelten Zeilen, damit jemand sie in Airtable aufräumt.
 */
async function dialOffAll(w: ReturnType<typeof writer>, rows: Rec[], viewer: string, now: Date): Promise<ControlResult> {
  const stamp = now.toISOString();
  const old = rows.map(rowValue);
  // Wie der Dispatcher: bei doppeltem Schlüssel gilt die letzte gelesene Zeile.
  const oldValue = old[old.length - 1] === 'true';
  const entry = (kurz: string, extra: Record<string, unknown> = {}) => ({
    Kurztext: kurz.slice(0, 250),
    Zeit: stamp,
    Stufe: 'info',
    Workflow: 'Voice Control (Dashboard)',
    Meldung: JSON.stringify({ wer: viewer, wann: stamp, was: 'Config.dial_enabled', alt: old, neu: false, zeilen: rows.length, ...extra }),
    Erledigt: true,
    'Erledigt von': 'Voice Control',
  });
  // Der Kurztext enthält „Config.dial_enabled“ und „→ false“: so findet ihn die Prüfung nach einem Einschalten (dialOffSince).
  const change = `Config.dial_enabled ${JSON.stringify(oldValue)} → false (Schlüssel steht ${rows.length}-mal in Config, alle Zeilen ausgeschaltet)`;
  // Zwei Runden: schreiben, neu lesen, und was dann noch nicht aus ist, ein zweites Mal schreiben. Das Lesen danach
  // ist die Prüfung: Erfolg heißt, dass jede Zeile des Schlüssels auf false steht, auch eine, die erst nach dem
  // ersten Lesen dazukam. In jeder Runde die letzte Zeile zuerst (sie gilt im Dispatcher); scheitert ein Aufruf,
  // laufen die übrigen trotzdem (über 10 Zeilen braucht es mehrere). Gemeldet wird der erste Fehler; eine
  // Zeitüberschreitung in irgendeinem Aufruf zählt aber für alle: dann ist der Ausgang offen.
  const before = new Map(rows.map((r) => [r.id, rowValue(r)]));
  let current = rows;
  let firstError: WriteError | null = null;
  let timedOut = false;
  let written = 0;
  let switchedOff = false;
  let verified = false;
  let arrived = false;
  for (let round = 0; round < 2 && !arrived; round += 1) {
    const todo = (round === 0 ? [...current] : current.filter((r) => rowValue(r) !== 'false')).reverse();
    for (let i = 0; i < todo.length; i += 10) {
      try {
        const batch = todo.slice(i, i + 10);
        await w.patchMany(TABLES.config, batch.map((r) => ({ id: r.id, fields: { Wert: 'false' } })));
        written += 1;
        // Hat dieser Aufruf eine Zeile ausgeschaltet, die vorher nicht aus war? Nur das ist eine Änderung.
        if (batch.some((r) => rowValue(r) !== 'false')) switchedOff = true;
      } catch (error) {
        const writeError = error instanceof WriteError ? error : new WriteError(-1);
        firstError ??= writeError;
        if (writeError.status === 0) timedOut = true;
      }
    }
    try {
      current = configRowsOf(await w.configRows(['dial_enabled']), 'dial_enabled');
      verified = true;
      arrived = current.length > 0 && current.every((r) => rowValue(r) === 'false');
    } catch {
      // Stand nicht lesbar: es bleibt bei dem, was die Aufrufe gemeldet haben
      verified = false;
      break;
    }
  }
  // Nicht lesbar, aber jeder Aufruf wurde angenommen: das Ausschalten gilt als ausgeführt.
  if (!verified && !firstError) arrived = true;
  if (!arrived) {
    // Nach einer Zeitüberschreitung kann der Aufruf noch ankommen; stehen ohne jeden Fehler noch Zeilen auf an,
    // schreibt gerade jemand anderes; und ist der Stand nach einem angenommenen Aufruf nicht lesbar, kann die
    // zweite Runde den Rest schon ausgeschaltet haben: alles das ist „unklar“ und nicht „nicht ausgeführt“.
    const unclear = timedOut || !firstError || (!verified && written > 0);
    // Ein Teil der Zeilen ist aus: ein Aufruf kam durch oder das Lesen zeigt frisch ausgeschaltete Zeilen.
    // Nach Record-ID vergleichen, nicht nach Position: Airtable sichert keine Reihenfolge über zwei Abfragen zu.
    // Ein angenommener Aufruf über Zeilen, die schon aus waren, ändert nichts und zählt nicht. Einer, der eine
    // Zeile ausgeschaltet hat, zählt auch dann, wenn jemand sie vor dem Lesen wieder eingeschaltet hat: das
    // Ausschalten gab es, und der Eintrag muss es zeigen.
    const partial = switchedOff
      || (verified && current.some((r) => rowValue(r) === 'false' && before.has(r.id) && before.get(r.id) !== 'false'));
    // Die Antwort nennt den Teilstand eigens (change_partial): Die Karte sagt dann „nur zum Teil ausgeschaltet,
    // noch einmal drücken“, statt wie bei einem gewöhnlichen Fehler „nicht gespeichert“.
    const result = unclear || !firstError ? fail(502, 'change_unclear') : partial ? fail(502, 'change_partial') : errorCode(firstError.status);
    const outcome = unclear ? 'Ausführung unklar' : partial ? 'nur zum Teil ausgeführt' : 'nicht ausgeführt';
    try {
      // Wurde nachweislich nichts geschrieben, steht kein „→ false“ im Kurztext: dialOffSince sucht genau das und
      // nähme sonst ein späteres Einschalten wegen eines Ausschaltens zurück, das es nicht gab. Beim Teilstand und
      // bei „unklar“ bleibt der Text: dort kann eine Zeile aus sein, und die Prüfung soll das sehen.
      const what = unclear || partial ? change : `Ausschalten von Config.dial_enabled (Schlüssel steht ${rows.length}-mal in Config, keine Zeile geändert)`;
      await w.log(entry(`Voice Control: ${outcome}: ${what}`, { ausgefuehrt: unclear ? null : partial ? 'teilweise' : false, grund: result.ok ? '' : result.code }));
    } catch {
      // nichts weiter: die Antwort nennt den Fehler schon
    }
    return result;
  }
  let logged = true;
  try {
    await w.log(entry(`Voice Control: ${change}`));
  } catch {
    logged = false;
  }
  return { ok: true, changed: true, action: 'dial_enabled', old: oldValue, new: false, logged };
}

/**
 * #510 Einschalten des Wählbetriebs: Airtable kennt kein bedingtes Schreiben. Hat zwischen dem Lesen und dem
 * Schreiben jemand ausgeschaltet (Voice Control: Eintrag im Fehler-Log; Fehler-Stopp: neue Beschreibung) oder steht
 * der Wert danach nicht auf true, wird sofort wieder ausgeschaltet. Das Ausschalten gewinnt immer.
 */
async function checkDialOn(
  w: ReturnType<typeof writer>,
  before: { id: string; desc: string },
  stamp: string,
  entry: (kurz: string, extra?: Record<string, unknown>) => Record<string, unknown>,
  change: string,
): Promise<ControlResult> {
  // Fenster eine Minute vor dem eigenen Zeitstempel: Uhren von Dashboard und Airtable laufen nicht exakt gleich.
  const since = new Date(Date.parse(stamp) - 60_000).toISOString();
  let conflict: string | null = null;
  try {
    const rows = await w.configRows(['dial_enabled'], ['Beschreibung']);
    const row = rows.find((r) => r.id === before.id);
    const value = typeof row?.fields['Wert'] === 'string' ? (row.fields['Wert'] as string).trim() : '';
    if (value !== 'true') conflict = 'value_changed';
    else if (String(row?.fields['Beschreibung'] ?? '') !== before.desc) conflict = 'fehler_stopp';
    else if ((await w.dialOffSince(since)).length > 0) conflict = 'switched_off';
  } catch {
    conflict = 'check_failed';
  }
  if (!conflict) return { ok: true, changed: true, action: 'dial_enabled', old: false, new: true, logged: true };
  // Zurück auf aus; der Kill-Switch wartet nicht auf das Protokoll.
  try {
    await w.patch(TABLES.config, before.id, { Wert: 'false' });
  } catch {
    try {
      await w.log(entry(`Voice Control: Einschalten nicht zurückgenommen, bitte prüfen: ${change}`, { grund: conflict, zurueckgenommen: false }));
    } catch {
      // nichts weiter
    }
    return fail(502, 'dial_on_revert_failed');
  }
  try {
    // Text ohne „→ false“: dialOffSince sucht genau das und soll eigene Rücknahmen nicht als Ausschalten zählen.
    await w.log(entry(`Voice Control: Einschalten zurückgenommen (${conflict}), Config.dial_enabled wieder aus`, { neu: false, grund: conflict, zurueckgenommen: true }));
  } catch {
    // Der sichere Zustand steht; der Eintrag fehlt nur.
  }
  return fail(409, 'stopped_concurrently');
}
