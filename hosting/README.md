# Pathway on the portfolio domain

The [public synthetic demo](https://kaitakeuchi.com/projects/pathway/) runs on
Cloudflare Workers. The [deployment guide](cloudflare-chat.md) covers the active
Worker, database connection, checks and rollback.

| File | Purpose |
| --- | --- |
| [wrangler-chat.jsonc](wrangler-chat.jsonc) | Active `pathway-chat` Worker and its two HTTPS routes |
| [cloudflare-chat.mjs](cloudflare-chat.mjs) | Chat API, Hyperdrive and static asset dispatcher |
| [prepare-assets.mjs](prepare-assets.mjs) | Verify and copy only the permitted files from a fresh build |
| [check-chat.mjs](check-chat.mjs) | Exercise the bundled Worker against a disposable local database and simulated model |
| [cloudflare-worker.mjs](cloudflare-worker.mjs) | Common request policy and fallback proxy implementation |
| [wrangler.jsonc](wrangler.jsonc) | Inactive `pathway-portfolio` proxy with no routes |

## Public request policy

The exact path `/projects/pathway` redirects to `/projects/pathway/`. Include
the trailing slash when linking with a query string. Cloudflare's exact route
does not match query strings on the no-slash path. Only the Pathway mount on
`kaitakeuchi.com` is served by this Worker. The rest of the site keeps its host.

The allowlist covers the homepage, 14 public files, health, session,
conversation, start, configure, send and feedback. Other APIs, including
ingestion and evaluation preparation, are not exposed. External links can
navigate to the homepage. Cross-site API and asset requests are rejected.
POST requests require the exact portfolio origin, JSON and the CSRF token.

Only the Pathway cookie reaches the API. It is host-only, HttpOnly, Secure and
SameSite=Strict with a four-hour lifetime and `Path=/projects/pathway/`.
Portfolio cookies, authorization, referrer and client-supplied address headers
are discarded. The native handler uses the Cloudflare connection address for
the existing hashed rate limit. Static files do not receive session cookies.

API responses bypass caches. Progress streams pass through without buffering.
The Worker applies the application's content security and framing policies.
HSTS stays under the portfolio's policy because it applies to the entire host.
Worker logs, Logpush, source-map uploads, public preview links and
`workers.dev` are disabled in both configurations. Hosted platform telemetry
is separate.

See Cloudflare's [route matching](https://developers.cloudflare.com/workers/configuration/routing/routes/),
[request controls](https://developers.cloudflare.com/workers/runtime-apis/request/),
[response header handling](https://developers.cloudflare.com/workers/runtime-apis/headers/)
and [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
