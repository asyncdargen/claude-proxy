# Token-authenticated quota snapshot

`GET /gateway/v1/usage` accepts a proxy (`cxp_`) or routing (`cxr_`) token in
`Authorization: Bearer <token>` or `x-api-key`. It checks the enabled owner and
`PROXY_USE` / `ROUTING_USE` permission. No management cookie is needed.

The exact nginx location routes this endpoint to the Kotlin service. Requests
use cached pool observations; polling does not make an upstream inference,
record usage or mark an active session. Responses use `Cache-Control: no-store`.

## Response

- `snapshot_at`: Unix seconds at snapshot time.
- `source`: proxy or routing, determined by the token namespace.
- `basis`: `next_request_candidate`. A prediction, not a reservation: session
  affinity, concurrent traffic and failover may change the actual serving account.
- `next_account_index`: index into `accounts`, or null if nothing is eligible.
- `rate_limits`: selected candidate's windows, or null without a candidate.
- `available_accounts`: number eligible for selection now.
- `accounts`: enabled accounts in the caller's personal/shared group scope.
  Each exposes only `scope`, `available`, `rate_limits`, `plan` and `type`, including
  unavailable accounts so clients can show exhausted windows. No account IDs, names,
  email addresses, device identifiers or credentials are returned.
  - `plan`: `pro`, `max` or `ultra`; null for API keys and subscriptions without a set plan.
  - `type`: `subscription`, `api_key`, or `proxy` — a `cxp_`/`cxr_` key to another
    claude-proxy. A `proxy` entry's `rate_limits` are that proxy's next-candidate windows as
    last read from its own usage endpoint (stale once that read is over 35 minutes old), so a
    chain of proxies reports what a request will actually run into.
- `daily`: source-specific shared-pool spend (`used_usd`), cap (`limit_usd`,
  null when unlimited), `exhausted`, and next UTC-day `resets_at`, plus the
  spend over all sources (`total_used_usd`) against the total cap
  (`total_limit_usd`, null when unlimited). `exhausted` is true when either cap
  is reached. Reaching the shared cap does not disable the caller's personal
  accounts.

## Per-user attribution (opt-in)

`GET /gateway/v1/usage?attribution=summary` (or `full`) adds two fields to each entry of
`accounts`; any other value, or no parameter, leaves the response as described above.

- `name`: the account's display name.
- `attribution`: absent for personal accounts and API keys, otherwise `five_hour` and
  `seven_day`, each null without a known current period. A window holds `started_at`,
  `resets_at`, `observed_at` (Unix seconds), `partial` (the period's beginning was not
  observed), `total_percentage`, `mine_percentage` (the caller's part of the total) and
  `contributors`: `username`, `percentage`, `me`, `service`, largest first. A token its owner
  marked as service (a bot or pipeline) is its own contributor with `service: true` and
  a generic label such as `Service token 1`. Its usage is excluded from `mine_percentage`
  and its `me` value is false. The management stats display configured names. After a
  token is deleted, its usage stays with the recorded owner. `full` adds up to 200
  `points` with `ts`, `total` and `values` keyed by contributor label for a stacked chart.

These are the estimates of the management window-attribution statistics, in percent of the
quota. Usernames of everyone who spent an account's window are visible to every token holder
whose scope includes that account; no user or account IDs are returned. The computation is
shared between callers and cached for 60 seconds; a caller never waits for another caller's
refresh, and a failed computation omits `attribution` instead of failing the snapshot. Both
fields are absent, not null, without the parameter. An account that changed owner or group
keeps showing the users of its current periods (up to a week) to its new scope.

Windows `five_hour` / `seven_day` are null when unknown. A known window contains
`used_percentage` (used, not remaining), `resets_at`, `updated_at` (Unix seconds)
and `stale`. Missing/35-minute-old observations and passed reset times are stale;
a passed reset never fabricates a zero usage reading. Individual values can be
null when the upstream omitted them. Pool percentages must not be summed.

For a CLI status line, poll at most once a minute with a short timeout, render
root `rate_limits` and mark stale observations. Native CLI quota indicators do
not automatically discover this endpoint.

```sh
curl --silent --show-error --max-time 5 --config - \
  https://proxy.example.com/gateway/v1/usage <<EOF
header = "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN"
EOF
```

Missing/invalid/revoked keys return 401; missing permission returns 403.
The bundled nginx rejects non-GET methods with 405.

## Keys to another claude-proxy

An API-key account whose key starts with `cxp_`/`cxr_` and whose base URL is set is treated as a
key to another claude-proxy. The service reads that proxy's `GET <origin>/gateway/v1/usage?attribution=summary`
(the origin is the base URL with a trailing `/gateway`, `/routing/<name>[/v1]` or `/v1` removed)
every `UPSTREAM_USAGE_POLL_SECONDS` (default 60, minimum 30, `0` disables) through the account's
own outbound proxy, and on every key check / "refresh limits". Other keys never trigger the call.
The result rides on `AccountDto.upstream` (windows, the key's daily USD cap, the reachable
accounts with plan and availability) and drives the accounts table: windows in the 5-hour/weekly
columns, the USD cap under the weekly one, the reachable accounts behind a row toggle. It is
in-memory and read-only — selection is unchanged. A 401/403/404 is retried every 30 minutes,
not every minute.
