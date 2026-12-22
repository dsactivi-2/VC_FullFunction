// Laufende Abrufe teilen (inflight.ts, #222).
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { resetInflightForTests, shareInflight } from '../src/inflight.ts';

beforeEach(() => resetInflightForTests());

test('nach einer Zeitüberschreitung beim Warten: liegt der Stand inzwischen vor, liest die wartende Anfrage nicht selbst', async () => {
  let stand: string | undefined;
  void shareInflight('k', 1000, () => new Promise<string>(() => {})); // hängt für immer
  let ownReads = 0;
  setTimeout(() => { stand = 'aus dem Zwischenspeicher'; }, 20); // trifft während des Wartens ein
  const result = await shareInflight('k', 60, async () => { ownReads += 1; return 'selbst gelesen'; }, () => stand);
  assert.equal(result, 'aus dem Zwischenspeicher');
  assert.equal(ownReads, 0);
});

test('nach einer Zeitüberschreitung ohne Stand liest die wartende Anfrage selbst', async () => {
  void shareInflight('k', 1000, () => new Promise<string>(() => {}));
  const result = await shareInflight('k', 40, async () => 'selbst gelesen', () => undefined);
  assert.equal(result, 'selbst gelesen');
});

test('lösen mehrere Anfragen nacheinander hängende Abrufe ab, liest immer nur eine; die übrigen warten weiter', async () => {
  const WAIT = 200; // großzügig, damit der Test auch auf einem ausgelasteten Rechner nicht an der Uhr scheitert
  const hang = () => new Promise<string>(() => {});
  let started = 0;
  const job = () => { started += 1; return hang(); };
  void shareInflight('k', WAIT, hang); // hängt für immer
  // Vier Anfragen warten auf den hängenden Abruf; ihr eigener Abruf hängt ebenfalls.
  for (let i = 0; i < 4; i += 1) void shareInflight('k', WAIT, job);
  await new Promise<void>((resolve) => { setTimeout(resolve, WAIT * 2 + WAIT / 2); });
  // Nach zweieinhalb Wartezeiten haben höchstens zwei abgelöst (je Wartezeit eine), nicht alle vier zugleich.
  assert.ok(started >= 1 && started <= 2, `abgelöst: ${started}`);
});
