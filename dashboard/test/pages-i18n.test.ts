// Texte und Anschlussstellen der Seiten Kampagnen, Leads, Scraping, Fehler und Alerts (#222).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

await import('../public/i18n.js');
const I18N = (globalThis as any).STEPSALES_I18N as Record<string, Record<string, string>>;
const read = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
test('jeder in pages.js und in den Seiten verwendete Schlüssel existiert in allen drei Sprachen', () => {
  const js = read('pages.js');
  const html = read('index.html');
  const used = new Set<string>();
  for (const m of js.matchAll(/\bt\('([^']+)'/g)) used.add(m[1]);
  for (const m of js.matchAll(/'(history\.[a-zA-Z0-9_]+)'/g)) used.add(m[1]);
  for (const m of js.matchAll(/'(page\.[a-zA-Z0-9_]+)'/g)) used.add(m[1]); // Meldungen einer Seite (view.problem)
  for (const m of html.matchAll(/data-i18n-placeholder="([^"]+)"/g)) used.add(m[1]);
  assert.ok(used.size > 80, String(used.size));
  for (const key of used) for (const lang of ['de', 'en', 'bs']) assert.ok(key in I18N[lang], `${lang}:${key}`);
});

test('der Zustand einer Kampagne in types.ts und in pages.js nennt dieselben Werte', () => {
  const types = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');
  const declared = /export type CampaignPhase =([^;]+);/.exec(types)?.[1].match(/'([a-z_]+)'/g)?.map((s) => s.slice(1, -1)).sort();
  const badges = /const PHASE_BADGE = \{([\s\S]*?)\};/.exec(read('pages.js'))?.[1].match(/([a-z_]+): \[/g)?.map((s) => s.replace(': [', '')).sort();
  assert.ok(declared && declared.length === 10);
  assert.deepEqual(badges, declared);
});

test('jede Seite hat einen Eintrag in der Navigation und einen eigenen Bereich', () => {
  const html = read('index.html');
  const links = [...html.matchAll(/<a href="#([a-z]+)" data-page="([a-z]+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(links.map(([hash]) => hash), ['overview', 'campaigns', 'leads', 'calls', 'scraping', 'alerts', 'jobgroups']);
  for (const [hash, page] of links) assert.equal(hash, page);
  assert.match(read('pages.js'), /const PAGES = \['overview', 'campaigns', 'leads', 'calls', 'scraping', 'alerts', 'jobgroups'\];/);
  assert.ok(html.includes('<main id="content" hidden>'));
  for (const page of ['campaigns', 'leads', 'calls', 'scraping', 'alerts', 'jobgroups']) assert.ok(html.includes(`<main id="page-${page}" hidden>`), page);
});

test('pages.js wird vor app.js geladen und app.js ruft seine Anschlussstellen auf', () => {
  const html = read('index.html');
  const order = ['/i18n.js', '/pages.js', '/app.js'].map((file) => html.indexOf(`src="${file}" defer`));
  assert.ok(order.every((position) => position > 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const app = read('app.js');
  const pages = read('pages.js');
  for (const hook of ['afterLang', 'queueLoad', 'initPages']) {
    assert.ok(app.includes(`${hook}()`), `app.js ruft ${hook} nicht auf`);
    assert.ok(pages.includes(`function ${hook}()`), `pages.js definiert ${hook} nicht`);
  }
  assert.ok(app.includes('direct !== LOAD_NOW') && pages.includes('load(LOAD_NOW)'));
});

test('pages.js schreibt nichts als HTML in die Seite und liest nur die eigenen Adressen', () => {
  const pages = read('pages.js');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(pages));
  const fetched = [...pages.matchAll(/\bfetch\((.+?), \{ redirect: 'manual', cache: 'no-store' \}\)/g)].map((m) => m[1]);
  assert.deepEqual(fetched, [
    'pageUrl(page)', '`/api/lead?id=${encodeURIComponent(id)}&scope=${encodeURIComponent(scope)}`',
    '`/api/transcript?id=${encodeURIComponent(id)}&scope=${encodeURIComponent(scope)}`',
  ]);
  assert.equal(pages.match(/\bfetch\(/g)?.length, 3);
  assert.ok(!/method:\s*'(POST|PUT|PATCH|DELETE)'/.test(pages), 'nur lesend');
});

test('Werte aus Airtable schlagen nie direkt in einer Tabelle nach (geerbte Schlüssel wie „toString“)', () => {
  const pages = read('pages.js');
  // Erlaubt ist nur der Zugriff über phaseOf() bzw. ownOr(); beide prüfen mit Object.hasOwn.
  assert.deepEqual(pages.match(/\b[A-Z_]+_BADGE\[[^\]]*\]/g), ['PHASE_BADGE[phaseOf(c)]', 'PHASE_BADGE[phaseOf(c)]']);
  assert.ok(!/ in [A-Z_]+_BADGE\b/.test(pages));
  assert.match(pages, /const ownOr = \(map, key, fallback\) => \(Object\.hasOwn\(map, key\) \? map\[key\] : fallback\);/);
  assert.match(pages, /const phaseOf = \(c\) => \(Object\.hasOwn\(PHASE_BADGE, c\.phase\) \? c\.phase : 'unknown'\);/);
  // Dieselbe Stelle in der Übersicht: Stufe eines Eintrags im Fehler-Log.
  const app = read('app.js');
  assert.ok(!/LEVEL_BADGE\[e\.level\] \|\|/.test(app));
  assert.ok(app.includes('Object.hasOwn(LEVEL_BADGE, e.level)'));
});

test('Texte nennen den Filter so, wie die Knöpfe heißen (in jeder Sprache)', () => {
  for (const lang of ['de', 'en', 'bs']) {
    const { 'filter.all': all, 'filter.real': real, 'filter.test': testData } = I18N[lang];
    assert.ok(I18N[lang]['camp.sub'].includes(`${all}, ${real}, ${testData}`), `${lang}:camp.sub`);
    assert.ok(I18N[lang]['history.gone'].includes(`(${real}, ${testData})`), `${lang}:history.gone`);
  }
  // Kein neuer Text nennt den Filter anders als der Knopf.
  const block = (lang: string) => Object.entries(I18N[lang]).filter(([key]) => /^(camp|leads|history|scrape|rules|runs|alerts|elig)\./.test(key)).map(([, text]) => text).join(' ');
  assert.ok(!/real data/i.test(block('en')));
});

test('Beträge in Euro gehen in pages.js immer über euro(): ein fehlender Betrag wird ein Strich, nie „0 €“', () => {
  const pages = read('pages.js');
  assert.deepEqual(pages.match(/eur\.format\([^)]*\)/g), ['eur.format(value)']);
  assert.match(pages, /const euro = \(value\) => \(value === null \|\| value === undefined \? '–' : eur\.format\(value\)\);/);
  assert.ok(pages.includes('euro(o.finalPrice)') && pages.includes("euro(p.status === 'paid' ? p.received : p.expected)"));
});

test('die Historie schickt den Filter mit und lädt nach einem Filterwechsel neu', () => {
  const pages = read('pages.js');
  assert.ok(pages.includes('&scope=${encodeURIComponent(scope)}'));
  assert.ok(pages.includes('if (view.detailId && view.detailScope !== state.scope) openLead(view.detailId);'));
  // Dasselbe für ein geöffnetes Transkript (#483).
  assert.ok(pages.includes('if (view.transcriptId && view.transcriptScope !== state.scope) openTranscript(view.transcriptId);'));
});

// ---- Absicherung des Starts (Nachbesserung nach Graphify Runde 3) ----

/** Lädt pages.js mit einem Ersatz für die wenigen Dinge, die initPages() vom Browser und von app.js braucht. */
function pagesWith(hash: string, missing: string[] = []) {
  const ids = ['content', 'page-campaigns', 'page-leads', 'page-calls', 'page-scraping', 'page-alerts', 'page-jobgroups', 'leads-q', 'leads-status', 'leads-campaign', 'history-close', 'transcript-close'];
  const elements = new Map(ids.filter((id) => !missing.includes(id)).map((id) => [id, { hidden: true, listeners: [] as string[], addEventListener(type: string) { this.listeners.push(type); } }]));
  const windowEvents: string[] = [];
  const context = vm.createContext({
    location: { hash },
    window: { addEventListener: (type: string) => { windowEvents.push(type); } },
    document: { querySelectorAll: () => [] },
    state: { data: null },
    $: (id: string) => elements.get(id) ?? null,
  });
  vm.runInContext(read('pages.js'), context, { filename: 'pages.js' });
  const run = (code: string) => vm.runInContext(code, context);
  return { elements, windowEvents, init: () => run('initPages()'), page: () => run('view.page') as string };
}

test('initPages: mit vollständiger Seite gilt die Adresse, und der Seitenwechsel ist angeschlossen', () => {
  const p = pagesWith('#leads');
  p.init();
  assert.equal(p.page(), 'leads');
  assert.deepEqual(p.windowEvents, ['hashchange']);
  assert.deepEqual(p.elements.get('leads-q')?.listeners, ['input']);
});

test('initPages: fehlt ein Element, bleibt es bei der Übersicht, auch wenn die Adresse auf eine andere Seite zeigt', () => {
  for (const missing of ['leads-q', 'history-close', 'transcript-close', 'page-alerts', 'page-jobgroups', 'page-calls']) {
    const p = pagesWith('#leads', [missing]);
    assert.throws(() => p.init(), undefined, missing);
    // load() in app.js lädt danach die Seite aus view.page: das muss die Übersicht sein, nicht die halb angeschlossene Seite.
    assert.equal(p.page(), 'overview', missing);
    assert.deepEqual(p.windowEvents, [], missing); // kein Seitenwechsel ohne vollständige Seite
  }
});

/** Der catch um initPages() meldet den Fehler und verlässt start() nicht: kein throw, kein return. */
const START_CATCH_OK = (body: string) => body.includes("console.error('initPages', error);") && !/\b(throw|return)\b/.test(body.replace(/\/\/.*$/gm, ''));

test('start() in app.js: ein Fehler in initPages() verhindert weder load() noch schedule()', () => {
  const start = /async function start\(\) \{([\s\S]*?)\n\}\n/.exec(read('app.js'))?.[1] ?? '';
  assert.ok(start.includes('initPages()'));
  // initPages() steht in einem try, der Fehler wird gemeldet, und load() und schedule() folgen außerhalb davon.
  const guarded = /\n  try \{\n    initPages\(\);\n  \} catch \(error\) \{\n([^}]*)\}\n  load\(\);/.exec(start);
  assert.ok(guarded, 'initPages() steht nicht in einem try direkt vor load()');
  assert.ok(START_CATCH_OK(guarded[1]), guarded[1]);
  // Die Prüfung selbst: ein erneutes Werfen oder ein return im catch fällt auf.
  assert.ok(!START_CATCH_OK("    console.error('initPages', error);\n    throw error;\n"));
  assert.ok(!START_CATCH_OK("    console.error('initPages', error);\n    return;\n"));
  assert.ok(!START_CATCH_OK("    document.querySelector('.pages');\n"));
  assert.ok(start.indexOf('\n  schedule();') > start.indexOf('\n  load();'));
  assert.ok(!/^\s*initPages\(\);\n  load\(\);/m.test(start));
});
