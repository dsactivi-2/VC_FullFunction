// Transkript-Ablage (#483): lesen und prüfen, was zu einem Anruf in R2 liegt. Der Worker schreibt nichts.
// Format und Schlüssel: docs/contracts/transkript-ablage.md. Reine Funktionen, bis auf readTranscript (ein Lesezugriff).

import type { TranscriptItem, TranscriptRole, TranscriptState } from './types.ts';

/** Was der Worker von der Ablage braucht; in Cloudflare ist das die R2-Bindung TRANSCRIPTS. */
export interface TranscriptStore {
  get(key: string): Promise<{ size?: number; text(): Promise<string> } | null>;
}

export const TRANSCRIPT_VERSION = 1;
export const TRANSCRIPT_PREFIX = 'transkripte/v1/';
/** Größere Dateien liest der Worker nicht (ein Gespräch von 10 Minuten liegt weit darunter). */
export const TRANSCRIPT_MAX_BYTES = 1_000_000;
export const TRANSCRIPT_ITEMS_LIMIT = 1000;
export const TRANSCRIPT_TEXT_LIMIT = 4000;

/** Call-ID wie in Anrufe.Call-ID (Raumname in LiveKit): Buchstaben, Ziffern, Bindestrich, Unterstrich. */
const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,119}$/;
const ROLES: readonly TranscriptRole[] = ['agent', 'user', 'tool'];

/** Schlüssel der Datei zu einer Call-ID; null, wenn die Call-ID nicht wie eine aussieht (dann wird nichts gelesen). */
export function transcriptKey(callId: string): string | null {
  return CALL_ID.test(callId) ? `${TRANSCRIPT_PREFIX}${callId}.json` : null;
}

const isoOrNull = (value: unknown): string | null =>
  (typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null);

/**
 * Prüft den Inhalt einer Datei und gibt die Einträge für die Anzeige zurück; null, wenn die Datei nicht dem
 * Vertrag entspricht oder zu einem anderen Anruf gehört. Unbekannte Rollen und leere Texte fallen weg.
 */
export function parseTranscript(text: string, callId: string): { items: TranscriptItem[]; itemCount: number } | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const file = data as Record<string, unknown>;
  if (file.version !== TRANSCRIPT_VERSION || file.call_id !== callId || !Array.isArray(file.items)) return null;
  const items: TranscriptItem[] = [];
  for (const entry of file.items as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const { role, text: body, at } = entry as Record<string, unknown>;
    if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) continue;
    if (typeof body !== 'string' || body.trim() === '') continue;
    items.push({ role: role as TranscriptRole, text: body.slice(0, TRANSCRIPT_TEXT_LIMIT), at: isoOrNull(at) });
  }
  return { items: items.slice(0, TRANSCRIPT_ITEMS_LIMIT), itemCount: items.length };
}

/** Liest das Transkript zu einer Call-ID. Wirft nie: ein Fehler der Ablage wird zum Zustand „error“. */
export async function readTranscript(
  store: TranscriptStore | undefined, callId: string,
): Promise<{ state: TranscriptState; items: TranscriptItem[]; itemCount: number }> {
  const none = (state: TranscriptState) => ({ state, items: [], itemCount: 0 });
  if (!store) return none('not_configured');
  const key = transcriptKey(callId);
  if (!key) return none('no_call_id');
  try {
    const object = await store.get(key);
    if (!object) return none('missing');
    if (typeof object.size === 'number' && object.size > TRANSCRIPT_MAX_BYTES) return none('invalid');
    const parsed = parseTranscript(await object.text(), callId);
    return parsed ? { state: 'ok', ...parsed } : none('invalid');
  } catch {
    return none('error');
  }
}
