// Laufende Abrufe teilen (#222): Trifft eine Anfrage ein, während eine andere dieselben Tabellen liest,
// wartet sie auf deren Ergebnis, statt selbst zu lesen. Gilt je Worker-Instanz.
//
// Anders als beim Takt (airtable.ts) hängt hier eine Anfrage an der Arbeit einer anderen. Bricht die
// auslösende Anfrage ab (Fenster geschlossen), wird ihr Abruf nie fertig. Deshalb wartet niemand länger als
// die Wartezeit; danach liest genau eine der wartenden Anfragen selbst. Der Timer gehört der wartenden Anfrage.

/** So lange wartet eine Anfrage höchstens auf den laufenden Abruf einer anderen. */
export const INFLIGHT_WAIT_MS = 20_000;

const running = new Map<string, { result: Promise<unknown>; startedAt: number }>();
const TIMED_OUT = Symbol('timed-out');

export function resetInflightForTests(): void {
  running.clear();
}

/** Ergebnis des fremden Abrufs (oder sein Fehler) oder TIMED_OUT, wenn er in der Wartezeit nicht fertig wird. */
async function waitFor<T>(result: Promise<T>, waitMs: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), waitMs); });
  try {
    return await Promise.race([result, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Führt `job` aus oder liefert das Ergebnis des laufenden Abrufs gleichen Namens. Scheitert der laufende Abruf,
 * scheitern die Wartenden mit demselben Fehler. `settled` wird vor dem Start und nach jedem Warten gefragt:
 * Liefert es einen Wert (zum Beispiel aus dem inzwischen gefüllten Zwischenspeicher), ist nichts mehr zu lesen.
 */
export async function shareInflight<T>(key: string, waitMs: number, job: () => Promise<T>, settled?: () => T | undefined): Promise<T> {
  // Bewusst ohne Gesamtgrenze je Anfrage: Löst eine andere Anfrage einen hängenden Abruf ab, warten die übrigen auf
  // diesen neuen Abruf, wieder bis zur Wartezeit. Eine Gesamtgrenze ließe nach ihrem Ablauf alle Wartenden zugleich
  // selbst lesen; mehrere gleichzeitige Abrufe gegen Airtable wiegen schwerer als eine lange Wartezeit (#222).
  for (;;) {
    const known = settled?.();
    if (known !== undefined) return known;
    const entry = running.get(key);
    const age = entry ? Date.now() - entry.startedAt : 0;
    if (!entry || age >= waitMs) break;
    const shared = await waitFor(entry.result as Promise<T>, waitMs - age);
    if (shared !== TIMED_OUT) return shared;
    // Nicht fertig geworden. Hat inzwischen eine andere Anfrage übernommen, auf diese warten; sonst selbst lesen
    // (der Eintrag unten ersetzt den hängenden). So liest nach einem Hänger nur eine.
    if (running.get(key) === entry) {
      // Vor dem eigenen Lesen noch einmal nachsehen: Während des Wartens kann der Stand eingetroffen sein (#222).
      const late = settled?.();
      if (late !== undefined) return late;
      break;
    }
  }
  const mine = { result: job(), startedAt: Date.now() };
  running.set(key, mine);
  try {
    return await mine.result;
  } finally {
    // Aufräumen, auch nach einem Fehler; nur den eigenen Eintrag, nicht den eines späteren Abrufs.
    if (running.get(key) === mine) running.delete(key);
  }
}
