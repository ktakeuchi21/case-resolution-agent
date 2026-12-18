import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// @ts-expect-error The deployable Worker is an independent JavaScript module.
import { handlePathwayRequest } from '../hosting/cloudflare-worker.mjs';

const origin = 'https://kaitakeuchi.com', mount = '/projects/pathway';
const frontend = 'https://case-resolution-frontend.onrender.com', backend = 'https://case-resolution-agent.onrender.com';
const token = 'a'.repeat(64), csrf = 'b'.repeat(64);
const policy = "default-src 'self'; script-src 'self'; connect-src 'self' https://gateway.umami.is; frame-ancestors 'none'";
const session = `pathway_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=14400; Secure`;
const request = (path: string, init: RequestInit = {}) => new Request(origin + mount + path, init);
const post = (headers: Record<string, string> = {}) => ({ method: 'POST', headers: {
  Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Sec-Fetch-Site': 'same-origin', ...headers,
}, body: '{"synthetic":true}' });
function upstream(response: () => Response = () => new Response('ok', { headers: { 'Content-Security-Policy': policy } })) {
  const calls: Request[] = [];
  return { calls, fetch: async (url: string, init: RequestInit) => { calls.push(new Request(url, init)); return response(); } };
}

test('mounted homepage canonicalizes without fetching; public assets use only the static origin', async () => {
  const remote = upstream();
  const canonical = await handlePathwayRequest(request(''), remote.fetch);
  assert.equal(canonical.status, 308); assert.equal(canonical.headers.get('Location'), origin + mount + '/'); assert.equal(remote.calls.length, 0);
  for (const path of ['/', '/index.html', '/rag.css', '/rag-catalog.json', '/mark.svg', '/images/agents/access.webp']) {
    const response = await handlePathwayRequest(request(path, { headers: { Cookie: 'portfolio_auth=private; pathway_session=' + token, Authorization: 'Bearer private' } }), remote.fetch);
    const forwarded = remote.calls.at(-1)!;
    assert.equal(response.status, 200); assert.equal(forwarded.url, frontend + path);
    assert.equal(forwarded.headers.get('Cookie'), null); assert.equal(forwarded.headers.get('Authorization'), null);
    assert.equal(response.headers.get('Content-Security-Policy'), policy);
  }
  const head = await handlePathwayRequest(request('/rag.css', { method: 'HEAD' }), remote.fetch);
  assert.equal(head.body, null); assert.equal(remote.calls.at(-1)!.method, 'HEAD');
});

test('the published RAG module chain is covered without exposing the unrelated legacy app', async () => {
  const remote = upstream(), checked = new Set<string>();
  async function check(path: string): Promise<void> {
    if (checked.has(path)) return;
    checked.add(path);
    assert.equal((await handlePathwayRequest(request(path), remote.fetch)).status, 200, path);
    const source = readFileSync('web' + path, 'utf8');
    for (const match of source.matchAll(/^import\s+.+?from\s+['"](\.[^'"]+)['"]/gm)) {
      await check(new URL(match[1]!, 'https://assets.invalid' + path).pathname);
    }
  }
  await check('/rag-app.js');
  assert(checked.has('/hosting.js')); assert(checked.has('/rag-walkthrough.js'));
  assert.equal((await handlePathwayRequest(request('/app.js'), remote.fetch)).status, 404);
});

test('fixed mount and path allowlists reject collisions, encoded escapes, host changes and other APIs', async () => {
  const remote = upstream();
  const denied = [
    origin + '/projects/pathway-other/', origin + '/projects/pathways/', origin + '/projects/',
    'http://kaitakeuchi.com' + mount + '/', 'https://attacker.invalid' + mount + '/',
    origin + mount + '/%2fapi/rag/session', origin + mount + '/%5capi/rag/session',
    origin + mount + '/api/session', origin + mount + '/api/rag/retrieve',
    origin + mount + '/api/rag/prepare-evaluation', origin + mount + '/api/rag/catalog',
    origin + mount + '/.env', origin + mount + '/rag-app.js/extra',
  ];
  for (const url of denied) assert.equal((await handlePathwayRequest(new Request(url), remote.fetch)).status, 404, url);
  assert.equal((await handlePathwayRequest(request('/rag.css?' + 'q'.repeat(1025)), remote.fetch)).status, 414);
  assert.equal(remote.calls.length, 0);
});

test('each API route permits only its implemented method and targets the backend directly', async () => {
  const remote = upstream();
  for (const [path, method] of [
    ['/api/rag/session', 'GET'], ['/api/rag/conversation?id=synthetic', 'GET'], ['/healthz', 'GET'],
    ['/api/rag/start', 'POST'], ['/api/rag/configure', 'POST'], ['/api/rag/send', 'POST'], ['/api/rag/feedback', 'POST'],
  ]) {
    assert.equal((await handlePathwayRequest(request(path!, method === 'POST' ? post() : {}), remote.fetch)).status, 200);
    assert.equal(remote.calls.at(-1)!.url, backend + path);
  }
  for (const [path, init] of [['/api/rag/session', post()], ['/api/rag/send', {}], ['/api/rag/conversation', { method: 'HEAD' }], ['/rag.css', post()], ['/healthz', post()]] as const) {
    const before = remote.calls.length;
    assert.equal((await handlePathwayRequest(request(path, init), remote.fetch)).status, 405);
    assert.equal(remote.calls.length, before);
  }
});

test('origin and fetch metadata checks block cross-site API access while preserving public document links', async () => {
  const remote = upstream();
  const blockedHeaders: Record<string, string>[] = [{ Origin: 'https://attacker.invalid' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }];
  for (const headers of blockedHeaders) {
    assert.equal((await handlePathwayRequest(request('/api/rag/session', { headers }), remote.fetch)).status, 403);
  }
  const missingOrigin = post(); delete (missingOrigin.headers as Record<string, string>).Origin;
  assert.equal((await handlePathwayRequest(request('/api/rag/start', missingOrigin), remote.fetch)).status, 403);
  assert.equal((await handlePathwayRequest(request('/api/rag/send', post({ Origin: 'https://kaitakeuchi.com.attacker.invalid' })), remote.fetch)).status, 403);
  assert.equal((await handlePathwayRequest(request('/rag-app.js', { headers: { 'Sec-Fetch-Site': 'cross-site' } }), remote.fetch)).status, 403);
  assert.equal(remote.calls.length, 0);
  assert.equal((await handlePathwayRequest(request('/', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } }), remote.fetch)).status, 200);
  assert.equal((await handlePathwayRequest(request('/api/rag/session'), remote.fetch)).status, 200);
});

test('API forwarding preserves CSRF, origin and JSON while discarding unrelated credentials', async () => {
  const remote = upstream();
  const response = await handlePathwayRequest(request('/api/rag/send', post({
    Cookie: `portfolio_auth=private; analytics=private; pathway_session=${token}; another=private`,
    Authorization: 'Bearer private', Referer: 'https://private.invalid/secret', 'X-Forwarded-Host': 'attacker.invalid',
    'X-Private-Header': 'private', Accept: 'application/x-ndjson',
  })), remote.fetch);
  assert.equal(response.status, 200);
  const forwarded = remote.calls[0]!;
  assert.equal(forwarded.headers.get('Cookie'), 'pathway_session=' + token);
  assert.equal(forwarded.headers.get('Origin'), origin); assert.equal(forwarded.headers.get('X-CSRF-Token'), csrf);
  assert.equal(forwarded.headers.get('Accept'), 'application/x-ndjson'); assert.equal(forwarded.headers.get('Content-Type'), 'application/json');
  for (const name of ['Authorization', 'Referer', 'X-Forwarded-Host', 'X-Private-Header']) assert.equal(forwarded.headers.get(name), null);
  assert.equal(await forwarded.text(), '{"synthetic":true}');
  assert.equal(forwarded.redirect, 'manual'); assert.equal(forwarded.cache, 'no-store');
});

test('malformed or ambiguous session cookies and invalid POST headers fail before any subrequest', async () => {
  const remote = upstream();
  for (const cookie of ['pathway_session=invalid', `pathway_session=${token}; pathway_session=${token}`, `pathway_session =${token}`]) {
    assert.equal((await handlePathwayRequest(request('/api/rag/session', { headers: { Cookie: cookie } }), remote.fetch)).status, 400);
  }
  for (const [headers, status] of [
    [{ 'X-CSRF-Token': 'invalid' }, 403], [{ 'Content-Type': 'text/plain' }, 415], [{ 'Content-Length': '12001' }, 413],
  ] as const) assert.equal((await handlePathwayRequest(request('/api/rag/send', post(headers)), remote.fetch)).status, status);
  assert.equal(remote.calls.length, 0);
});

test('session responses keep host-only secure cookies scoped to the mounted app and omit CORS', async () => {
  const remote = upstream(() => {
    const headers = new Headers({ 'Set-Cookie': session, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Credentials': 'true' });
    headers.append('Set-Cookie', 'unrelated=private; Domain=example.invalid');
    return new Response('{}', { headers });
  });
  const response = await handlePathwayRequest(request('/api/rag/session'), remote.fetch);
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers.getSetCookie(), [`pathway_session=${token}; Path=${mount}/; HttpOnly; Secure; SameSite=Strict; Max-Age=14400`]);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null); assert.equal(response.headers.get('Access-Control-Allow-Credentials'), null);
  const staticResponse = await handlePathwayRequest(request('/'), remote.fetch);
  assert.equal(staticResponse.headers.get('Set-Cookie'), null);
});

test('unexpected cookie domains, weakened attributes, duplicates and malformed values fail closed', async () => {
  for (const cookie of [
    session + '; Domain=case-resolution-agent.onrender.com', session + '; Domain=kaitakeuchi.com',
    session.replace('; Secure', ''), session.replace('HttpOnly', 'HttpOnly=false'),
    session.replace('SameSite=Strict', 'SameSite=None'), session.replace('Path=/', 'Path=/other'),
    session.replace(token, 'invalid'), session.replace('Max-Age=14400', 'Max-Age=31536000'), session + '; Path=/',
  ]) {
    const remote = upstream(() => new Response('{}', { headers: { 'Set-Cookie': cookie } }));
    const response = await handlePathwayRequest(request('/api/rag/session'), remote.fetch);
    assert.equal(response.status, 502, cookie); assert.equal(response.headers.get('Set-Cookie'), null);
  }
  const duplicate = upstream(() => { const headers = new Headers(); headers.append('Set-Cookie', session); headers.append('Set-Cookie', session); return new Response('{}', { headers }); });
  assert.equal((await handlePathwayRequest(request('/api/rag/session'), duplicate.fetch)).status, 502);
});

test('API and health responses cannot be cached even if an upstream supplies a public cache header', async () => {
  const remote = upstream(() => new Response('{}', { headers: { 'Cache-Control': 'public, max-age=3600', 'Content-Security-Policy': policy, 'Strict-Transport-Security': 'max-age=31536000' } }));
  for (const path of ['/api/rag/session', '/healthz']) {
    const response = await handlePathwayRequest(request(path), remote.fetch);
    assert.equal(remote.calls.at(-1)!.cache, 'no-store'); assert.equal(remote.calls.at(-1)!.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Cache-Control'), 'no-store'); assert.equal(response.headers.get('Pragma'), 'no-cache');
    assert.equal(response.headers.get('Content-Security-Policy'), policy);
    assert.equal(response.headers.get('Strict-Transport-Security'), null);
  }
  assert.equal((await handlePathwayRequest(request('/rag.css'), remote.fetch)).headers.get('Cache-Control'), 'public, max-age=3600');
});

test('NDJSON progress is delivered before upstream completion without buffering the response', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; controller.enqueue(encoder.encode('{"type":"stage"}\n')); } });
  const remote = upstream(() => new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson', 'X-Accel-Buffering': 'no' } }));
  const response = await handlePathwayRequest(request('/api/rag/send', post({ Accept: 'application/x-ndjson' })), remote.fetch);
  const reader = response.body!.getReader(), first = await reader.read();
  assert.equal(first.done, false); assert.equal(decoder.decode(first.value), '{"type":"stage"}\n');
  assert.equal(response.headers.get('X-Accel-Buffering'), 'no'); assert.equal(response.headers.get('Content-Type'), 'application/x-ndjson');
  controller.enqueue(encoder.encode('{"type":"result"}\n')); controller.close();
  assert.equal(decoder.decode((await reader.read()).value), '{"type":"result"}\n'); assert.equal((await reader.read()).done, true);
});

test('upstream redirects and network errors are contained without exposing destinations or private errors', async () => {
  for (const destination of ['https://attacker.invalid/', backend + '/api/rag/session', frontend + '/unapproved']) {
    const remote = upstream(() => new Response(null, { status: 302, headers: { Location: destination } }));
    const response = await handlePathwayRequest(request('/api/rag/session'), remote.fetch);
    assert.equal(response.status, 502); assert.equal(response.headers.get('Location'), null); assert.equal(remote.calls.length, 1);
  }
  const response = await handlePathwayRequest(request('/api/rag/session'), async () => { throw new Error('secret upstream configuration'); });
  assert.equal(response.status, 502); assert(!((await response.text()).includes('secret')));
  const cached = upstream(() => new Response(null, { status: 304, headers: { ETag: 'published' } }));
  assert.equal((await handlePathwayRequest(request('/rag.css'), cached.fetch)).status, 304);
});

test('deployment is confined to the exact portfolio mount with logging and alternate public URLs disabled', () => {
  const config = JSON.parse(readFileSync('hosting/wrangler-chat.jsonc', 'utf8'));
  assert.equal(config.name, 'pathway-chat');
  assert.equal(config.main, 'cloudflare-chat.mjs');
  assert.equal(config.workers_dev, false); assert.equal(config.preview_urls, false); assert.equal(config.logpush, false);
  assert.equal(config.observability.enabled, false); assert.equal(config.upload_source_maps, false);
  assert.deepEqual(config.routes, [
    { pattern: origin + mount, zone_name: 'kaitakeuchi.com' }, { pattern: origin + mount + '/*', zone_name: 'kaitakeuchi.com' },
  ]);
  assert(!('kv_namespaces' in config)); assert(!('r2_buckets' in config)); assert(!('durable_objects' in config));
});

test('only the native chat Worker handles traffic and its asset binding cannot serve the full build', () => {
  const fallback = JSON.parse(readFileSync('hosting/wrangler.jsonc', 'utf8'));
  const current = JSON.parse(readFileSync('hosting/wrangler-chat.jsonc', 'utf8'));
  assert.equal(fallback.name, 'pathway-portfolio');
  assert.equal(current.account_id, fallback.account_id);
  assert.deepEqual(fallback.routes, []);
  for (const key of ['workers_dev', 'preview_urls', 'upload_source_maps', 'logpush']) assert.equal(fallback[key], false);
  assert.equal(fallback.observability.enabled, false);
  assert.deepEqual(current.assets, {
    directory: '../dist/worker-assets', binding: 'ASSETS', run_worker_first: true, html_handling: 'none',
  });
  assert.equal(current.hyperdrive.length, 1);
  assert.equal(current.hyperdrive[0].binding, 'PATHWAY_DB');
  assert.match(current.hyperdrive[0].id, /^(?!0{32}$)[a-f0-9]{32}$/);
  assert.equal(current.limits.cpu_ms, 100);
  assert.equal(current.placement.region, 'aws:us-west-2');
  assert.deepEqual(Object.keys(current.vars).sort(), [
    'NODE_ENV', 'PATHWAY_DATABASE_PROFILE', 'PATHWAY_LIVE_GENERATION', 'PATHWAY_PROVIDER_DAILY_REQUESTS',
    'PATHWAY_PROVIDER_SESSION_REQUESTS', 'PATHWAY_RAG_DAILY_REQUESTS', 'PATHWAY_RAG_MODEL', 'PATHWAY_RAG_REASONING',
  ]);
  assert.equal(current.vars.PATHWAY_PROVIDER_SESSION_REQUESTS, '40');
  assert.equal(current.vars.PATHWAY_RAG_DAILY_REQUESTS, '1000');
});
