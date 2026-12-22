// StepSales backfill core (#149, ADR-0023). Pure functions, no I/O. Needs lead-core.js in the
// same scope (cleanText, normPostalCode). Pasted after lead-core at the top of the Code node
// "Nachtrag berechnen" and unit-tested from agent/tests/test_anzeigentext_nachtragen.py.
// Kept out of lead-core.js on purpose: lead-core is embedded in other workflows that are already
// in n8n; a change there would put them out of sync with the repo.

const BACKFILL_VERSION = '2026-12-06.1';
const BACKFILL_TEXT_LIMITS = [3000, 6000];

// postings: RawPostings from normalizePosting, each with anzeigen_key.
// anzeigen, firmen: flat Airtable rows with id (field names as in airtable/schema.json).
// Fills empty fields only and never overwrites a value. One exception, same rule as the import
// (groupCompanies): a real website replaces a domain that was derived from an e-mail address.
// Returns { anzeigen: [{id, ...fields}], firmen: [{id, ...fields}], summary }.
function buildBackfill(postings, anzeigen, firmen) {
  const listOf = (v) => (Array.isArray(v) ? v : (v == null || v === '' ? [] : [v]));
  const linkId = (v) => { const x = listOf(v)[0]; return x && typeof x === 'object' ? String(x.id || '') : String(x || ''); };
  const optName = (v) => cleanText(v && typeof v === 'object' ? v.name : v);
  const adByKey = {};
  for (const a of anzeigen || []) { const k = cleanText(a['Anzeigen-Key']); if (k) adByKey[k] = a; }
  const firmById = {};
  for (const f of firmen || []) {
    if (!f || !f.id) continue;
    firmById[f.id] = {
      id: f.id, plz: normPostalCode(f['PLZ']), domain: cleanText(f['Website-Domain']), domain_source: optName(f['Website-Domain Quelle']),
      street: cleanText(f['Straße']), address: cleanText(f['Firmenadresse (Quelle)']), set: {},
    };
  }
  const perSource = {};
  const src = (s) => (perSource[s] = perSource[s] || {
    gelesen: 0, eindeutig: 0, in_airtable: 0, nicht_in_airtable: 0, text_neu: 0, text_schon_da: 0, ohne_text: 0,
    adresse_neu: 0, strasse_neu: 0, airtable_ohne_treffer: 0,
  });
  const seen = {};
  // One posting per key; a copy with text wins over a copy without.
  const sorted = (postings || []).filter((p) => p && p.anzeigen_key).slice().sort((a, b) => {
    const ka = String(a.anzeigen_key); const kb = String(b.anzeigen_key);
    if (ka !== kb) return ka < kb ? -1 : 1;
    return (a.posting_text ? 0 : 1) - (b.posting_text ? 0 : 1);
  });
  for (const p of postings || []) if (p && p.source) src(p.source).gelesen += 1;
  const adUpdates = [];
  const lengths = [];
  const emailDomainFirms = {};
  let adsWithoutFirm = 0;
  for (const p of sorted) {
    if (seen[p.anzeigen_key]) continue;
    seen[p.anzeigen_key] = true;
    const s = src(p.source);
    s.eindeutig += 1;
    const a = adByKey[p.anzeigen_key];
    if (!a) { s.nicht_in_airtable += 1; continue; }
    s.in_airtable += 1;
    const fields = {};
    if (!p.posting_text) s.ohne_text += 1;
    else if (cleanText(a['Anzeigentext'])) s.text_schon_da += 1;
    else { fields['Anzeigentext'] = p.posting_text; s.text_neu += 1; lengths.push(p.posting_text.length); }
    if (p.address_text && !cleanText(a['Adresse (Quelle)'])) { fields['Adresse (Quelle)'] = p.address_text; s.adresse_neu += 1; }
    if (p.address_street && !cleanText(a['Straße'])) { fields['Straße'] = p.address_street; s.strasse_neu += 1; }
    if (Object.keys(fields).length) adUpdates.push(Object.assign({ id: a.id }, fields));
    const f = firmById[linkId(a['Firma'])];
    if (!f) { adsWithoutFirm += 1; continue; }
    if (p.company_website_domain && (!f.domain || f.domain_source === 'email')) {
      f.domain = p.company_website_domain; f.domain_source = 'website';
      f.set['Website-Domain'] = f.domain; f.set['Website-Domain Quelle'] = 'website';
    } else if (!f.domain && p.company_email_domain) {
      f.domain = p.company_email_domain; f.domain_source = 'email';
      f.set['Website-Domain'] = f.domain; f.set['Website-Domain Quelle'] = 'email';
    }
    // Street only together with the postal code it was printed with.
    if (!f.street && p.address_street && f.plz && f.plz === p.postal_code) { f.street = p.address_street; f.set['Straße'] = f.street; }
    if (!f.address && p.company_address_text) { f.address = p.company_address_text; f.set['Firmenadresse (Quelle)'] = f.address; }
  }
  for (const a of anzeigen || []) {
    const k = cleanText(a['Anzeigen-Key']);
    if (k && !seen[k]) src(optName(a['Quelle']) || k.split(':')[0]).airtable_ohne_treffer += 1;
  }
  const firmUpdates = [];
  const firmSummary = { strasse_neu: 0, firmenadresse_neu: 0, domain_website_neu: 0, domain_email_neu: 0, domains_fuer_mehrere_firmen: 0 };
  for (const f of Object.values(firmById)) {
    if (!Object.keys(f.set).length) continue;
    firmUpdates.push(Object.assign({ id: f.id }, f.set));
    if (f.set['Straße']) firmSummary.strasse_neu += 1;
    if (f.set['Firmenadresse (Quelle)']) firmSummary.firmenadresse_neu += 1;
    if (f.set['Website-Domain Quelle'] === 'website') firmSummary.domain_website_neu += 1;
    if (f.set['Website-Domain Quelle'] === 'email') {
      firmSummary.domain_email_neu += 1;
      (emailDomainFirms[f.set['Website-Domain']] = emailDomainFirms[f.set['Website-Domain']] || []).push(f.id);
    }
  }
  firmSummary.domains_fuer_mehrere_firmen = Object.values(emailDomainFirms).filter((l) => l.length > 1).length;
  lengths.sort((x, y) => x - y);
  const at = (q) => (lengths.length ? lengths[Math.min(lengths.length - 1, Math.floor(q * lengths.length))] : 0);
  const textSummary = { anzahl: lengths.length, kleinste: at(0), median: at(0.5), p90: at(0.9), groesste: lengths.length ? lengths[lengths.length - 1] : 0 };
  for (const lim of BACKFILL_TEXT_LIMITS) textSummary['ueber_' + lim] = lengths.filter((x) => x > lim).length;
  return {
    anzeigen: adUpdates,
    firmen: firmUpdates,
    summary: {
      anzeigen_in_airtable: (anzeigen || []).length, firmen_in_airtable: (firmen || []).length,
      anzeigen_zu_aendern: adUpdates.length, firmen_zu_aendern: firmUpdates.length,
      anzeigen_ohne_firma: adsWithoutFirm, je_quelle: perSource, textlaenge: textSummary, firmen: firmSummary,
    },
  };
}
