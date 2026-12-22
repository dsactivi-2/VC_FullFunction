// Prüft, dass die drei Sprachen vollständig und gleich aufgebaut sind und dass
// jeder in Seite und Skript verwendete Schlüssel existiert.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

await import('../public/i18n.js');
const I18N = (globalThis as any).STEPSALES_I18N as Record<string, Record<string, string>>;
const read = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

test('Deutsch, Englisch und Bosnisch haben dieselben Schlüssel', () => {
  assert.deepEqual(Object.keys(I18N).sort(), ['bs', 'de', 'en']);
  const keys = Object.keys(I18N.de).sort();
  assert.ok(keys.length > 150);
  for (const lang of ['en', 'bs']) assert.deepEqual(Object.keys(I18N[lang]).sort(), keys, lang);
});

test('kein Text ist leer, Platzhalter stimmen in allen Sprachen überein', () => {
  for (const [key, german] of Object.entries(I18N.de)) {
    for (const lang of ['de', 'en', 'bs']) {
      const text = I18N[lang][key];
      assert.ok(typeof text === 'string' && text.trim() !== '', `${lang}:${key}`);
      assert.equal(placeholders(text), placeholders(german), `${lang}:${key}`);
    }
  }
});

test('jeder in der Seite und im Skript verwendete Schlüssel existiert', () => {
  const html = read('index.html');
  const js = read('app.js');
  const used = new Set<string>();
  for (const m of html.matchAll(/data-i18n(?:-aria)?="([^"]+)"/g)) used.add(m[1]);
  for (const m of js.matchAll(/\bt\('([^']+)'/g)) used.add(m[1]);
  for (const m of js.matchAll(/'(banner\.[a-zA-Z]+)'/g)) used.add(m[1]);
  assert.ok(used.size > 80);
  for (const key of used) assert.ok(key in I18N.de, key);
});

test('jeder Code, den der Server liefert, hat einen Text', () => {
  const codes: Record<string, string[]> = {
    reason: ['dial_enabled_missing', 'kill_switch', 'livekit_key', 'livekit_url', 'sperrtage_invalid', 'call_days_invalid', 'no_call_day', 'blocked_day', 'outside_hours', 'ready'],
    testonly: ['test_mode', 'no_offerable_channel', 'no_caller_id'],
    source: ['rate_limit', 'auth', 'unreachable', 'error', 'not_configured'],
    mode: ['ready', 'stopped', 'config_error', 'outside_window', 'unknown'],
    level: ['critical', 'error', 'warn', 'info'],
    lead: ['new', 'reached', 'qualified', 'proposal_pending', 'second_call_scheduled', 'negotiating', 'verbally_closed', 'payment_pending', 'paid', 'onboarding_pending', 'fulfilled', 'closed_lost', 'no_fit', 'dnc', 'inactive'],
    outcome: ['closed', 'second_appointment_booked', 'offer_promised', 'material_promised', 'callback_agreed', 'no_fit', 'no_interest', 'dnc_requested', 'wrong_person', 'voicemail', 'no_answer', 'failed'],
    offer: ['draft', 'sent', 'accepted', 'payment_pending', 'paid', 'rejected', 'expired'],
    payment: ['pending', 'paid', 'failed', 'expired', 'refunded', 'amount_mismatch'],
    // Prüfgründe aus lead-core (evaluateEligibility, buildLeadRows), #288
    // Codes aus src/review.ts, #288
    'inreview.fail': ['review_dnc', 'review_blocked', 'review_settled', 'review_not_open', 'review_decided', 'review_changed', 'review_old_approval', 'review_company_unclear', 'review_taken_back', 'review_revert_failed', 'change_unclear'],
    'inreview.reason': ['company_match_needs_review', 'large_legal_form_unknown_size', 'size_in_ad_text_above_max', 'multiple_existing_leads', 'ad_age_unknown'],
  };
  for (const [group, list] of Object.entries(codes)) for (const code of list) assert.ok(`${group}.${code}` in I18N.de, `${group}.${code}`);
});

test('die Seite lädt Startskript, Texte und Anwendung in dieser Reihenfolge', () => {
  const html = read('index.html');
  const order = ['/boot.js', '/styles.css', '/i18n.js', '/app.js'].map((file) => html.indexOf(file));
  assert.ok(order.every((position) => position > 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), 'kein Inline-Skript (CSP)');
  assert.ok(!/\sstyle="/.test(html), 'kein Inline-Stil (CSP)');
});
