# Cloudflare chat deployment

The [live demo](https://kaitakeuchi.com/projects/pathway/) switched to
`pathway-chat` on December 18, 2026 at 17:02 UTC. Worker version
`ff4ab088-9465-4141-8808-37f230c1f353` serves both Pathway routes.
The [active configuration](wrangler-chat.jsonc) uses the existing Workers
Paid subscription. No subscription, DNS, database schema or model budget
changed. The original Render services and their proxy were retained as a
rollback option. Confirm their health before moving any traffic back.

## Cutover checks

Before assigning routes, a private service binding exercised the deployed
Worker. All three scenarios, a contextual follow-up and an unsent email draft
completed with eligible source citations. Duplicate sends, a second browser
session, a wrong CSRF token and reloads exercised the existing controls.
All 14 asset files matched the verified build.

At the public URL, the same five synthetic questions produced the following
client timings. These are individual observations, not service guarantees.

| Example | First progress | Complete |
| --- | ---: | ---: |
| Missing document | 343 ms | 2.104 s |
| Contextual follow-up | 312 ms | 2.626 s |
| Unsent email draft | 361 ms | 2.682 s |
| Benefit verification | 420 ms | 2.695 s |
| Shipment status | 336 ms | 1.952 s |

The median completion was 2.626 seconds. Warm reply times were similar to
the Render baseline. The change removes the sleeping Render service from
startup. A pre-migration browser session reopened its two replies and
citations after the switch. A fresh browser question returned two sources and stayed saved once
after refresh. Public HTML included Cloudflare's challenge script in addition
to the verified markup. Other assets matched the build byte for byte. The
canonical redirect, hidden API restrictions and portfolio homepage also passed.

After 16 minutes without test traffic, the first Cloudflare health request
took 678 ms and the immediate repeat took 253 ms. The next synthetic question
showed progress in 645 ms and finished in 3.316 seconds. It cited the request
and inventory and reloaded exactly once. This measures elapsed time between
test requests. Other visitors may also have used the demo. The Worker
overview showed 144 invocations and zero errors at the final dashboard check.

## Render baseline on December 18, 2026

At [release da4f5c8](https://github.com/ktakeuchi21/case-resolution-agent/commit/da4f5c890d15e68bed75c80d4e9366bbe5cbf851),
five synthetic chat turns across all three scenarios completed and reloaded
with their cited sources. With the service warm, the first progress event took
146–318 ms. Completed replies took 1.66–3.15 seconds with a median of 2.36
seconds. These timings include the public portfolio proxy.

After leaving the site idle for over 15 minutes, one public health check took
12.37 seconds and the immediate repeat took 0.12 seconds. Both returned HTTP
200 and neither used the model. This sample is consistent with
[Render's free service startup behavior](https://render.com/docs/free#spinning-down-on-idle).
At cutover, another Render health request timed out after 90 seconds.
The retained Render API later returned HTTP 503 during a wake-up attempt.
After a restart of the existing release, the first checks still showed
`hibernate-wake-error` on Render and HTTP 200 from the Cloudflare API.
Prefer a verified Cloudflare version for rollback while Render is unhealthy.

## Runtime

Cloudflare serves the 14 public files and runs the chat API. The existing
proxy handler still validates the mount, origin, method, headers and cookie.
Its internal routing callback sends assets to the asset binding and API calls
to a request-local Node adapter. Neither path makes a network request to Render.
Only the six chat endpoints and the health check are exposed. The application
continues to use the existing synthetic Supabase corpus, conversations, provider
request counters and server-side generation. No data migration is required.

The Worker uses a transaction for two shared concurrency slots and the same
conversation lock key as Render. Each request takes at most one slot. Progress
writes commit separately so a second request can read a pending answer.
[Hyperdrive pools by transaction](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/),
so the Worker uses transaction-scoped locks. The public entry point refuses
generation when the expected embeddings are incomplete. Keep indexing and
maintenance outside the Worker.

## Reproduce the offline checks

Use Node 24, the locked project dependencies and the
[local PostgreSQL and pgvector versions](../docs/persistence-runbook.md).
Set `PATHWAY_PG_BIN` to the PostgreSQL bin directory. The test builds a
temporary cluster, runs migrations, uses synthetic vectors and mock model
responses, then stops and removes only that cluster. No cloud sign-in or
model key is needed.

```sh
npm run typecheck
npm test
npm run build
node hosting/prepare-assets.mjs
tools="$(mktemp -d)"
npm install --prefix "$tools" --no-audit --no-fund --ignore-scripts wrangler@4.176.0 miniflare@5.20261216.0
WRANGLER_SEND_METRICS=false "$tools/node_modules/.bin/wrangler" deploy \
  --config hosting/wrangler-chat.jsonc --dry-run --outdir "$tools/bundle"
node hosting/check-chat.mjs "$tools/bundle/cloudflare-chat.js" "$tools"
```

The asset script requires a fresh build and checks each public file against the
build manifest. The runtime test covers all three scenarios, early streamed
progress, duplicate submissions, session isolation, CSRF, reload, an upstream
outage, explicit retry, both request caps, capacity recovery and a missing
embedding. Three simulated failure events are expected. These checks do not
measure hosted CPU, network latency, TLS or the real Hyperdrive pool.

## Operating settings

- `PATHWAY_DB` binds to Hyperdrive configuration `pathway-runtime`. It uses
  the Oregon project's [direct Supabase endpoint](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/supabase/)
  with the restricted `pathway_app` login. SQL result caching is disabled.
  The soft origin connection cap is 10. [Full TLS verification](https://developers.cloudflare.com/hyperdrive/configuration/tls-ssl-certificates-for-hyperdrive/)
  checks the hostname and the [reviewed certificate authority](../config/README.md).
  The fallback continues to use its original session pooler.
- The Worker uses [Oregon placement](https://developers.cloudflare.com/workers/configuration/placement/)
  near the database and a [CPU limit](https://developers.cloudflare.com/workers/platform/limits/)
  of 100 ms per request. CPU time excludes network wait. This configuration
  uses the existing account's plan. Check usage before changing limits.
- `OPENAI_API_KEY` is an encrypted production Worker secret. Configuration
  files contain no model key or database password. The existing durable
  counters still cover both services, with at most 1,000 provider requests
  per UTC day and 40 per session for chat. A single turn can use more than
  one provider request.

## Release and rollback

Run the offline checks above first. For an isolated rehearsal, copy the active
configuration locally, give the copy a distinct Worker name, clear its routes
and keep public previews disabled. Test through a private service binding.
Use only authorized server credentials and synthetic questions.

For an authorized release to the current Worker, capture the current version
and route assignments. Deploy the reviewed build and preserve the existing
encrypted secret. Keep the two route patterns and production bindings intact.

```sh
"$tools/node_modules/.bin/wrangler" deployments list --name pathway-chat
"$tools/node_modules/.bin/wrangler" deploy --config hosting/wrangler-chat.jsonc
```

Check the [public health endpoint](https://kaitakeuchi.com/projects/pathway/healthz)
for `worker-chat-v1`, then verify the canonical redirect, static files,
session isolation, public chat, previously saved turns and a non-Pathway
page. Check for aggregate Worker errors when metrics are available. Health
alone does not test the model.

For a Worker regression, restore a verified previous version of `pathway-chat`
with the same bindings. To revert hosting, first verify Render readiness and
the two service origins. Reassign **only** the exact Pathway routes from
[wrangler-chat.jsonc](wrangler-chat.jsonc) to `pathway-portfolio`. Its
pre-cutover version is `d27db317-e0b7-49ac-ac9e-12896259975f`. Keep the
checked-in route lists aligned with the selected Worker before another
deployment. Verify the original session and the portfolio homepage again.
No schema, DNS or counter reset is needed.
