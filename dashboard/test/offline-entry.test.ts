import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker, { resetStateForTests } from '../src/index.ts';

const mock = 'http://127.0.0.1:8799';
const bindings = {
  DEV_NO_AUTH: 'true', AIRTABLE_API_URL: mock,
  AIRTABLE_TOKEN: 'not-the-fixture', AIRTABLE_BASE_ID: 'not-the-fixture',
  N8N_API_KEY: 'not-a-key', N8N_API_URL: 'https://n8n.invalid',
  LIVEKIT_API_KEY: 'not-a-key', LIVEKIT_API_SECRET: 'not-a-secret', LIVEKIT_URL: 'https://livekit.invalid',
  APIFY_TOKEN: 'not-a-key', STRIPE_API_KEY: 'not-a-key',
  ASSETS: { async fetch() { return new Response('fixture'); } },
};

test('default worker rejects non-local or unapproved requests before fetching', async (t) => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
  const assets = t.mock.method(bindings.ASSETS, 'fetch');
  for (const [origin, changes] of [
    ['https://dashboard.invalid', {}], ['http://localhost', { DEV_NO_AUTH: undefined }],
    ['http://localhost', { AIRTABLE_API_URL: 'https://api.invalid' }],
    ['http://localhost', { AIRTABLE_API_URL: 'http://127.0.0.1:8800' }],
  ] as const) {
    const response = await worker.fetch(new Request(origin + '/api/summary'), { ...bindings, ...changes });
    assert.equal(response.status, 503);
  }
  assert.equal(outbound.mock.callCount(), 0);
  assert.equal(assets.mock.callCount(), 0);
});

test('default worker drops provider bindings and allows only fixture fetches with redirects disabled', async (t) => {
  resetStateForTests();
  let rejectRedirect = false;
  const outbound = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, mock);
    assert.ok(url.pathname.startsWith('/v0/VC_LOCAL_FIXTURE/'));
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer vc-local-placeholder');
    assert.equal(init?.redirect, 'error');
    if (rejectRedirect) throw new TypeError('mock: redirect rejected');
    return Response.json({ records: [] });
  });
  const live = await worker.fetch(new Request('http://localhost/api/live'), bindings);
  assert.equal(live.status, 200);
  const providers = await live.json() as Record<string, { code: string }>;
  for (const id of ['livekit', 'n8n', 'apify', 'stripe']) assert.equal(providers[id].code, 'not_configured');
  assert.equal(outbound.mock.callCount(), 0);

  const summary = new Request('http://127.0.0.1/api/summary');
  assert.equal((await worker.fetch(summary, bindings)).status, 200);
  assert.ok(outbound.mock.callCount() > 0);
  resetStateForTests();
  outbound.mock.resetCalls();
  rejectRedirect = true;
  assert.equal((await worker.fetch(summary, bindings)).status, 502);
  assert.equal(outbound.mock.callCount(), 1);
});
