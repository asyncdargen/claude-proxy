# CLAUDE.md

Guidance for AI agents (Claude Code) working in this repository. Keep it current when
architecture or deploy steps change.

## What this is

**claude-proxy** — a multi-account rotating reverse proxy for Claude Code / the Anthropic
API. It stores several Anthropic accounts (OAuth subscriptions and/or API keys), routes each
request to the highest-priority account that still has headroom, falls back when all are
saturated, tracks USD cost and rolling-window limits, and ships a React admin UI with
role-based access control. Production shape: a TLS-terminating host proxy (nginx/Caddy, optionally
behind a CDN) in front of the in-compose `web` container (nginx: SPA + router) on `127.0.0.1:8080`.

## Anthropic egress

`ANTHROPIC_PROXY_URL` is an optional dedicated HTTP CONNECT proxy shared by Go Anthropic
transports and the service Anthropic HTTP client (OAuth lifecycle, probes, fallback/chat).
It never inherits generic proxy environment settings, never falls back to direct when set,
and does not change internal control routes. Proxy credentials must not
reach the upstream; Go tests use local CONNECT/origin servers and service tests cover the
authenticated tunnel. Browser sign-in/telemetry/app updates are not server traffic.

## Components & URL routing

The app is split into self-contained components fronted by one nginx — the **web** image, which
serves the SPA itself and routes the rest (in `docker-compose`, listening on `127.0.0.1:8080`). A host reverse proxy terminates TLS and proxies to `:8080`.

| Public path   | Component            | Notes                                                    |
|---------------|----------------------|----------------------------------------------------------|
| `/`           | **frontend** (SPA)   | React admin UI **+ the chat UI**, static, baked into and served by the web image (React Router) |
| `/api/…`      | **service** (Kotlin) | Management REST API **+ the chat API/datapath** (`/api/chat/…`) |
| `/api/ws`     | **service** (Kotlin) | The panel's live WebSocket (own nginx `location = /api/ws`: Upgrade/Connection via `map`, 1h read timeout, unbuffered). See "Live socket" below. |
| `/gateway/…`  | **gateway** (Go)     | Anthropic datapath (`/gateway/v1/…`), served by the Go **gateway** (Spec B). It resolves each request against the service's private `/internal/*` control API, forwards to Anthropic, relays SSE, and reports usage back. The Kotlin datapath (`service:8787`) stays running as an instant rollback (`DATAPATH_UPSTREAM=service:8787` on the web container; `/routing/*` stays on the gateway). |
| `/routing/openai/…`    | **gateway** (Go, same container) | OpenAI Chat Completions API emulated over Claude Code subscriptions. Translates OpenAI↔Anthropic (streaming + tool calls), resolves via the control API with `source="routing"`. base_url = `<origin>/routing/openai/v1`. |
| `/routing/anthropic/…` | **gateway** (Go, same container) | Native Anthropic Messages API served from Claude Code subscriptions (injects the Claude Code system prompt), `source="routing"`. base_url = `<origin>/routing/anthropic`. |

The routing gateways expose standard OpenAI/Anthropic API contracts to arbitrary clients but serve
them through the same account pool as the Claude Code proxy. They authenticate with **routing
tokens** (`cxr_…`, gated by `ROUTING_USE`), meter spend against a **separate per-user daily USD
limit** (`users.daily_routing_cost_limit`), and tag usage rows `source="routing"` (proxy rows are
`source="proxy"`, chat rows `source="chat"`) so the three datapaths share stats but keep
independent limits. A routing token
may carry a **static system prompt** (`routing_tokens.system_prompt`, editable on the API Routing
page): the service returns it from `/internal/resolve` and `routing.go` injects it via
`ccident.InsertStaticPrompt` right after the mandatory Claude Code block — ahead of (higher
priority than) any system content arriving in the API request. All three gateways
are one Go module (`gateway/`, binaries under `cmd/`); they never touch Postgres.

Top-level dirs: `frontend/` (React) · `service/` (Kotlin business logic + control API + Kotlin
datapath/rollback) · `gateway/` (Go — one module: the Claude Code datapath at `gateway/main.go`
serving all three paths off one port, split by prefix in `newMux`) · `deploy/` (Dockerfiles,
`web/` = the web image's nginx template + includes, `allinone/`, `compose/` = quick-start compose
files) · `scripts/` (release-images, deploy, rollback, bootstrap).
Images (GHCR, multi-arch, built by `docker-bake.hcl`): `ghcr.io/asyncdargen/claude-proxy-{service,gateway,web}`
+ the all-in-one `ghcr.io/asyncdargen/claude-proxy` (quick starts only). Containers:
`claude-proxy-{nginx,service,gateway,db}` — `claude-proxy-nginx` runs the **web** image (compose
service `web`); the old separate `front` container is gone. The whole Go data plane is one image
and one container. The router's upstreams are env (`SERVICE_UPSTREAM`, `GATEWAY_UPSTREAM`,
`DATAPATH_UPSTREAM`) held in nginx variables and re-resolved via Docker DNS every 10s — so
`/gateway/` strips its prefix with an explicit `rewrite`, and the `/routing/*` locations must
keep passing the prefix through verbatim.
`docker-compose.yml`, `docker-bake.hcl`, `.env.example`, `.dockerignore` stay at the repo root (compose sits next
to server runtime state). See `docs/superpowers/specs/2026-07-12-repo-restructure-nginx-routing-design.md`.

## Stack

- **Backend:** Kotlin 2.2, Ktor 3.2 (Netty engine), Exposed 0.58 ORM, HikariCP, JVM target 21.
- **Gateway:** Go 1.23 (stdlib `net/http` only, no framework) — the datapath in Spec B.
- **DB:** PostgreSQL 16 in production; SQLite fallback when `DATABASE_URL` is unset.
- **Cache:** in-process `MemoryCache` (service-side TTL map) — hot-path accelerator (token
  resolve, daily spend), never a source of truth: every miss falls through to the DB, a restart
  is just a cold cache. Single-instance by design; if the service is ever scaled horizontally
  this must become a shared cache again (a Redis implementation lived here until 2026-07 — see
  git history).
- **Frontend:** React 18 + Vite + TypeScript, **react-router-dom** for section URLs, hand-rolled
  SVG charts, no UI framework. Builds to `frontend/dist`; the web image bakes it in and serves it (same origin
  as the API — no CORS in prod).
- **Packaging:** prebuilt GHCR images, `docker-compose` stack — `web` (nginx: SPA + router) +
  `service` (Kotlin fat jar, UI **not** baked in) + `gateway` + `postgres`. Builder stages run on
  `$BUILDPLATFORM` (Go cross-compiles via `TARGETOS/TARGETARCH`). Releases: `scripts/release-images.sh`
  or a `v*` tag (`.github/workflows/images.yml`).

## Repository layout (`service/src/main/kotlin/org/claudeproxy/`)

| Path | Responsibility |
|------|----------------|
| `Application.kt` | Entry point. `embeddedServer(Netty)` with raised header/line limits; installs ContentNegotiation, ForwardedHeaders, CORS, StatusPages, security; wires routing. |
| `Config.kt` | Config from env vars / `.env` (loaded into system properties). |
| `proxy/` | **Datapath.** `ProxyRoutes` (inbound auth → account select → forward, `/v1/{...}`), `UpstreamForwarder` (forwards to Anthropic, relays SSE, records usage), `Http` (upstream CIO client), `SseUsageScanner` (token counting from the stream). |
| `accounts/` | `AccountPool` (selection/rotation/fallback), `AccountRepo`, `RateLimitHeaders` (parse `anthropic-ratelimit-*`), `TokenRefresher` (background OAuth refresh), `LimitProbe`/`LimitScheduler`, `UpstreamAuth`, `Secrets`. |
| `api/` | `AdminRoutes` (REST API for the UI), `Dtos`; `InternalRoutes` + `InternalDtos` (the private `/internal/resolve` + `/internal/usage` control API for the Go gateway, gated by `X-Internal-Token`). |
| `datapath/` | `DatapathService` — the reusable resolve-a-request-into-an-ordered-plan + apply-an-outcome logic, shared by the Kotlin datapath and the control API (selection/crypto/limit bookkeeping stays here). |
| `chat/` | **The built-in chat.** `ChatEngine` (its own datapath: build → select → forward → relay SSE → record), `ChatPrompt` (system blocks + content blocks, pure), `ChatSse` (Anthropic SSE → typed events, pure), `ChatModels` (picker catalogue), `ChatMemory` (extractor output parsing), `ShareImport` (ChatGPT/Claude share links). |
| `cache/` | `MemoryCache` — in-process TTL cache with DB fallback (token resolve, daily spend); evicted on token delete. |
| `live/` | The panel's live WebSocket: `LiveRoutes` (`/api/ws` + handshake guard, `/api/live/sessions`), `LiveConnection` (protocol, topics), `InProcessGet` (GET through the real pipeline), `LiveBus` (in-process change events), `Outbox` (bounded per-socket queue). |
| `auth/` | `Security` (session cookies), `Passwords` (bcrypt). |
| `db/` | `Database` (init + seed), `Tables` (Exposed schema), `Crypto` (AES-256-GCM for account secrets at rest). |
| `model/Models.kt` | `Permission`/`AccountType`/`WindowKind`/health enums + serializable DTOs. |
| `repo/` | Data access: Users, Roles, Groups, ProxyTokens, Usage, ModelPrices, WindowSnapshots, Settings, OAuthAdd. |
| `oauth/ClaudeOAuth.kt` | PKCE "Login with Claude" flow to add accounts. |

**UI language** (`frontend/src/i18n.ts`): English strings are the keys — `t('Save')`,
`t('Delete {name}?', { name })`, `plural(n, …)`, `tNode` for markup inside a sentence; Russian lives
in `src/i18n/<area>.ts` (shell/accounts/stats/admin/chat/tokens, merged in `i18n/index.ts`, later
files win on a shared key). Call `t()` at render time, never at module scope; a missing entry falls
back to English. The switch (English/Русский) sits under the theme one and re-keys the shell.
Server-sent texts (permission catalogue, settings descriptions, errors) are translated client-side
only where their English is in a dictionary.

Frontend lives in `frontend/src/` (`App.tsx` = router shell, `api.ts`, `Chart.tsx`, `ui.tsx`,
`pages/*`, `chat/*`). Section URLs: `/chat` (+ `/chat/:id`), `/dashboard`, `/my/accounts`,
`/my/stats`, `/stats`, `/tokens`, `/pricing`, `/users` (react-router; nginx `try_files` falls
unknown paths back to `index.html`). The chat page opts out of the shell's padding/scrolling
(`.main-scroll.full`) and lays out its own three regions; `chat/Markdown.tsx` +
`chat/highlight.ts` are a hand-rolled renderer/highlighter (React nodes only — never
`dangerouslySetInnerHTML`, so model output can't inject markup).

## Build / run / test

```bash
cd service && ./gradlew run    # service only, reads .env, serves BIND_HOST:PORT (default 127.0.0.1:8787)
cd frontend && pnpm dev        # Vite HMR on :5173, proxies /api /gateway /v1 /healthz to the service
cd service && ./gradlew fatJar # service fat jar (UI NOT baked in) -> service/build/libs/claude-proxy-<v>-all.jar
cd service && ./gradlew test   # JUnit
cd gateway && go test ./...    # Go gateway unit tests (go vet ./... too)
cd gateway && go run .         # whole data plane on :9000 — /v1 datapath + /routing/{openai,anthropic}
                               # (needs SERVICE_URL + INTERNAL_TOKEN; DEFAULT_MODEL optional)
docker compose up -d           # web (:8080) + service + gateway + postgres, images pulled from GHCR
docker compose build           # …or build them locally from the checkout (same Dockerfiles)
docker buildx bake -f docker-bake.hcl --print   # image definitions; always pass -f (bake would merge compose)
scripts/release-images.sh --load                # native-arch local build; no args = multi-arch push
```

The Gradle project now lives under `service/` — run `./gradlew` from there (or `service/gradlew
-p service …`). The frontend build is fully decoupled (the web image owns it); there is no `bundle` task.

## Deployment — read `docs/DEPLOY.md` before deploying

A Docker Compose stack on one host, behind a TLS-terminating reverse proxy that points at the
**in-compose web container** (nginx) on `127.0.0.1:8080`; it fans out to `service` and the Go
gateway. **The server builds nothing:** `scripts/deploy.sh` (`DEPLOY_HOST=…`) snapshots running
images as `:rollback-<ts>` + `pg_dump`s, `scp`s **only** `docker-compose.yml`, pulls, and recreates
service → gateway → web one at a time, waiting for healthy; `scripts/rollback.sh` restores a
snapshot. The compose file keeps `version: "2.4"` because the server may run Compose v1. `docs/DEPLOY.md` uses placeholders (`root@YOUR_SERVER`, `/opt/claude-proxy`,
`proxy.example.com`) — real hostnames and paths belong in an operator-private note, never in the
repo.

> ⚠️ **NEVER `rsync --delete` into the deploy directory.** It holds runtime state
> that is NOT in the repo: `pgdata/` (the entire Postgres DB, bind-mounted) and `.env` (server
> secrets, incl. `DATABASE_PASSWORD`). A `--delete` once wiped the database. The deploy now
> copies one file (`docker-compose.yml`); never sync anything else into that directory, and never
> touch `pgdata`, `.env`, `data`. Full recipe + safety in `docs/DEPLOY.md`.

## Config precedence gotcha

Effective config = Docker image `ENV` < compose `env_file: .env` < compose `environment:`.
Because `.env` ships `BIND_HOST=127.0.0.1` (a local default), `docker-compose.yml` pins an
override in the `service` `environment:` block — **do not remove it**:

- `BIND_HOST: "0.0.0.0"` — the service must bind all interfaces inside the container, or the
  compose **web** nginx (reaching it as `service:8787` over the compose network) can't connect
  (→ nginx 502, healthcheck fails).

`PUBLIC_DOMAIN` is passed through from `.env` (`PUBLIC_DOMAIN: ${PUBLIC_DOMAIN:-}`) — it sets the
token base URL and the CORS `allowHost`. In prod the SPA is same-origin (served by nginx), so CORS
is moot there; the setting still matters for the Vite dev origin and the displayed base URL.
Blank/unset is valid: the UI then falls back to the browser's current origin.

## Domain concepts (see `docs/ARCHITECTURE.md` for depth)

- **Account types:** `OAUTH` (access+refresh, auto-refreshed), `OAUTH_STATIC` (access only),
  `API_KEY` (`x-api-key`). Secrets encrypted with `MASTER_KEY` (AES-256-GCM).
- **Plan (`accounts.kind`, `AccountKind`):** `NONE` / `PRO` / `MAX` / `ULTRA` — Anthropic's
  2026-10-30 rename (Max 5x → Max, Max 20x → Ultra). It replaced the old ×1/×5/×20 `coefficient`
  (column kept only for the one-time `migrated:account_kind` backfill: ≥15 → ULTRA, ≥3 → MAX,
  else PRO; API keys NONE) and is used **only** to weight pool headroom (5h: 1/5/20, weekly:
  1/5/10) and the DEADLINE tiebreak — never as a selection gate. The ×coef chart toggles and the
  weighted series are gone. **Verified Ultra has no 5-hour window:** its responses carry the 7d
  family and the generic `unified-reset`/`unified-status` but no `-5h-` header. `RateLimitHeaders`
  then drops `FIVE_HOUR` (and `persistLimit` deletes the stale row) instead of reading the generic
  fallbacks as a phantom 5h window resetting at the weekly time; `AccountDto.fiveHourLimited=false`
  renders "no 5h limit".
- **API-key accounts are not subscriptions:** no windows (`AccountPool.updateLimit` discards the
  per-minute `ratelimit-tokens-*` readings, only the 429 cooldown applies), no threshold (always
  "under" in `tierOrder`), no plan, out of headroom and window attribution, no refresh. The probe is
  a free key check (`GET <base>/v1/models`; 401/403 → `REFRESH_FAILED`, 404 leaves health alone —
  a foreign gateway may not list models). Note `/v1/models` can answer 200 while inference is
  blocked (e.g. an org held for `verification_required`): live 403s still don't mark the account.
  Per key: `api_key_mode` (`CLAUDE_CODE` untouched / `AGENT_SDK` / `ANTHROPIC_API` — the header and
  body rewrite lives in `gateway/internal/apiprofile`, applied on both Go datapaths),
  `base_url` (any Anthropic-compatible upstream, e.g. another claude-proxy's `/gateway`) and
  `api_auth_style` (`X_API_KEY` | `BEARER`). The service puts the right header in `authHeaders`
  and ships `baseUrl` on the candidate. Personal accounts must use an `https` base URL / proxy on a
  **public** address (`api/AccountInputs.kt`) — otherwise any user could aim the server at the
  compose network.
- **Per-account outbound proxy** (`accounts.proxy_*`, password AES-GCM encrypted, never returned —
  `hasPassword` only; `null` password in a PATCH keeps it, `""` clears): `HTTP` (CONNECT) or
  `SOCKS5` (DNS on the proxy). Every upstream call *for* the account uses it — Go datapath and
  routing (`CandidateDto.proxyUrl` → `egress.Pool`, one cached transport per URL), chat, probe,
  token refresh, OAuth login (`Http.clientFor`, an OkHttp client per proxy; SOCKS credentials via
  a process-wide `Authenticator` keyed by proxy host:port). It overrides `ANTHROPIC_PROXY_URL` for
  that account and **never falls back to direct**: a dead proxy fails the attempt (retryable).
- **Keys to another claude-proxy** (`accounts/UpstreamQuota`): an API key starting `cxp_`/`cxr_`
  with a base URL is polled at that proxy's `/gateway/v1/usage` (every minute, through the
  account's own proxy, plus on each key check) — its next-candidate windows, the daily USD cap
  on the key and every account it reaches (with plan). In memory, read-only, surfaced as
  `AccountDto.upstream`: the accounts table draws windows + the USD cap for such rows and
  expands to the sub-accounts; our own `/gateway/v1/usage` relays them as `type: "proxy"`.
  Every usage entry now carries `plan` (pro/max/ultra) and `type` (subscription/api_key/proxy).
- **Kotlin rollback datapath parity:** `UpstreamForwarder` honours the account's base URL, auth
  style and proxy, but of the API-key profiles it only strips the incompatible betas — it does
  *not* rewrite the system prompt / metadata / user agent the way `apiprofile` does. Rolling the
  datapath back therefore sends `AGENT_SDK` / `ANTHROPIC_API` keys Claude Code-shaped requests.
- **Global vs personal accounts:** `accounts.owner_id` = null → **global** (shared pool, the
  Dashboard); non-null → a user's **personal** account. The pool holds both; selection tries a
  user's personal accounts first (own tier), then the global pool (see Rotation). Personal
  accounts are never grouped, are excluded from *all* global stats (`UsageRepo` filters
  personal account ids; `pool.snapshotGlobal()`), and their spend does **not** count toward the
  per-user daily USD limit — so a user over the shared limit can still route through their own
  accounts. Managed at `/api/my/accounts/*` (self, `ACCOUNTS_OWN_MANAGE`) and
  `/api/users/{id}/accounts/*` (admin oversight, `USERS_MANAGE`).
- **Rotation:** strictly by `priority`; move to the next account once the active one's window
  usage crosses its `threshold`. The threshold is a **rotation point, not a hard stop** — within
  a tier the order is: under-threshold (by priority), then accounts with the opt-in
  **`over_threshold`** flag (**fallback**, by priority), then — last resort — the over-threshold
  accounts *without* the flag, as long as upstream still reports room (no window `REJECTED`, none
  at utilization 1.0). Dropping that last group outright is what once answered 503 to every
  request while an account still had a fifth of its 5h window; only a genuinely exhausted account
  leaves selection now, until its window resets. The plan (`kind`) weights pool capacity. Personal accounts form a
  preferred tier ordered ahead of the global tier — unless the user flips
  `users.prefer_global_pool` (self-service toggle on "My Accounts", gated by
  `ACCOUNTS_ORDER_TOGGLE`), which routes through the global pool first and falls back to
  personal accounts.
- **Windows:** `FIVE_HOUR` ("5h") + `WEEKLY` ("7d"), read from
  `anthropic-ratelimit-unified-{5h,7d}-utilization` (0..1) response headers. Subscriptions
  report **utilization**, not remaining/limit.
- **Usage credits + grace** (`RateLimitHeaders` → `LimitState.overage` / `.grace`, in memory only,
  surfaced on `AccountDto`): Anthropic's "extra usage" lets a saturated subscription keep serving
  and bills the overflow as money — `overage-status`, `-in-use`, `-period-monthly-utilization`,
  `-period-channel-utilization`, `-reset`, `-disabled-reason`, plus `7d_oi-utilization` (weekly
  *including* credits) and the free `grace-{status,5h,7d}` family. Gated per account by
  **`accounts.allow_credits`** (default off, Edit dialog → "Allow paid credits"): off, `tierOrder`
  drops the account once it would need credits (`overage.inUse`, or a spent / REJECTED window even
  under the `over_threshold` fallback) and the panel shows no credit badges for it. On, the
  fallback may route into credits, the Dashboard shows an "on credits NN%" badge and the weekly
  cell reveals the with-credits figure, so a 100% weekly window is distinguishable from a dead account.
- **Cost model:** per-model USD pricing in `ModelPrices` — input / output / cache_read /
  **cache_write_5m** / **cache_write_1h** per 1M tokens, plus **`fast_multiplier`** (× on all
  token prices when a response was served with `speed: "fast"`) and **`web_search_price`** (USD
  per server-side search, billed per call). The 1h cache tier matters: Anthropic charges 2× input
  for it against 1.25× for 5m, and Claude Code ≥2.1 writes its main-loop prefix with `ttl:"1h"`.
  A single `ModelPriceRepo.costOf(model, BilledUsage)` is the only place a response becomes money;
  `UsageRepo.record` stores what it returns and hands the same number to the daily-limit counter,
  so stats and limits cannot drift. `usage_events` keeps the 1h slice, web search/fetch counts and
  the fast flag alongside the totals so a stored cost stays auditable.
- **Price layers + auto-sync** (`catalog/PriceSync`, `model_price_base` under `model_prices`):
  the *base* layer is the curated seed (`origin=builtin`, rewritten on every start) plus rows
  pulled daily from LiteLLM's public price file (`origin=synced`, replaces builtin per pattern;
  `PRICING_SYNC_URL=off` disables). `model_prices` now holds **only admin overrides**, which win
  per pattern and are never written by a sync; deleting one resets to the base row. A one-time
  migration (`migrated:price_layers`) moved rows equal to the seed out of `model_prices` and kept
  every differing row as an override, so no effective price changed on upgrade.
- **Model catalogue** (`catalog/ModelCatalog`, `models_live` + `model_overrides`): Anthropic's
  `/v1/models` read through the pool every `MODELS_REFRESH_HOURS` (6), persisted, under admin
  overrides (rename / hide / add an unlisted id); curated builtin list until the first listing.
  It feeds the routing gateways' `/v1/models` (Go polls `GET /internal/models` every 5 min,
  `internal/models.Fallback` until then; OpenAI "opus"/"haiku" aliases map to the newest listed
  one) and the chat picker. Admin UI: "Models & Pricing" (`/pricing`). Both background jobs start
  in `main()`, not `module()`, so tests of `module()` never reach the network. The listing call
  presents the Claude Code client identity (`ClaudeCodeClient.applyHeaders`) for OAuth accounts;
  `ENABLE_MODELS_REFRESH=false` parks the background loop (manual refresh still works).
- **Runtime settings** (`config/RuntimeSettings`, `/api/settings/runtime`, admin page `/settings`,
  `Permission.ADMIN`): operational knobs — limit probe (enable/interval/retry/model), model refresh
  (enable/hours), price sync (enable/url/hours), `SELECTION_STRATEGY`, `CLAUDE_CODE_USER_AGENT`,
  `SESSION_MAP_TTL_DAYS`. Effective value = admin override (`settings` row `runtime:<KEY>`) > env
  var (same name) > default; overrides are validated strictly (400), env values leniently (clamped,
  garbage → default). Read on every use: loops re-read their interval each pass and park on
  `RuntimeSettings.awaitChange()` while disabled, so a change applies without a restart. Never put
  secrets, DB/bind/OIDC config here. The legacy `selection_strategy` row still applies below the env var.
- **Response-side model attribution:** the gateway prices what the *response* says answered
  (`message_start.message.model`), falling back to the request's model. Server-side refusal
  fallback can hand the turn to a different model mid-call, and paying the requested model's rate
  would be wrong.
- **MCP-call accounting:** the Claude Code gateway counts MCP tool invocations — client-side
  `tool_use` blocks named `mcp__server__tool` *and* server-side `mcp_tool_use` blocks (the
  `mcp_servers` connector), normalized to the same key — via one shared SSE parse
  (`internal/proxy/usagescan.go` drives `anthropic.SSEParser`; `mcpscan.go` consumes the events
  next to the usage fold) and the buffered-JSON path. Ships them as `UsageReport.mcpCalls`; the
  service writes one `mcp_tool_calls` row per (request, tool). Served by `/api/stats/mine/mcp` +
  `/api/users/{id}/stats/mcp`; "MCP tools" block in the shared `UserStatsView`. Proxy datapath
  only (routing gateways don't report it).
- **Upstream identity** (`metadata.user_id` = escaped `{"device_id","account_uuid","session_id"}`):
  each account presents its own. `device_id` is the per-account fingerprint; `account_uuid` is
  the subscription's Anthropic account uuid (`accounts.account_uuid`), taken from the token
  response at "Login with Claude", else backfilled from `/api/oauth/profile` by `TokenRefresher`,
  else set by hand in the account's Edit dialog (inference-only `OAUTH_STATIC` tokens can't read
  the profile). It is **always overwritten** — `""` for API keys and not-yet-known uuids — since
  the client's value names whoever runs the client. The proxy datapath swaps values in place
  (`rewriteBody` / `RequestRewriter`); requests that never came from the CLI — routing
  (`ccident.StampUserID` + `SetClientHeaders`), chat and the limit probe (`ClaudeCodeClient`) —
  get the whole blob plus CC's `User-Agent` (`CLAUDE_CODE_USER_AGENT`), `x-app: cli` and a
  session id stable per (token/user, account, UTC day). Never on `count_tokens`: it rejects
  `metadata`. Anthropic gates new models on that CLI version (an old
  `claude-cli/x.y.z` gets "Claude Code is outdated"), so the Go gateway adopts the newest
  `claude-cli` user agent that just succeeded on the proxy datapath (`ccident.UserAgent`) whenever it
  is ahead of the configured one; the service side (chat, probe) only has the env/default.
- **Free paths** (`count_tokens`, `/v1/models`): no quota, no daily limit, and the resolve returns
  the *whole* try-list (`AccountPool.selectAnyOrder`) so one unhealthy account can't break Claude
  Code's context indicator. `ResolveResponse.free` rides back on the usage report: a **successful
  zero-token** free-path attempt is not recorded at all, keeping per-keystroke token counts out of
  the request counters — failures still are, because a broken `count_tokens` must stay visible.
- **Upstream retry statuses** (`gateway/internal/proxy/forward.go`): 429/401/**403**/500/502/503/529
  move to the next candidate. 403 is account-scoped upstream (suspended or past-due subscription),
  so the pool can still serve the request; it deliberately does *not* mark the account unhealthy —
  a permission-shaped 403 would otherwise park every account in the pool at once.
- **Proxy tokens:** `cxp_...` (Claude Code datapath); **routing tokens:** `cxr_...` (OpenAI/Anthropic
  gateways) — distinct namespaces (a `cxp_` never authenticates routing and vice versa), both stored
  as SHA-256 and presented inbound via `Authorization: Bearer` or `x-api-key`. Both kinds carry
  an `enabled` flag (default true, `PATCH /api/{proxy,routing}-tokens/{id}/enabled`, own tokens
  only): a disabled token is filtered out in `loadByHash`, so it resolves like an unknown token
  (401) on every datapath at once; the switch evicts the resolve cache, so it applies instantly.
  A routing token's settings (enable switch + static system prompt) live in one Edit dialog on
  the API Routing page; creation only takes a name.
- **Token default model** (`proxy_tokens.default_model`, `PATCH /api/proxy-tokens/{id}`, Edit
  dialog on the Proxy Tokens page): a `cxp_` token may force one model onto *every* request it
  makes — Claude Code's background Haiku calls and `count_tokens` included, so the context
  indicator counts against the model that will answer. Free text in Claude Code's notation: a
  trailing `[1m]` is stripped and becomes the `context-1m-2025-08-07` beta, merged into the
  client's `anthropic-beta` (that is all Claude Code itself does with the suffix). The service
  returns it from `/internal/resolve` (`defaultModel`, cached 60s, evicted on edit); the Go
  gateway splices it over the body's *top-level* `model` in place (`proxy/model.go`) — no
  re-marshal of a transcript-sized body, and a nested `"model"` in a tool input is left alone.
  Go datapath only: the Kotlin rollback path forwards the client's model.
- **Viewer-local days:** every time-series endpoint takes an IANA `tz` query param
  (`rangeParams()` in `AdminRoutes`), and so do the **"today" counter** payloads that carry no
  date range — `/stats/mine`, `/users/{id}/stats`, `/stats/models`, `/users/stats/overview` — via
  `zoneParam()` + `UserRepo.startOfDayIn(zone)`. The frontend sends
  `Intl…resolvedOptions().timeZone` on every stats request, so the cards and the charts under them
  are sliced on the same (viewer's) day. Missing/unparseable `tz` falls back to UTC — the
  pre-existing behaviour. **Exception, load-bearing:** the per-user **daily USD limits stay on UTC
  days** (`UserRepo.startOfUtcDay`, enforced in `DatapathService`/`ProxyRoutes`), so everything
  read *against a limit* keeps the UTC basis — `MyStatsPayload.proxyTodayCost`/`routingTodayCost`/`chatTodayCost`/`totalTodayCost`,
  `UserOverviewRow.todayProxyCost`/`todayRoutingCost`, and the Users-list "Spent today" column.
  Those are labelled UTC in the UI (the limit card spells out its own 00:00 UTC countdown);
  `UsageRepo.overviewByUser` takes both day starts for exactly this reason. Guarded by
  `repo/ViewerDayStatsTest`.
- **Window utilization charts** (`/stats/windows`, `/stats/mine/…`, `/users/{id}/…`): 30-min
  buckets (matching the ~30-min `LimitProbe` sampling), capped at 336 — longer ranges coarsen the
  bucket width. `planWindowBuckets` sizes the grid and **truncates it at `now`** when the range
  ends today. Do not "simplify" that back to the end of the last calendar day: `aggregateWindows`
  carries the last reading forward across gaps, so trailing empty buckets draw a flat line hours
  into the future that reads as live data. The width is derived from the full span *before*
  truncation, so dropping the tail never re-scales the buckets. When the grid is truncated (i.e. it
  reaches the present), one extra **live column** is appended: `liveWindowSamples` reads the pool's
  in-memory `LimitState` — fresher than anything persisted, since `WindowSnapshotRepo` throttles
  writes to one per (account, window) per minute — and labels it with the actual clock time. Those
  synthetic samples are stamped *mid* extra-bucket, not on its boundary: the boundary is a truncated
  long, so for non-integral widths a boundary sample floors back and gets averaged into the last
  real bucket, overwriting a genuine reading. Guarded by `api/WindowBucketPlanTest`.
- **Window burn per day** (`/stats/window-daily`, `/stats/mine/…`, `/users/{id}/…`): how much of
  each limit window was *consumed* per day, in window-fractions (1.0 = one full window). Computed
  in `aggregateWindowDaily` as the sum of positive steps of the utilization series — a drop means
  the window reset, so the fresh reading counts in full, which is why a day with several 5h resets
  reads well past 100%. Samples are fetched with a 24h lookback so the first day continues the
  previous series; the first sample of a series is a baseline, never spend.
- **Live sub-day ranges** (`api/LiveBuckets.kt`): `range=1h|6h|24h` on `/stats/mine/token-usage`
  + `/users/{id}/stats/token-usage` (payload gains `bucketSeconds`, `days` become bucket-start ISO
  instants) and the `range`-only `/stats/mine/live` + `/users/{id}/stats/live` (spend/requests/
  tokens, `source` filter, same permissions as `/daily`). 5-min / 30-min / hourly buckets,
  epoch-aligned, ending with the bucket holding now; range capped at 24h, buckets at 288.
  `UsageRepo.bucketed` reads raw events (bounded, `(user_id, ts)` index) and lets the hourly
  rollup serve the hourly grid. The SPA polls them every 5s via `useLiveRefresh` (`live.ts`) — the
  single hook to swap for server pushes.
- **Chart modes:** `bars` / `area` stack (top = total), `lines` draws each series unstacked on a
  max-single-series scale. Window burn charts force stacking (stack height = pool total).
- **Active sessions:** `datapath/ActiveSessions` counts requests streaming from Anthropic right
  now. The Go gateway mints a session id per request (`control.Client.Resolve`), the service opens
  the entry on a successful resolve and closes it on `/internal/session-end` (fire-and-forget from
  the gateway's `defer`); the Kotlin datapath wraps its own handler. Entries expire after 30 min so
  a lost close can't pin the gauge. In-process and unpersisted — a restart correctly reads zero.
- **Live socket** (`live/`, `GET /api/ws`, SPA `live.ts`): one WebSocket per panel tab replaces
  per-page polling. The handshake is refused as plain HTTP before the upgrade by a route-scoped
  guard: 401 without a valid session cookie, 403 unless `Origin`'s host is the request's own `Host`
  or `PUBLIC_DOMAIN`/`PUBLIC_BASE_URL` (cross-site WebSocket hijacking: browsers send the
  handshake cross-site *with* the cookie and no preflight). Ktor pings every 25s. JSON frames:
  `sub`/`unsub` a topic, `get` (`{op,id,path,query}` → `{op:"res",id,status,body}`). **Every `get`
  and every snapshot runs the real GET route in-process** (`InProcessGet`: a `BaseApplicationCall`
  fed to `Application.execute`, the way Ktor's test engine does it) under the socket's own cookie,
  so authorization is the HTTP authorization by construction and a revoked session gets the same
  401. Only `/api/…` paths, no dot/empty segments, not `/api/ws` nor `/api/auth/*` (except `me`).
  Snapshot topics `pool` (`/api/accounts`, or `/api/my/global-pool` without `ACCOUNTS_VIEW`),
  `my-accounts`, `sessions` (`/api/live/sessions`) are re-read when `live/LiveBus` says something
  changed (or every 15s) and pushed only when the body differs, at most 1/s per topic per socket.
  Event topics `usage` (from `UsageRepo.record`: own rows unless `STATS_VIEW`) and `limits` (from
  `AccountPool.updateLimit`/`markRateLimited`: global accounts for pool viewers, personal ones for
  the owner and `USERS_MANAGE`) are filtered against permissions re-read every 10s; the cookie is
  re-validated on the same timer and a dead session closes the socket with 4401. Outgoing frames
  are bounded (`Outbox`: snapshots conflated per topic, the rest a drop-oldest FIFO). The bus is
  in-process, single-instance like `MemoryCache`. The client falls back to HTTP polling (the
  page's old fetch) whenever the socket is down or a topic is refused, pauses topics while the tab
  is hidden, and resyncs on reconnect/visible; `liveGet` re-sends over HTTP if the socket dies or
  stays silent. **Panel wiring:** no page runs its own `setInterval` poll any more. Dashboard /
  My Accounts follow `pool` / `my-accounts` (`useLiveTopic`, the old fetch as fallback); stats,
  token and attribution views refetch through `useLiveRefetch` on `usage` / `limits` events —
  coalesced (not a resetting debounce: under load there is an event per upstream response, so it
  would never fire): a burst is folded within `LIVE_DELAY_MS` (150 ms) and a page refetches at most once per
  `LIVE_MIN_GAP_MS` (1 s), so stats move near-instantly; window attribution (a 30-day computation)
  keeps 3 s and only runs while expanded — the block starts collapsed (`cp.attribution.open`). The old
  interval only runs while the socket is down.
  `useLiveRefresh` (live chart ranges) is that hook on `usage`. `api.ts` `req()` sends every plain
  GET without an `AbortSignal` over the open socket via `registerSocketGet` (live.ts registers
  itself; api.ts never imports live.ts at runtime), mirroring the server's `allowedPath`
  client-side; `httpGet` is the raw fetch the socket falls back to. The sidebar's `LiveIndicator` is a
  dot after the signed-in name — green pulsing (pushed), red (polling), grey (connecting/idle), words in its tooltip. Tests run without a WebSocket (`tests/setup.ts`), so pages poll the
  mocked fetch.
- **Built-in chat** (`chat/`, `/api/chat/…`, SPA `/chat`): a full chat client — stored
  conversations with search, attachments (images/PDF native, text inlined), streaming, per-user
  **memory**, custom instructions, **temporary chats** (never persisted; their transcript rides in
  the request body), and **import** from a public ChatGPT/Claude share link. It is a **third
  datapath**: it selects from the same pool with the same personal-first/group rules, but tags
  usage `source="chat"` and meters `users.daily_chat_cost_limit` — so a chat session can't eat the
  quota Claude Code runs on. Gated by `CHAT_USE`. `ChatEngine` mirrors the proxy datapath's
  load-bearing SSE behaviour (head flushed immediately, true streaming, keep-alive comments during
  silence) and retries the next account while nothing user-visible has been written; when an
  account dies after emitting only thinking, a `reset` event tells the client to drop it.
  Auto-titling and memory extraction are fire-and-forget Haiku calls after the turn — recorded as
  chat usage like everything else, never billed invisibly. **The whole `/api/chat/` prefix needs
  the datapath's nginx settings** (`proxy_stream.conf`): buffering withholds the head exactly as it
  did for the Anthropic datapath, and the 60s default read timeout kills the slow operations —
  compacting a conversation is a full model call over its transcript, and the browser then gets an
  HTML 504 where it expected JSON. `/continue` answers as a stream with keep-alives for the same
  reason.
- **Chat model picker + effort** (`chat/ModelPicker.tsx`): leads with the newest Opus, Fable,
  Sonnet and Haiku (`splitModels`, parsed from the ids), the rest behind "More models"; a bottom
  sheet portalled to `<body>` on phones. Effort (`''`/low…max) is a per-device preference in
  localStorage that `streamChat` sends as `effort`; `ChatPrompt.effortFor` turns it into
  `output_config.effort` only for models that take it (none on Haiku, `xhigh` → `high` on 4.6,
  Opus 4.5 capped at `high`). Changing it mid-conversation invalidates the cached prefix.
- **Installable app (PWA):** `public/manifest.webmanifest` (start_url `/chat`) + `public/sw.js`,
  registered in `main.tsx` for production builds only. The worker caches the static shell alone —
  `/api`, `/gateway`, `/routing`, `/v1`, `/healthz` always go to the network; navigations are
  network-first with the cached `index.html` as the offline fallback. nginx serves `sw.js` and the
  manifest with `Cache-Control: no-cache`, or installed clients would stay pinned to an old worker.
- **Chat prompt caching** (`ChatPrompt.cacheMarks`): every request marks the last system block
  (tools + system are byte-identical across a conversation's turns) and a **rolling pair** of
  messages — the newest turn, plus one two turns back so an expired write still leaves an older
  prefix to read. Three breakpoints, inside Anthropic's limit of four. Writes are priced at the 5m
  tier, which `ModelPriceRepo` already bills; below the model's minimum cacheable length the
  markers are simply ignored upstream.
- **Turn timestamps:** each user turn is prefixed with a `[sent <date> <time>, <tz>]` text block on
  the viewer's clock (`ChatStreamRequest.tz`), and the system prompt tells the model to read it as
  metadata — the newest one is "now". Deliberately **not** in the system prefix: a clock up there
  would change the cached prefix on every request and turn every cache read into a miss.
- **`ChatRepo.copy`** duplicates a conversation, transcript and attachment *bytes* included, so the
  two are independent — deleting either must not knock a file out of the other. Timestamps are
  carried over, since it is the same conversation.
- **Rewind vs retry vs edit** (chat UI): *retry* re-answers the same turn, *edit* rewrites a user
  turn and resends, *rewind* cuts back to a user turn and returns it — text and files — to the
  composer **unsent**. That last one is why `ChatRepo.truncateFrom` **detaches** attachments
  (`message_id = null`) instead of deleting them; the orphan pruner sweeps whatever is never
  re-sent. **`truncateFrom` verifies the id is a real message of that chat** — the cut is
  `id >= messageId`, so an out-of-range id (a client-side optimistic placeholder, say) deletes the
  entire conversation. That happened to a live chat; the client also never sends a placeholder now,
  and re-reads the thread after a stream dies.
- **"Continue in a new chat"** (`ChatEngine.continueInNewChat`, `POST /chat/chats/{id}/continue`):
  compacts the transcript upstream into a handover and opens a fresh chat whose first assistant
  message *is* that handover — visible, editable, and replayed like any other turn. Deliberately
  not also copied into the chat's system prompt: the model would read the same text twice on every
  request. Synchronous, unlike the other chores — the user is waiting on the new chat, and a silent
  failure would open one that has quietly lost the thread.
- **"Ask about this chat"** (`chat/AskPanel.tsx`): a side question answered against the open
  conversation's transcript, run as a **temporary** turn — so it costs money but leaves no trace
  unless kept. "Add to chat" appends the pair through `POST /chat/chats/{id}/messages`, which does
  no upstream call at all: the answer already exists and was already billed.
- **Dialogs and menus render through a portal** (`Modal`, `AnchoredMenu` in `ui.tsx`). Not
  tidiness: the chat page nests them inside a column that clips its overflow and stacks a drawer,
  a scrim and a sticky header, so an in-place dialog ends up visible but unclickable, and the row
  menu gets clipped by the scrolling list. `AnchoredMenu` positions against the live trigger and
  closes on scroll rather than chasing it.
- **The thread scrolls by setting `scrollTop` once per animation frame**, and `.chat-scroll` has
  no `scroll-behavior: smooth`. A `scrollIntoView` per token restarts an easing animation on every
  delta, which is what made the transcript judder on a phone mid-answer.
- **Chat on phones:** the app topbar is hidden on `/chat` (`.app.chat-route`) — it repeated the
  page title and ate a row of a mostly-transcript screen; the way back to the rest of the admin is
  the `.leave-chat` button above the conversation list. Every chat field is **16px on mobile**:
  below that iOS zooms on focus and never zooms back out, leaving the whole app scaled up. Those
  rules have to live next to the chat selectors — the generic `input { font-size: 16px }` loses on
  specificity.
- **Permissions** (`model/Models.kt`, ordered least→most): `PROXY_USE`, `ROUTING_USE` (use the
  OpenAI/Anthropic routing gateways + manage `cxr_` tokens), `CHAT_USE` (use the built-in chat UI),
  `STATS_VIEW_OWN`, `STATS_RESET_OWN`,
  `ACCOUNTS_OWN_MANAGE` (manage own personal accounts + "My Accounts" page), `ACCOUNTS_ORDER_TOGGLE`
  (switch personal-vs-global routing order), `POOL_GLOBAL_USE` (route through the shared pool),
  `STATS_VIEW_RECENT`, `STATS_VIEW_ACCOUNTS`, `ACCOUNTS_VIEW`, `STATS_VIEW`, `ACCOUNTS_MANAGE`,
  `USERS_MANAGE`, `ADMIN`. Default roles `user`/`manager` include `ACCOUNTS_OWN_MANAGE` +
  `ACCOUNTS_ORDER_TOGGLE` + `POOL_GLOBAL_USE` + `ROUTING_USE` + `CHAT_USE`. A one-time migration
  (`migrated:chat_use`) grants `CHAT_USE` to every role that already had `PROXY_USE`, so the chat
  is reachable right after an upgrade without hand-editing roles. Labels, one-line descriptions and
  categories (Datapaths / Statistics / Accounts / Administration) live in `PermissionCatalog`, served
  by `GET /api/permissions` — a new `Permission` needs an entry there (`AccessRulesTest` fails otherwise).
- **Role system** (`access/`, `repo/RoleRepo`, `api/RoleRoutes.kt`). A role has a name, description,
  **rank**, own permissions, **parent roles** (`role_parents`, several allowed; a cycle or
  self-inheritance is a 400, checked against the DB on write), **pools** (`roles.all_groups` and/or
  `role_group_access`) and four optional daily USD limits (`roles.daily_{,routing_,chat_,total_}cost_limit`).
  A user holds any number of roles (`user_roles`) plus individual grants on top: `user_permissions`,
  `user_group_access` and the `users.daily_*_cost_limit` columns. Resolution (`AccessRules`, pure;
  mirrored client-side in `frontend/src/roles.ts` for previews only):
  - a role inherits its parents' permissions, groups and all-groups flag transitively;
  - **permissions** = union over all assigned roles (with inheritance) ∪ `user_permissions`; ADMIN
    from anywhere expands to every permission and every group; a disabled user resolves to none;
  - **groups** = union of the roles' groups ∪ the user's own; any role with all-groups (or ADMIN)
    lifts the scope (`allowedGroups = null`). Ungrouped accounts stay open to everyone, and the
    shared pool itself is still gated by `POOL_GLOBAL_USE` — pools only narrow *which groups*;
  - **each limit kind** = the user's own value if set; else the value from the **highest-ranked**
    assigned role that has one (ties: name, then id), where a role's value is its own, else its
    nearest ancestor's (breadth first; same distance → higher rank); else unlimited. A higher role
    *without* a value does not make the user unlimited — the next role down that has one applies.
  - the kinds are `proxy`, `routing`, `chat` and **`total`** — today's (UTC) shared-pool spend over
    all three sources combined. A request must pass *both* its source's limit and the total
    (`datapath/DailyLimits.check`, the one decision every datapath and `/gateway/v1/usage` make);
    over either, only the user's personal accounts remain. The total is
    `UsageRepo.dailyPoolSpendTotal` = the sum of the three per-source `MemoryCache` counters, not a
    counter of its own, so it cannot drift from them; personal-account spend is excluded as for the
    others. The UI lists it first ("Total (all sources)") and shows "Total today" next to each
    per-source spend card only when one is set.
  Everything — every datapath (`DatapathService`, `ProxyRoutes`, `ChatEngine`, `/gateway/v1/usage`),
  `permissionsOf`/`findAuth` (sessions, view-as) and the `dailyLimitOf` helpers — goes through
  `Access.of(userId)`. The user's own rows are read live on each call (authorization must not lag a
  disable); only the role graph is cached (`MemoryCache` key `cp:roles:graph`, 30 s, evicted after
  every role write, group delete and DB init). Limits still meter UTC days. `UserDto.daily*CostLimit`
  are the **effective** limits (Tokens/Routing pages show them); the overrides alone are
  `individualLimits`. Only an ADMIN may grant ADMIN (role permissions, inheriting from or assigning a
  role that carries it, a direct grant) or edit/delete a role or user that already has it — otherwise
  `USERS_MANAGE` would be ADMIN with one click. The **system role** (`roles.system_role`, set on the
  seeded admin role; `migrated:system_role` flags the role named "admin" once on older databases)
  can't be deleted, renamed or lose ADMIN (400, `SystemRoleException`) — otherwise the database could
  end up with no administrator role. The built-in roles are **seeded once** (`seeded:builtin_roles`,
  only on a database with no roles at all): a built-in role an admin deletes stays deleted across
  restarts; `seedAdmin` falls back to recreating the admin role only if a user-less database has
  none. Built-in ranks: admin 100, manager 50, viewer 20,
  user 10 (`migrated:role_ranks` backfills them once on older databases; roles carry no pools or
  limits after the upgrade, so effective access is unchanged). `GET /api/users/{id}/access` explains
  every permission, group and limit with its source ("individual", "manager", "base via manager"; limits use source user|role|none).

## Anthropic upstream specifics (calibrated against live traffic)

- OAuth requests require `Authorization: Bearer sk-ant-oat...`, `anthropic-version: 2023-06-01`,
  `anthropic-beta: oauth-2025-04-20`, and the Claude Code system prompt
  `"You are Claude Code, Anthropic's official CLI for Claude."` — otherwise 400/401.
- Rate-limit headers: `anthropic-ratelimit-unified-5h-utilization` / `-7d-utilization` (0..1),
  `-5h-status`, `-5h-reset` (epoch seconds). No remaining/limit for subscriptions.
- **`overloaded_error` can arrive *after* a 200.** Anthropic accepts the request, then fails it
  with an in-stream `event: error` frame. Both Go datapaths scan for it
  (`anthropic.ErrScan`, shared): if nothing client-visible has been written yet — only
  `: keep-alive` comments, which SSE consumers discard — the next candidate takes the request over
  **on the same open stream**, invisibly to the client (`headSent` threads through
  `forward`/`relaySSE`/`relayStream` so the head is written exactly once). Once real frames are
  out, or no candidate is left, the error is surfaced instead: the proxy datapath writes a
  normalized retryable frame (`midStreamError`), routing lets the translator emit its own error
  shape. Retryable HTTP statuses (429/401/500/502/503/529) still swap accounts before any head is
  sent, as before. The Kotlin rollback datapath does **not** do the in-stream swap — it normalizes
  and lets the client retry (its coroutine relay carries the load-bearing 502 fix; left alone).
- **A stream can also just stop.** Anthropic sometimes goes silent mid-answer and holds the socket
  open — no error frame, no `message_stop`. The keep-alive comments then make the corpse look
  alive, so the client waits minutes and reports "Response stalled mid-stream" over a half-written
  answer. `relaySSE` runs a watchdog (`UPSTREAM_STALL_SECONDS`, default 120, 0 disables): after
  that long without a single *content-bearing* upstream frame it takes the same decision as an
  in-stream error — swap accounts while the client has seen only keep-alives, otherwise close with
  a retryable `overloaded_error` frame. The attempt is recorded as **504**, deliberately not 429:
  parking a healthy account on a window reset because a stream went quiet would cost hours of pool
  capacity. `pingOnly` is what makes the watchdog work at all: measured on a stuck stream, Anthropic
  keeps sending exactly one 39-byte ping every 30s for minutes after the answer stops, so a byte
  counter never fires — pings are relayed but count as neither progress nor client-visible content.
- **One silence is Anthropic's own doing, and the watchdog must not kill it.** Unless a tool opts
  into eager input streaming, the API buffers and validates a tool parameter's *whole value* before
  sending it, and current models emit one key-value pair at a time — so a `Write` whose `content` is
  a 40 KB document opens its `content_block_start` and then sends nothing but pings for minutes.
  Measured: 178s for a 42 KB plan, 191s for a 46 KB spec, 397s for a 109 KB file. At the plain 120s
  budget that died *every time*, after the model's preamble text had already gone out (so no account
  swap either), and the client's retry walked into the same wall — superpowers' `writing-plans`
  reproduced it on demand, re-billing a cold cache write of the whole prompt on each attempt (1.1%
  of all datapath requests, $14.82 in one day). `blockScan` tracks the open content block and grants
  `toolInputStallFactor` (×4) while a tool input is being buffered; everything else keeps the tight
  budget. Both numbers stay well inside Claude Code's own limits (byte watchdog 300s on a gateway
  base URL, event watchdog ~600s with its synthetic pings).
- **The relay writes whole SSE events, never half of one** (`anthropic.SSEFramer`, Kotlin
  `SseFramer`). Upstream chunk boundaries are arbitrary — over HTTP/2 a read routinely ends inside a
  `data:` line — and the relay injects bytes of its own (keep-alive comments, the stall frame, the
  normalized mid-stream error). Injected mid-event, the blank line terminates that event early and
  the client parses `…"text":"hel: keep-alive` → a JSON error, or worse, deltas for a
  `content_block_start` it never saw, which is an unhandled `RangeError` in Claude Code's SSE
  consumer. So the framer holds the trailing fragment until it completes, injection only happens at
  `Pending() == 0`, and a fragment that can never complete is discarded before the terminating
  frame. Nothing is delayed that the client could have used: an SSE reader buffers a partial event
  the same way.
- **The silence *before* the head counts too.** `ResponseHeaderTimeout` is deliberately 0 (Opus
  can think 30s+ before its first byte), so a streaming request used to sit mute for Anthropic's
  whole think time *plus* every retried candidate ahead of it — and whatever fronts the gateway
  times the request out on that silence: behind Cloudflare it became a **524 at 120s** with a
  `499 0` in the nginx log (~2% of datapath requests during a slow upstream spell).
  `doWithEarlyHead` (`EARLY_HEAD_SECONDS`, default 45, 0 disables) opens the client's stream
  itself once the wait passes that mark and keeps sending `: keep-alive` until upstream answers.
  Only for requests that asked for `stream: true` — an event-stream head would be unparseable to a
  client waiting on JSON. The early head costs nothing else: keep-alive comments are discarded by
  SSE consumers, so `headSent` still leaves the stream a blank slate the next account can take
  over, and a non-SSE answer after it closes out through the existing `failAfterHead` path.
- **SSE relay is timing-sensitive.** `UpstreamForwarder` must flush the response head
  *immediately*, stream with `readAvailable` (not the buffering `readRemaining`), and inject
  `: keep-alive\n\n` SSE comments during upstream silence. Adaptive-thinking Opus on a 1M
  context stays silent 30s+ before the first event; a late head or buffering makes clients
  abort → nginx `upstream prematurely closed connection while reading response header` (502)
  and an endless client retry loop. Don't regress this.

## Conventions

- Match the surrounding style; comments explain **why**, not what (see existing files).
- The datapath is fully coroutine/suspend. Use Exposed `upsert` (cross-DB) — `replace` fails on
  Postgres. On delete, clear referencing rows first (Postgres enforces FKs).
- Don't add dependencies without a clear reason. Don't commit secrets — they live in the
  server `.env`.

A successful 2xx limit probe clears the previous persisted 429 cooldown. Error responses, even with rate-limit headers, must preserve it. This permits recovery after an upstream manual quota reset before the old reset time.

`GET /gateway/v1/usage` is an exact nginx route to the service, authenticated by a proxy/routing API token. It returns the next candidate and anonymous in-scope pool quotas without inference or active-session side effects. See docs/TOKEN_USAGE.md.

Browser cookies carry a signed server-enforced 30-day expiry and `users.session_version`. Password changes, account disable and logout revoke all existing sessions in that generation; stale logout cannot revoke a newer generation. Existing cookies are invalid on upgrade and users must log in again. The additive session_version column is initialized by the existing schema setup. API tokens remain independently managed.

Optional OIDC panel login (`auth/Oidc*.kt`, `api/OidcRoutes.kt`, docs/OIDC.md): off unless `OIDC_ENABLED=true`. Returning identities match on `user_identities(issuer, subject)` only — never username, never email; email linking (`users.email`, admin-set) and JIT (default: disabled role-less pending account; `OIDC_JIT_ROLE` to grant one) are opt-in. Invalid OIDC config disables OIDC with an ERROR, never the service. Linked users cannot password-login (`OIDC_BLOCK_PASSWORD_FOR_LINKED`, default on, read independently of `OIDC_ENABLED`/config validity — also blocks with OIDC off or broken; break-glass = an unlinked admin). Linking bumps `session_version`. Body-less admin writes (offboard/unlink) go through `requireSameOriginWrite` (X-Requested-With + Origin); the SPA sends the header on every request. Session cookie SameSite via `SESSION_COOKIE_SAMESITE` (lax|strict; anything else → Strict + WARN). Stale IdP metadata is served at most `OIDC_METADATA_MAX_STALE_HOURS`. The OIDC transaction cookie is SameSite=Lax on purpose (the callback is a cross-site top-level GET). SSO sessions use the normal signed session cookie with a shorter `OIDC_SESSION_TTL_HOURS` expiry. `POST /api/users/{id}/offboard` disables, bumps `session_version` and deletes all `cxp_`/`cxr_` tokens with cache eviction.

Admin "view as user" (`auth/Security.kt`, `api/ViewAsRoutes.kt`, SPA `ViewAs.tsx`): `POST /api/admin/view-as/{id}` / `POST|DELETE /api/admin/view-as` (CSRF-guarded like offboard) put the target id into the signed session (`UserSession.actAs`) — same HMAC, expiry and `session_version` as the admin's own session. `currentUser()` then returns the target (their permissions, their data) and is **read-only**: any non-GET/HEAD/OPTIONS through it is a 403, so no password/username, token, account or chat write can happen on the target's behalf. `realUser()` is the signed-in admin; only start/stop/logout use it, and logout ends the admin's whole session. The impersonation ends by itself (and is dropped from the cookie) when the admin loses ADMIN or the target is disabled, deleted or becomes an admin; admins and yourself are never valid targets. `/api/auth/me` adds `impersonating` / `realUser`. Start/stop are logged on the `Auth` logger.
Bulk "refresh limits" (`POST /api/accounts/refresh-limits` — shared-pool accounts only now; `/api/my/accounts/refresh-limits`) answers at once and probes in the background via `LimitProbe.startBulk`: one account at a time, `LIMIT_PROBE_BULK_GAP_MS` (default 750) apart, one run per scope at a time. The UI confirms first with the account count. `AccountDto.limitsUpdatedAt` (newest window/limit stamp, null for API keys) drives the accounts tables' freshness dot (green < 10 min, grey < 1 h, amber older/never) and hides the per-row ↻ for 60s after a reading. `GET /api/personal-accounts` (USERS_MANAGE or ADMIN) lists every personal account with `ownerName` for the Dashboard's "User accounts" table; writes keep going through `/api/users/{id}/accounts/*` (plus `POST …/{aid}/refresh-limits`). The pool cards stay global-only.
