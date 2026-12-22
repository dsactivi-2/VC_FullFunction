// Leads in Prüfung freigeben oder ablehnen (#288, Schritt 2; ADR-0029, Entscheidungen 4 bis 6).
//
// Schreibt dieselben Felder wie der Weg über das Airtable-Interface samt Automationen (airtable/schema.md,
// „Leads in der Prüfung“): Freigeben = `Prüfung Entscheidung` „freigegeben“, `Eligibility Status` „eligible“ und
// `Wählbar` an; Ablehnen = `Prüfung Entscheidung` „abgelehnt“ und `Wählbar` aus. `blocked` setzt danach lead-core.
// `Prüfung am` und `Prüfung von` füllt Airtable selbst; `Prüfung von` nennt dabei das Konto des Schreib-Tokens.
// Die Person aus Cloudflare Access steht deshalb in `Prüfung Voice Control` und im Fehler-Log. In dieses Feld schreibt nur
// das Dashboard, und jede Entscheidung ersetzt den Wert. `Prüfung Notiz` gehört den Menschen: Airtable kann nicht
// anhängen, ein Schreiben von hier könnte eine gleichzeitig ergänzte Zeile löschen.
//
// Reihenfolge (ADR-0029, Entscheidung 8): Lead und Firma prüfen, protokollieren, beide noch einmal prüfen, schreiben.
// Airtable kennt kein bedingtes Schreiben. Eine Freigabe kann einen Anruf auslösen; deshalb prüft der Worker
// zusätzlich den Datensatz aus der Antwort auf das Schreiben und danach die Firma und nimmt die Freigabe zurück, wenn sich in der
// Zwischenzeit etwas geändert hat. Fail-closed: Was nicht eindeutig geprüft werden kann, wird nicht freigegeben.

import { isRecordId, TABLES, takeTurn } from './airtable.ts';
import { errorCode, fail, WriteError, writer, type ControlEnv, type ControlResult, type Rec, type ReviewRequest } from './control.ts';
import { SETTLED_STATUS } from './summary.ts';

export const COMPANIES_TABLE = 'tblVCDEMO00000012';
/** Wer zuletzt über das Dashboard entschieden hat, mit Zeit in UTC. */
const DECIDED_BY = 'Prüfung Voice Control';
/** Abstand der Anfragen, wie beim Lesen: Eine Freigabe braucht sieben und mehr, erlaubt sind fünf je Sekunde und Base. */
const SPACING_MS = 350;

const str = (f: Rec['fields'], name: string): string => (typeof f[name] === 'string' ? (f[name] as string).trim() : '');
/** Prüfgründe so zerlegt, wie die Übersicht sie zeigt (toLead in airtable.ts). */
const reasonsOf = (f: Rec['fields']): string[] => str(f, 'Eligibility Gründe').split('\n').map((r) => r.trim()).filter(Boolean);
/** Zeitpunkt als Zahl; leer oder unlesbar ergibt null. */
const timeOf = (value: unknown): number | null => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** Zeigt der Lead noch das, worüber die Person entschieden hat? Sonst deckte die Freigabe einen Grund, den niemand sah. */
const sameAsSeen = (f: Rec['fields'], seen: ReviewRequest['seen']): boolean =>
  JSON.stringify(reasonsOf(f)) === JSON.stringify(seen.reasons) && timeOf(f['Geprüft am']) === timeOf(seen.checkedAt);

/** Dieselben verknüpften Firmen? Sonst gilt die Prüfung auf Firmen-DNC für eine andere Firma. */
const sameCompany = (a: Rec['fields'], b: Rec['fields']): boolean => JSON.stringify(a['Firma (Datensatz)'] ?? []) === JSON.stringify(b['Firma (Datensatz)'] ?? []);

/** Sperren, die eine Freigabe nie aufhebt. null = keine. */
function hardStop(f: Rec['fields']): string | null {
  if (f['DNC'] === true || str(f, 'Status') === 'dnc') return 'review_dnc';
  if (str(f, 'Eligibility Status') === 'blocked') return 'review_blocked';
  if (SETTLED_STATUS.has(str(f, 'Status'))) return 'review_settled';
  return null;
}

/**
 * Kam die Entscheidung am Lead nach dem letzten Prüflauf? Eine ältere Freigabe lässt sich nicht erneuern: Derselbe Wert
 * ändert `Prüfung am` nicht, und lead-core hielte den neuen Klick für alt (applyReviewDecision). Der nächste Lauf leert
 * sie. Das Dashboard leert sie nicht selbst, denn das könnte eine gleichzeitige Ablehnung oder Sperre verwischen.
 */
const decidedAfterCheck = (f: Rec['fields']): boolean => {
  const decidedAt = timeOf(f['Prüfung am']);
  const checkedAt = timeOf(f['Geprüft am']);
  return decidedAt !== null && (checkedAt === null || decidedAt > checkedAt);
};

/** Darf diese Entscheidung jetzt geschrieben werden? 'done' = steht schon genau so da, sonst null oder ein Code. */
function check(f: Rec['fields'], req: ReviewRequest): string | null {
  const decision = str(f, 'Prüfung Entscheidung');
  const open = str(f, 'Eligibility Status') === 'needs_review';
  if (req.value === 'abgelehnt') {
    if (decision === 'abgelehnt' && f['Wählbar'] !== true) return 'done';
    return open ? null : 'review_not_open';
  }
  const stop = hardStop(f);
  if (stop) return stop;
  // Zweiter Klick nach einer gelungenen Freigabe
  if (decision === 'freigegeben' && str(f, 'Eligibility Status') === 'eligible' && f['Wählbar'] === true) return 'done';
  if (!open) return 'review_not_open';
  // Jemand hat inzwischen abgelehnt; blocked setzt lead-core erst beim nächsten Lauf.
  if (decision === 'abgelehnt') return 'review_decided';
  if (!sameAsSeen(f, req.seen)) return 'review_changed';
  return decision === 'freigegeben' && !decidedAfterCheck(f) ? 'review_old_approval' : null;
}

/** Firmen-DNC (airtable/schema.md, Regel 11) sperrt alle Leads der Firma. Ohne lesbare Firma keine Freigabe. */
async function companyStop(w: ReturnType<typeof writer>, f: Rec['fields']): Promise<string | null> {
  const ids = f['Firma (Datensatz)'];
  if (!Array.isArray(ids) || !ids.length || !ids.every(isRecordId)) return 'review_company_unclear';
  for (const id of ids) {
    try {
      if ((await w.get(COMPANIES_TABLE, id)).fields['DNC'] === true) return 'review_dnc';
    } catch (error) {
      if (error instanceof WriteError && error.status === 404) return 'review_company_unclear';
      throw error;
    }
  }
  return null;
}

/** Codes, nach denen die Liste im Browser veraltet ist: Der Worker liest die Übersicht dann beim nächsten Abruf neu. */
export const isStaleReview = (code: string): boolean => code.startsWith('review_') || ['change_unclear', 'record_not_found', 'not_changed_log_stale'].includes(code);

export async function runReview(
  req: ReviewRequest, env: ControlEnv, viewer: string, now: Date, doFetch: typeof fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<ControlResult> {
  if (!env.AIRTABLE_WRITE_TOKEN || !env.AIRTABLE_BASE_ID || !env.AIRTABLE_API_URL) return fail(503, 'not_configured');
  const w = writer(env, doFetch, () => takeTurn(SPACING_MS, sleep));
  const approve = req.value === 'freigegeben';
  const conflict = (code: string): ControlResult => fail(409, code);

  let lead: Rec;
  try {
    lead = await w.get(TABLES.leads, req.id);
    const stop = check(lead.fields, req) ?? (approve ? await companyStop(w, lead.fields) : null);
    if (stop === 'done') return { ok: true, changed: false, action: 'review', old: req.value, new: req.value, logged: false };
    if (stop) return conflict(stop);
  } catch (error) {
    return errorCode(error instanceof WriteError ? error.status : -1);
  }

  const oldValue = str(lead.fields, 'Prüfung Entscheidung');
  const stamp = now.toISOString();
  // Nur die Record-ID, kein Firmenname und keine Kontaktdaten (airtable/schema.md, Regel 17).
  const change = `Leads.Prüfung Entscheidung (${req.id}) ${JSON.stringify(oldValue)} → ${JSON.stringify(req.value)}`;
  const log = (kurz: string, extra: Record<string, unknown> = {}): Promise<void> => w.log({
    Kurztext: `Voice Control: ${kurz}`.slice(0, 250),
    Zeit: stamp,
    Stufe: 'info',
    Workflow: 'Voice Control (Dashboard)',
    Meldung: JSON.stringify({ wer: viewer, wann: stamp, was: `Leads.Prüfung Entscheidung (${req.id})`, alt: oldValue, neu: req.value, gruende: reasonsOf(lead.fields), ...extra }),
    'Lead-ID': req.id,
    Erledigt: true,
    'Erledigt von': 'Voice Control',
    ...(lead.fields['Testdaten'] === true ? { Testdaten: true } : {}),
  });
  /** Zweiter Eintrag: Die protokollierte Entscheidung steht nicht (sicher) am Lead. */
  const notDone = async (result: ControlResult, unclear = false): Promise<ControlResult> => {
    try {
      await log(`${unclear ? 'Ausführung unklar' : 'nicht ausgeführt'}: ${change}`, { ausgefuehrt: unclear ? null : false, grund: result.ok ? '' : result.code });
    } catch {
      return unclear ? result : fail(502, 'not_changed_log_stale');
    }
    return result;
  };

  try {
    await log(change);
  } catch (error) {
    // Nach einer Zeitüberschreitung kann der Eintrag trotzdem angekommen sein: richtigstellen, wie bei den Schaltern.
    if (error instanceof WriteError && error.status === 0) await notDone(fail(502, 'log_failed_not_changed'));
    return fail(502, 'log_failed_not_changed');
  }

  // Noch einmal prüfen: Zwischen Prüfung und Protokoll kann sich etwas geändert haben. Der Lead kommt zuletzt,
  // direkt vor dem Schreiben, damit das Fenster für eine gleichzeitige Entscheidung klein bleibt.
  let fresh: Rec;
  try {
    const companyNow = approve ? await companyStop(w, lead.fields) : null;
    if (companyNow) return notDone(conflict(companyNow));
    fresh = await w.get(TABLES.leads, req.id);
  } catch (error) {
    return notDone(errorCode(error instanceof WriteError ? error.status : -1));
  }
  const stop = check(fresh.fields, req) ?? (approve && !sameCompany(lead.fields, fresh.fields) ? 'review_changed' : null);
  if (stop === 'done') {
    // Dieselbe Entscheidung kam inzwischen auf einem anderen Weg an (Doppelklick, zweite Person, Interface).
    const same = await notDone(conflict('already_decided'));
    return !same.ok && same.code === 'already_decided' ? { ok: true, changed: false, action: 'review', old: req.value, new: req.value, logged: false } : same;
  }
  if (stop) return notDone(conflict(stop));

  const decidedBy = `${stamp}: ${req.value} (${viewer})`;
  const fields: Record<string, unknown> = approve
    ? { 'Prüfung Entscheidung': 'freigegeben', 'Eligibility Status': 'eligible', Wählbar: true, [DECIDED_BY]: decidedBy }
    : { 'Prüfung Entscheidung': 'abgelehnt', Wählbar: false, [DECIDED_BY]: decidedBy };

  /**
   * Freigabe zurücknehmen, am frisch gelesenen Lead: `Wählbar` aus, die eigene Entscheidung leer. Der Status geht nur
   * dann zurück auf `needs_review`, wenn am Lead weiter nur Gründe stehen, die die Person gesehen hat. Sonst wird er
   * `blocked`: Die Freigabe kann ein gerade gesetztes `blocked` überschrieben haben, und eine Sperre darf nie wieder
   * zur Freigabe angeboten werden. Der nächste Lauf von lead-core rechnet den Status neu. Hat inzwischen jemand
   * anders entschieden oder gesperrt, bleibt das stehen. Ist der Lead nicht lesbar, wird nur `Wählbar` ausgeschaltet:
   * 'dial_off', denn Entscheidung und Status können dann noch auf Freigabe stehen.
   */
  const takeBack = async (): Promise<'done' | 'dial_off' | 'failed'> => {
    let readable = true;
    const undo: Record<string, unknown> = { Wählbar: false };
    try {
      const { fields: f } = await w.get(TABLES.leads, req.id);
      if (str(f, 'Prüfung Entscheidung') === 'freigegeben') undo['Prüfung Entscheidung'] = null;
      if (str(f, 'Eligibility Status') === 'eligible') {
        const reasons = reasonsOf(f);
        const onlySeen = reasons.length > 0 && reasons.every((r) => req.seen.reasons.includes(r));
        undo['Eligibility Status'] = onlySeen && !hardStop(f) ? 'needs_review' : 'blocked';
      }
      // Steht dort inzwischen eine andere Entscheidung, bleibt sie stehen.
      if (str(f, DECIDED_BY) === decidedBy) undo[DECIDED_BY] = `${stamp}: Freigabe zurückgenommen (${viewer})`;
    } catch {
      // Stand unbekannt: nur das ausschalten, was einen Anruf auslösen kann
      readable = false;
    }
    try {
      await w.patch(TABLES.leads, req.id, undo);
      return readable ? 'done' : 'dial_off';
    } catch {
      return 'failed';
    }
  };

  /**
   * Freigabe mit unbekanntem Ausgang: Sie kann schon stehen oder noch ankommen, ohne dass die Prüfung danach lief.
   * Deshalb zurücknehmen und nie „nicht gespeichert“ melden; scheitert auch das, muss sofort jemand nachsehen.
   */
  const unclearApproval = async (): Promise<ControlResult> =>
    notDone(fail(502, (await takeBack()) === 'failed' ? 'review_revert_failed' : 'change_unclear'), true);

  let written: Rec | null = null;
  try {
    written = await w.patch(TABLES.leads, req.id, fields);
  } catch (error) {
    const failed = error instanceof WriteError ? error : new WriteError(-1);
    if (failed.status !== 0) return notDone(errorCode(failed.status));
    // Zeitüberschreitung: Die Änderung kann angekommen sein. Neu lesen und danach entscheiden.
    try {
      written = await w.get(TABLES.leads, req.id);
    } catch {
      // Eine Ablehnung mit unklarem Ausgang löst keinen Anruf aus; sie muss niemand zurücknehmen.
      return approve ? unclearApproval() : notDone(fail(502, 'change_unclear'), true);
    }
    // Airtable lässt ein Häkchen-Feld ohne Haken in der Antwort weg.
    const arrived = Object.entries(fields).every(([name, want]) => (typeof want === 'boolean' ? (written?.fields[name] === true) === want : written?.fields[name] === want));
    if (!arrived) return approve ? unclearApproval() : notDone(errorCode(0));
  }

  if (approve) {
    // Die Antwort zeigt den Datensatz, wie er mit der Freigabe gespeichert wurde. Kam in der Zwischenzeit eine
    // Sperre oder ein Lauf von lead-core dazwischen, hätte die Freigabe sie überschrieben.
    const f = written?.fields;
    const approved = !!f && f['Prüfung Entscheidung'] === 'freigegeben' && f['Eligibility Status'] === 'eligible' && f['Wählbar'] === true;
    // Warum die Freigabe nicht stehen bleiben darf; null = sie gilt. Der Grund steht im Fehler-Log.
    let cause = f ? hardStop(f) ?? (approved && sameAsSeen(f, req.seen) && sameCompany(fresh.fields, f) ? null : 'review_changed') : 'review_changed';
    if (!cause && f) {
      try {
        cause = await companyStop(w, f);
      } catch {
        cause = 'review_company_unclear'; // DNC an der Firma nicht prüfbar
      }
    }
    if (cause) {
      const reverted = await takeBack();
      try {
        const what = { done: 'Freigabe zurückgenommen', dial_off: 'Freigabe nicht ganz zurückgenommen, nur Wählbar ausgeschaltet, bitte prüfen', failed: 'Freigabe nicht zurückgenommen, bitte prüfen' }[reverted];
        await log(`${what}: Leads (${req.id})`, { grund: cause, zurueckgenommen: reverted === 'done' });
      } catch {
        // nichts weiter: die Antwort nennt den Fehler schon
      }
      if (reverted === 'done') return conflict('review_taken_back');
      return fail(502, reverted === 'dial_off' ? 'change_unclear' : 'review_revert_failed');
    }
  }
  return { ok: true, changed: true, action: 'review', old: oldValue, new: req.value, logged: true };
}
