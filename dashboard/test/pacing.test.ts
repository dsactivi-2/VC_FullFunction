// Gemeinsamer Takt für alle Airtable-Anfragen einer Worker-Instanz (#222, Nachbesserung zu PR #300).
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { createClient, resetPacingForTests, TABLES } from '../src/airtable.ts';

/** Nachgestellte Zeit: sleep() meldet einen Weckzeitpunkt an, run() stellt die Uhr der Reihe nach darauf. */
function virtualTime() {
  let clock = 0;
  const timers: { at: number; wake: () => void }[] = [];
  const starts: { at: number; who: string }[] = [];
  const sleeps: number[] = [];
  const sleep = (ms: number) => new Promise<void>((wake) => { sleeps.push(ms); timers.push({ at: clock + ms, wake }); });
  const fetchFor = (who: string) => (async () => {
    starts.push({ at: clock, who });
    return new Response(JSON.stringify({ records: [] }), { status: 200 });
  }) as typeof fetch;
  const client = (who: string) => createClient({ token: 'x', baseId: 'appTEST', apiUrl: 'https://airtable.test', spacingMs: 350, fetchImpl: fetchFor(who), sleep });
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => { setImmediate(resolve); }); };
  /** Lässt alle angemeldeten Wartezeiten ablaufen, bis die Aufgaben fertig sind. */
  const run = async (jobs: Promise<unknown>[]) => {
    let done = false;
    const all = Promise.all(jobs).then(() => { done = true; });
    for (;;) {
      await settle();
      if (done) break;
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      assert.ok(next, 'niemand wartet, aber die Aufgaben sind nicht fertig');
      clock = Math.max(clock, next.at);
      next.wake();
    }
    await all;
  };
  return { clock: () => clock, advance: (ms: number) => { clock += ms; }, starts, sleeps, client, run };
}
const three = (client: ReturnType<ReturnType<typeof virtualTime>['client']>) =>
  (async () => { for (let i = 0; i < 3; i += 1) await client.list(TABLES.config, 'Config', { fields: ['Wert'], maxPages: 1 }); })();
const gaps = (starts: { at: number }[]) => starts.slice(1).map((s, i) => s.at - starts[i].at);

let time: ReturnType<typeof virtualTime>;
beforeEach(() => {
  time = virtualTime();
  resetPacingForTests(time.clock);
});

test('zwei Clients zur selben Zeit halten zusammen den Abstand von 350 ms', async () => {
  // Wie zwei Personen oder zwei Seiten gleichzeitig: jede Anfrage an den Worker hat ihren eigenen Client.
  await time.run([three(time.client('A')), three(time.client('B'))]);
  assert.equal(time.starts.length, 6);
  assert.deepEqual(time.starts.map((s) => s.at), [0, 350, 700, 1050, 1400, 1750]);
  assert.ok(gaps(time.starts).every((gap) => gap >= 350));
  assert.ok(time.starts.some((s) => s.who === 'A') && time.starts.some((s) => s.who === 'B'));
});

test('ein neuer Client wartet auch vor seiner ersten Anfrage, wenn kurz davor ein anderer gefragt hat', async () => {
  await time.run([time.client('A').list(TABLES.config, 'Config', { fields: ['Wert'], maxPages: 1 })]);
  time.advance(100);
  await time.run([time.client('B').list(TABLES.config, 'Config', { fields: ['Wert'], maxPages: 1 })]);
  assert.deepEqual(time.starts.map((s) => s.at), [0, 350]);
  assert.deepEqual(time.sleeps, [250]); // nur der Rest bis zum Abstand, nicht pauschal 350 ms
});

test('nach einer längeren Pause geht die nächste Anfrage sofort', async () => {
  await time.run([three(time.client('A'))]);
  time.advance(5000);
  const before = time.sleeps.length;
  await time.run([time.client('B').list(TABLES.config, 'Config', { fields: ['Wert'], maxPages: 1 })]);
  assert.equal(time.sleeps.length, before);
  assert.deepEqual(gaps(time.starts), [350, 350, 5000]);
});

test('steht die Uhr still (wie Date.now() in Workers ohne I/O), gilt der Abstand trotzdem', async () => {
  resetPacingForTests(); // Uhr bleibt auf 0
  const sleeps: number[] = [];
  const make = () => createClient({
    token: 'x', baseId: 'appTEST', apiUrl: 'https://airtable.test', spacingMs: 350, sleep: async (ms) => { sleeps.push(ms); },
    fetchImpl: (async () => new Response(JSON.stringify({ records: [] }), { status: 200 })) as typeof fetch,
  });
  await three(make());
  await three(make());
  assert.deepEqual(sleeps, [350, 350, 350, 350, 350]); // nur die allererste Anfrage geht ohne Warten
});
