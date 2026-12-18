// Fixed same-origin mount for the public, synthetic Pathway application.
// No bindings, credentials, content logging, model calls, or body persistence.
const publicOrigin = 'https://kaitakeuchi.com';
const mount = '/projects/pathway';
export const staticOrigin = 'https://case-resolution-frontend.onrender.com';
export const apiOrigin = 'https://case-resolution-agent.onrender.com';
export const staticPaths = new Set([
  '/', '/index.html', '/mark.svg', '/rag.css', '/rag-app.js', '/rag-activity.js',
  '/rag-walkthrough.js', '/rag-catalog.json', '/analytics.js', '/analytics-config.js',
  '/hosting.js', '/vendor/umami.js', '/images/agents/access.webp',
  '/images/agents/documentation.webp', '/images/agents/fulfillment.webp',
]);
const apiMethods = new Map([
  ['/api/rag/session', 'GET'], ['/api/rag/conversation', 'GET'],
  ['/api/rag/start', 'POST'], ['/api/rag/configure', 'POST'],
  ['/api/rag/send', 'POST'], ['/api/rag/feedback', 'POST'], ['/healthz', 'GET'],
]);
const responseHeaders = [
  'content-type', 'content-encoding', 'cache-control', 'etag', 'last-modified', 'vary',
  'content-security-policy', 'x-content-type-options', 'referrer-policy',
  'permissions-policy', 'x-frame-options',
  'retry-after', 'x-accel-buffering',
];
const tokenPattern = /^[a-f0-9]{64}$/;

function failure(status, message, extra = {}) {
  return new Response(JSON.stringify({ error: message }), { status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extra,
  } });
}

function sessionCookie(raw) {
  if (!raw) return '';
  const matches = raw.split(';').map(part => part.trim()).filter(part => part.split('=', 1)[0].trim() === 'pathway_session');
  if (!matches.length) return '';
  if (matches.length !== 1 || !/^pathway_session=[a-f0-9]{64}$/.test(matches[0])) return null;
  return matches[0];
}

function cookieValues(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  if (typeof headers.getAll === 'function') return headers.getAll('Set-Cookie');
  // A combined Set-Cookie value is not split on commas: Expires contains one.
  return headers.has('Set-Cookie') ? [headers.get('Set-Cookie')] : [];
}

function scopedCookie(raw) {
  const [nameValue, ...parts] = raw.split(';').map(part => part.trim());
  if (!nameValue.startsWith('pathway_session=')) return undefined;
  const token = nameValue.slice('pathway_session='.length);
  if (!tokenPattern.test(token)) return null;
  const attributes = new Map();
  for (const part of parts) {
    const separator = part.indexOf('=');
    const name = (separator < 0 ? part : part.slice(0, separator)).toLowerCase();
    const value = separator < 0 ? null : part.slice(separator + 1);
    if (!['path', 'httponly', 'secure', 'samesite', 'max-age', 'expires'].includes(name) || attributes.has(name)) return null;
    attributes.set(name, value);
  }
  // Host-only cookies keep a backend Domain from affecting the portfolio host.
  if (attributes.get('path') !== '/' || attributes.get('httponly') !== null ||
      attributes.get('secure') !== null || attributes.get('samesite')?.toLowerCase() !== 'strict') return null;
  const maxAge = attributes.get('max-age');
  if (!/^\d{1,5}$/.test(maxAge ?? '') || Number(maxAge) > 14400) return null;
  const expires = attributes.get('expires');
  if (attributes.has('expires') && (typeof expires !== 'string' || !Number.isFinite(Date.parse(expires)))) return null;
  return `pathway_session=${token}; Path=${mount}/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}` + (expires ? `; Expires=${expires}` : '');
}

// The active Worker supplies a local dispatcher. Only the fallback uses network fetch.
export async function handlePathwayRequest(request, fetchUpstream = fetch) {
  const url = new URL(request.url);
  if (url.origin !== publicOrigin || (url.pathname !== mount && !url.pathname.startsWith(mount + '/'))) return failure(404, 'This page is unavailable.');
  if (request.url.length > 2048 || url.pathname.length > 256 || url.search.length > 1024) return failure(414, 'Request URL is too long.');
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== publicOrigin) return failure(403, 'Request origin is not allowed.');
  const path = url.pathname.slice(mount.length) || '/';
  const isApi = apiMethods.has(path), isStatic = staticPaths.has(path);
  if (!isApi && !isStatic) return failure(404, 'This page is unavailable.');
  const allowed = isApi ? [apiMethods.get(path)] : ['GET', 'HEAD'];
  if (!allowed.includes(request.method)) return failure(405, 'Method not allowed.', { Allow: allowed.join(', ') });
  const site = request.headers.get('Sec-Fetch-Site');
  // Public links can navigate to the homepage. Cross-site subrequests cannot use it as an API.
  const publicNavigation = !isApi && ['/', '/index.html'].includes(path) && request.headers.get('Sec-Fetch-Mode') === 'navigate';
  if (site === 'cross-site' && !publicNavigation) return failure(403, 'Cross-site requests are not allowed.');
  if (request.method === 'POST' && origin !== publicOrigin) return failure(403, 'Request origin is required.');
  if (url.pathname === mount) {
    return new Response(null, { status: 308, headers: { Location: publicOrigin + mount + '/' + url.search, 'Cache-Control': 'no-store' } });
  }

  const headers = new Headers();
  const accept = request.headers.get('Accept');
  if (accept && accept.length <= 1024) headers.set('Accept', accept);
  if (origin) headers.set('Origin', origin);
  if (['same-origin', 'same-site', 'none'].includes(site)) headers.set('Sec-Fetch-Site', site);
  if (isApi) {
    const cookie = sessionCookie(request.headers.get('Cookie'));
    if (cookie === null) return failure(400, 'Invalid demo session cookie.');
    if (cookie) headers.set('Cookie', cookie);
    headers.set('Cache-Control', 'no-store');
    if (request.method === 'POST') {
      const csrf = request.headers.get('X-CSRF-Token');
      if (!tokenPattern.test(csrf ?? '')) return failure(403, 'Request verification failed.');
      const contentType = request.headers.get('Content-Type');
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType ?? '')) return failure(415, 'Send JSON with the supported content type.');
      const length = request.headers.get('Content-Length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > 12000)) return failure(413, 'Request is too large.');
      headers.set('X-CSRF-Token', csrf);
      headers.set('Content-Type', contentType);
    }
  } else {
    for (const name of ['If-None-Match', 'If-Modified-Since']) {
      const value = request.headers.get(name);
      if (value && value.length <= 1024) headers.set(name, value);
    }
  }

  let upstream;
  try {
    upstream = await fetchUpstream((isApi ? apiOrigin : staticOrigin) + path + url.search, {
      method: request.method, headers, redirect: 'manual', signal: request.signal,
      ...(isApi ? { cache: 'no-store' } : {}),
      ...(request.method === 'POST' ? { body: request.body, duplex: 'half' } : {}),
    });
  } catch { return failure(502, 'Pathway is temporarily unavailable. Please try again.'); }
  const discard = () => { void upstream.body?.cancel().catch(() => {}); };
  // Neither origin currently needs redirects. Fail closed instead of forwarding a
  // session, request body, or Location to an unrelated host or unapproved path.
  if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
    discard(); return failure(502, 'Pathway returned an unsupported redirect.');
  }
  const outgoing = new Headers();
  for (const name of responseHeaders) if (upstream.headers.has(name)) outgoing.set(name, upstream.headers.get(name));
  if (isApi) {
    const cookies = cookieValues(upstream.headers).map(scopedCookie).filter(value => value !== undefined);
    if (cookies.length > 1 || cookies.includes(null)) {
      discard(); return failure(502, 'Pathway returned an invalid demo session.');
    }
    if (cookies[0]) outgoing.set('Set-Cookie', cookies[0]);
    outgoing.set('Cache-Control', 'no-store');
    outgoing.set('Pragma', 'no-cache');
    outgoing.set('Expires', '0');
  }
  // Keep the original stream: activity records reach the browser before generation finishes.
  return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outgoing });
}

export default { fetch(request) { return handlePathwayRequest(request); } };
