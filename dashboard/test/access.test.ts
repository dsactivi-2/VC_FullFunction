import assert from 'node:assert/strict';
import { before, test } from 'node:test';

import { SignJWT } from 'jose';

import { accessKeys, authenticate, resetAccessKeysForTests } from '../src/access.ts';
import { ALLOWED, makeKeys, POLICY_AUD, TEAM_DOMAIN, type Keys } from './helpers.ts';

const ENV = { TEAM_DOMAIN, POLICY_AUD, ALLOWED_EMAILS: ALLOWED, DEV_NO_AUTH: 'false' };
const request = (token?: string, url = 'https://dashboard.example.com/') =>
  new Request(url, { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });

let keys: Keys;
let foreign: Keys;
before(async () => {
  keys = await makeKeys();
  foreign = await makeKeys(); // gleiche kid, anderer Schlüssel
});

test('gültiges Token einer freigegebenen Adresse wird angenommen', async () => {
  assert.deepEqual(await authenticate(request(await keys.sign()), ENV, keys.resolver), { ok: true, email: 'denis@example.com' });
  const adel = await authenticate(request(await keys.sign({ email: 'ADEL@example.com' })), ENV, keys.resolver);
  assert.deepEqual(adel, { ok: true, email: 'adel@example.com' });
});

test('ohne Token kein Zugriff', async () => {
  assert.deepEqual(await authenticate(request(), ENV, keys.resolver), { ok: false, status: 403, reason: 'token_missing' });
});

test('falsche Anwendung, falscher Aussteller, abgelaufen oder fremder Schlüssel werden abgelehnt', async () => {
  const cases: [string, string][] = [
    [await keys.sign(undefined, { audience: 'andere-anwendung' }), 'ERR_JWT_CLAIM_VALIDATION_FAILED'],
    [await keys.sign(undefined, { issuer: 'https://evil.cloudflareaccess.com' }), 'ERR_JWT_CLAIM_VALIDATION_FAILED'],
    [await keys.sign(undefined, { expiresIn: '-1m' }), 'ERR_JWT_EXPIRED'],
    [await foreign.sign(), 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED'],
    ['kein.jwt.token', 'ERR_JWS_INVALID'],
  ];
  for (const [token, reason] of cases) {
    assert.deepEqual(await authenticate(request(token), ENV, keys.resolver), { ok: false, status: 403, reason });
  }
});

test('Token mit symmetrischer Signatur (HS256) wird abgelehnt', async () => {
  const token = await new SignJWT({ email: 'denis@example.com' })
    .setProtectedHeader({ alg: 'HS256', kid: 'test-key-1' })
    .setIssuer(TEAM_DOMAIN).setAudience(POLICY_AUD).setExpirationTime('5m')
    .sign(new TextEncoder().encode('geheim-geheim-geheim-geheim-geheim'));
  const result = await authenticate(request(token), ENV, keys.resolver);
  assert.equal(result.ok, false);
});

test('angemeldet, aber nicht auf der Liste: kein Zugriff', async () => {
  const stranger = await authenticate(request(await keys.sign({ email: 'fremd@example.com' })), ENV, keys.resolver);
  assert.deepEqual(stranger, { ok: false, status: 403, reason: 'email_not_allowed' });
  // Service-Tokens haben keine E-Mail-Adresse.
  const service = await authenticate(request(await keys.sign({ common_name: 'dienst' })), ENV, keys.resolver);
  assert.deepEqual(service, { ok: false, status: 403, reason: 'email_missing' });
});

test('Sprachangabe hinter der Adresse ändert nichts am Zugang', async () => {
  const env = { ...ENV, ALLOWED_EMAILS: 'denis@example.com=de, adel@example.com = bs' };
  assert.equal((await authenticate(request(await keys.sign({ email: 'adel@example.com' })), env, keys.resolver)).ok, true);
  assert.equal((await authenticate(request(await keys.sign({ email: 'denis@example.com' })), env, keys.resolver)).ok, true);
  // Die Sprache ist kein zweiter Weg hinein: "bs" oder "adel@example.com=bs" sind keine Adressen.
  assert.equal((await authenticate(request(await keys.sign({ email: 'bs' })), env, keys.resolver)).ok, false);
  assert.equal((await authenticate(request(await keys.sign({ email: 'fremd@example.com' })), env, keys.resolver)).ok, false);
  assert.equal((await authenticate(request(await keys.sign()), { ...ENV, ALLOWED_EMAILS: '=bs' }, keys.resolver)).ok, false);
});

test('unvollständige Einrichtung sperrt, statt zu öffnen', async () => {
  const token = await keys.sign();
  const broken: [Record<string, string>, string][] = [
    [{ ...ENV, TEAM_DOMAIN: '' }, 'team_domain_missing_or_invalid'],
    [{ ...ENV, TEAM_DOMAIN: 'https://evil.example.com' }, 'team_domain_missing_or_invalid'],
    [{ ...ENV, TEAM_DOMAIN: 'https://x.cloudflareaccess.com/extra' }, 'team_domain_missing_or_invalid'],
    [{ ...ENV, POLICY_AUD: '' }, 'policy_aud_missing'],
    [{ ...ENV, ALLOWED_EMAILS: ' , ' }, 'allowed_emails_missing'],
  ];
  for (const [env, reason] of broken) {
    assert.deepEqual(await authenticate(request(token), env, keys.resolver), { ok: false, status: 503, reason });
  }
});

test('DEV_NO_AUTH gilt nur auf localhost', async () => {
  const dev = { ...ENV, DEV_NO_AUTH: 'true' };
  const local = await authenticate(request(undefined, 'http://localhost:8787/'), dev, keys.resolver);
  assert.equal(local.ok, true);
  const remote = await authenticate(request(undefined, 'https://dashboard.example.com/'), dev, keys.resolver);
  assert.deepEqual(remote, { ok: false, status: 403, reason: 'token_missing' });
  const off = await authenticate(request(undefined, 'http://localhost:8787/'), ENV, keys.resolver);
  assert.equal(off.ok, false);
});

test('#524 (G14): der Schlüsselsatz von Access entsteht je Team-Domain einmal, nicht je Anfrage', () => {
  resetAccessKeysForTests();
  const created: string[] = [];
  const create = (url: URL) => {
    created.push(url.href);
    return (async () => { throw new Error('nicht benutzt'); }) as unknown as Parameters<typeof authenticate>[2] & {};
  };
  const first = accessKeys(TEAM_DOMAIN, create);
  assert.equal(accessKeys(TEAM_DOMAIN, create), first);
  assert.equal(accessKeys(TEAM_DOMAIN, create), first);
  assert.deepEqual(created, [`${TEAM_DOMAIN}/cdn-cgi/access/certs`]);
  const other = accessKeys('https://anderes-team.cloudflareaccess.com', create);
  assert.notEqual(other, first);
  assert.equal(created.length, 2);
  resetAccessKeysForTests();
  assert.notEqual(accessKeys(TEAM_DOMAIN, create), first);
  resetAccessKeysForTests();
});
