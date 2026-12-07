# Pathway on the portfolio domain

The Cloudflare Worker mounts the interactive synthetic app at
`https://kaitakeuchi.com/projects/pathway/`. The path without a trailing slash
redirects to this canonical address. Use the trailing slash in links that include
query parameters: Cloudflare's exact no-slash route does not match a query string.

The existing Cloudflare zone must proxy `kaitakeuchi.com`. These two routes take
precedence only for the Pathway mount; the rest of the portfolio keeps its current
host. They require no DNS migration, database migration, new storage, plan upgrade,
or additional model calls.

## Request handling

- Published RAG assets go to `case-resolution-frontend.onrender.com`. The explicit
  allowlist includes the current module chain, catalog, portraits and favicon.
- Session, conversation, start, configure, send and feedback requests go directly
  to `case-resolution-agent.onrender.com`. Health checks use that origin too.
  Other APIs, including ingestion and evaluation preparation, are not exposed.
- The Worker preserves the browser's `Origin`; the backend must trust exactly
  `https://kaitakeuchi.com` for its RAG endpoints. POST requests still require the
  existing CSRF token. No CORS permission is added.
- Only `pathway_session` reaches the API. Portfolio cookies, authorization and
  referrer headers are discarded. The returned session cookie remains host-only,
  HttpOnly, Secure and SameSite=Strict, with `Path=/projects/pathway/` and its
  existing four-hour maximum age. Unexpected domains or weaker session cookies
  fail closed. Static assets never receive or set cookies through the Worker.
- API requests and responses bypass caches. NDJSON response bodies pass through
  as streams, so progress does not wait for answer completion. The existing
  backend can still need time to wake up; the static homepage loads separately.
- Upstream security headers, including Content Security Policy, are preserved.
  HSTS stays under the portfolio's Cloudflare policy because it applies to the
  entire hostname, not just the Pathway path.
  Upstream redirects fail closed. External links can navigate to the public
  homepage; cross-site API and asset subrequests are rejected.

This Worker has no data-store bindings and does not log or persist request bodies.
Workers Logs, Logpush, source-map uploads, `workers.dev` and preview URLs are
disabled in the checked-in configuration. Existing Cloudflare/Render service
telemetry is separate from application logging.

## Verify and release

From the repository root:

```sh
node --test tests/pathway-edge.test.ts
npm run typecheck
npx wrangler deploy --config hosting/wrangler.jsonc --dry-run
```

The tests use mock upstreams and make no network or model calls. They cover fixed
routing, the real frontend module dependency chain, origin/CSRF protections,
cookie isolation, response headers, and delivery of a stream's first chunk before
its final chunk exists.

Deploy the relative-asset frontend and the exact-origin backend support before
activating the Worker. Use the existing authorized Cloudflare account:

```sh
npx wrangler deploy --config hosting/wrangler.jsonc
```

Then verify the canonical redirect, static assets, session cookie scope, all three
scenarios, a retained synthetic response stream, and conversation reload at the
public URL. Keep testing within existing request limits. Check that a non-Pathway
portfolio page still resolves through its existing host.

Rollback removes only this Worker's two route assignments or restores a previously
verified Worker version. The original Render URLs remain available. Do not change
the portfolio DNS records or another Worker's routes as part of rollback.

Cloudflare references: [route matching](https://developers.cloudflare.com/workers/configuration/routing/routes/),
[request cache and redirect controls](https://developers.cloudflare.com/workers/runtime-apis/request/),
[Set-Cookie handling](https://developers.cloudflare.com/workers/runtime-apis/headers/),
and [Workers Logs configuration](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
