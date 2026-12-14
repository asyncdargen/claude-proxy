// Shared account UI: the rich pool table, summary cards, add/edit modals and group
// management. Used by the Dashboard (global pool), My Accounts (personal) and the
// admin oversight view on the Users page.
import { Fragment, ReactNode, useEffect, useState } from 'react';
import { AccountDto, AccountKind, AccountProxyDto, ApiAuthStyle, ApiKeyMode, api, fmtDuration, fmtReset, fmtTokens, fmtUsd, GroupDto, OverageDto, PoolStats, ProxyType, UpstreamDailyDto, UpstreamQuotaDto, UpstreamSubAccountDto, WindowLimitDto } from './api';
import { fmtDate, ListSearch, Modal, NumberInput, Pager, Segmented, SortTh, Switch, usePaged, useSort, Wizard, WizardStep } from './ui';

/** The scope-specific API calls a table/modal needs. Bound to the global or personal endpoints. */
export interface AccountApi {
  create: (b: unknown) => Promise<PoolStats>;
  update: (id: number, b: unknown) => Promise<PoolStats>;
  remove: (id: number) => Promise<unknown>;
  refreshOne: (id: number) => Promise<PoolStats>;
  refreshAll: () => Promise<PoolStats>;
  oauthStart: () => Promise<{ authorizeUrl: string; state: string }>;
  oauthComplete: (b: unknown) => Promise<PoolStats>;
  oauthReauthStart: (id: number) => Promise<{ authorizeUrl: string; state: string }>;
  oauthReauth: (id: number, b: unknown) => Promise<PoolStats>;
}

export const globalAccountApi: AccountApi = {
  create: api.createAccount, update: api.updateAccount, remove: api.deleteAccount,
  refreshOne: api.refreshOne, refreshAll: api.refreshAll, oauthStart: api.oauthStart, oauthComplete: api.oauthComplete,
  oauthReauthStart: api.oauthReauthStart, oauthReauth: api.oauthReauth,
};

export const personalAccountApi: AccountApi = {
  create: api.createMyAccount, update: api.updateMyAccount, remove: api.deleteMyAccount,
  refreshOne: api.refreshMyOne, refreshAll: api.refreshMyAll, oauthStart: api.myOauthStart, oauthComplete: api.myOauthComplete,
  oauthReauthStart: api.myOauthReauthStart, oauthReauth: api.myOauthReauth,
};

export type Scope = 'global' | 'personal';

const SHARE_HOURS = [{ h: 4, label: '4 h' }, { h: 24, label: '24 h' }, { h: 168, label: '7 days' }, { h: 336, label: '14 days' }];

/** Lend a personal account to the shared pool for a while, or take it back. */
export function ShareControl({ a, onShare }: { a: AccountDto; onShare: (until: string | null) => void }) {
  const [hours, setHours] = useState(4);
  const until = a.sharedUntil && new Date(a.sharedUntil) > new Date() ? new Date(a.sharedUntil) : null;
  if (until) {
    return <button className="sm ghost" title={`Shared with the pool until ${until.toLocaleString()}`} onClick={() => onShare(null)}>Stop sharing</button>;
  }
  return (
    <>
      <select className="sm" value={hours} onChange={(e) => setHours(+e.target.value)} title="How long to share this account with the pool" aria-label="Share for">
        {SHARE_HOURS.map((o) => <option key={o.h} value={o.h}>{o.label}</option>)}
      </select>
      <button className="sm ghost" onClick={() => onShare(new Date(Date.now() + hours * 3600_000).toISOString())}>Share</button>
    </>
  );
}

/* ---------------------------------------------------------------- limit freshness
   How old an account's limit reading is. Live traffic refreshes it on every response and the
   LimitProbe samples every ~30 minutes, so:
     fresh  (green) < 10 min — the account is carrying traffic, the figures are live;
     recent (grey)  < 1 h    — an idle account between two probe rounds, normal;
     stale  (amber) ≥ 1 h    — at least one probe round was missed: treat the bars with suspicion;
     never  (amber)          — nothing was ever observed.
   A manual ↻ is pointless right after a reading, so it is hidden for the first minute. */
export const FRESH_MS = 10 * 60_000;
export const RECENT_MS = 60 * 60_000;
export const REFRESH_COOLDOWN_MS = 60_000;
export type Freshness = 'fresh' | 'recent' | 'stale' | 'never';

export function freshnessOf(iso: string | null | undefined, now: number = Date.now()): Freshness {
  if (!iso) return 'never';
  const age = now - new Date(iso).getTime();
  if (!isFinite(age)) return 'never';
  if (age < FRESH_MS) return 'fresh';
  if (age < RECENT_MS) return 'recent';
  return 'stale';
}

/** The same age in as few characters as possible: "now", "4m", "2h", "3d". */
export function fmtAgoShort(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return 'never';
  const m = Math.floor(Math.max(0, now - new Date(iso).getTime()) / 60_000);
  return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

export function fmtAgo(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return 'never updated';
  const age = Math.max(0, now - new Date(iso).getTime());
  return age < 60_000 ? 'updated just now' : `updated ${fmtDuration(age)} ago`;
}

/** Whether a manual refresh makes sense: not within a minute of the last reading. */
export function canRefreshNow(a: Pick<AccountDto, 'limitsUpdatedAt'>, now: number = Date.now()): boolean {
  if (!a.limitsUpdatedAt) return true;
  return now - new Date(a.limitsUpdatedAt).getTime() >= REFRESH_COOLDOWN_MS;
}

/** A clock that ticks, so "3m ago" and the ↻ cooldown move on a page that doesn't poll. */
function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), everyMs); return () => clearInterval(t); }, [everyMs]);
  return now;
}

const FRESH_LABEL: Record<Freshness, string> = {
  fresh: 'live — updated in the last 10 minutes',
  recent: 'updated within the hour',
  stale: 'stale — no reading for over an hour',
  never: 'no limit reading yet',
};

function FreshnessNote({ a, now }: { a: AccountDto; now: number }) {
  // an API key has no windows of its own, unless it is a key to another claude-proxy
  if (a.type === 'API_KEY' && !a.upstream) return null;
  const at = a.type === 'API_KEY' ? a.upstream?.fetchedAt : a.limitsUpdatedAt;
  const f = freshnessOf(at, now);
  const exact = at ? new Date(at).toLocaleString() : 'never';
  return (
    <span className="freshness" title={`Limits ${FRESH_LABEL[f]}, ${fmtAgo(at, now)}\nLast reading: ${exact}`}>
      <span className={`fresh-dot ${f}`} aria-label={f} />
      <span className="hint">{fmtAgoShort(at, now)}</span>
    </span>
  );
}

/* ---------------------------------------------------------------- cells */

function WindowCell({ w, isApi, overage }: { w: WindowLimitDto | null; isApi: boolean; overage?: OverageDto | null }) {
  if (isApi) return <span className="hint">n/a</span>;
  if (!w || (w.usageFraction == null && w.resetAt == null && w.status !== 'REJECTED')) {
    return <span className="hint">—</span>;
  }
  const hasPct = w.usageFraction != null;
  const frac = w.usageFraction ?? (w.status === 'REJECTED' ? 1 : 0);
  // With paid credits enabled the subscription week can sit at 100% while the account keeps
  // serving. Anthropic reports the true figure separately (7d including credits) — show it, or
  // the row reads as "dead until the reset" when it is actually working and costing money.
  const withCredits = overage?.weeklyWithOverage;
  const showCredits = withCredits != null && frac >= 0.99;
  return (
    <div className={w.stale ? 'win stale' : 'win'} title={w.stale ? 'Relayed reading is old: the other proxy has not observed this window recently' : undefined}>
      <div className="win-top">
        <span>{hasPct ? fmtPct(frac) : (w.status === 'REJECTED' ? 'limited' : '—')}</span>
        <span>reset <b>{fmtReset(w.resetAt)}</b></span>
      </div>
      <div className="bar"><span style={{ width: `${Math.round(frac * 100)}%` }} /></div>
      {showCredits && (
        <div className="win-top" style={{ marginTop: 2 }} title="Weekly usage including paid credits: the subscription window is full, credits are covering the rest.">
          <span className="hint">with credits</span>
          <b className="hint">{fmtPct(withCredits!)}</b>
        </div>
      )}
    </div>
  );
}

/** A key to another claude-proxy whose quotas have been read at least once. */
const relaysQuota = (a: AccountDto) => a.type === 'API_KEY' && !!a.upstream?.fetchedAt;

const SUB_PLAN: Record<string, AccountKind> = { pro: 'PRO', max: 'MAX', ultra: 'ULTRA' };

/** The daily USD cap the other proxy puts on this key. Nothing at all when the key has no cap. */
function UsdCell({ d }: { d: UpstreamDailyDto }) {
  if (d.limitUsd == null) return null;
  const frac = d.limitUsd > 0 ? Math.min(1, d.usedUsd / d.limitUsd) : 1;
  const total = d.totalLimitUsd != null ? `\nAll sources: ${fmtUsd(d.totalUsedUsd ?? 0)} / ${fmtUsd(d.totalLimitUsd)}` : '';
  return (
    <div className="win usd" title={`Daily USD limit of this key on the other proxy (UTC day)${total}${d.exhausted ? '\nLimit reached: only the key owner\'s personal accounts serve there' : ''}`}>
      <div className="win-top">
        <span><b>{fmtUsd(d.usedUsd)}</b> / {fmtUsd(d.limitUsd)}</span>
        <span>reset <b>{fmtReset(d.resetAt)}</b></span>
      </div>
      <div className={d.exhausted ? 'bar full' : 'bar'}><span style={{ width: `${Math.round(frac * 100)}%` }} /></div>
    </div>
  );
}

function subPlanBadge(s: UpstreamSubAccountDto) {
  if (s.type === 'proxy') return <span className="badge muted" title="A key to yet another claude-proxy">proxy</span>;
  if (s.type === 'api_key') return <span className="badge muted">API key</span>;
  const k = s.plan ? SUB_PLAN[s.plan] : undefined;
  return k ? <span className={`badge plan plan-${k.toLowerCase()}`} title={KIND_HINT[k]}>{KIND_LABEL[k]}</span> : null;
}

/** One window of a sub-account on a single line: label, bar, percent, time to reset. */
function MiniWin({ label, w, unlimited }: { label: string; w: WindowLimitDto | null | undefined; unlimited?: boolean }) {
  const f = w?.usageFraction;
  return (
    <div className={w?.stale ? 'mini-win stale' : 'mini-win'} title={w?.resetAt ? `${label} window resets in ${fmtReset(w.resetAt)}` : undefined}>
      <span className="mini-label">{label}</span>
      {unlimited
        ? <span className="hint mini-none">no limit</span>
        : <>
            <div className="bar"><span style={{ width: `${Math.round((f ?? 0) * 100)}%` }} /></div>
            <span className="mini-pct">{f != null ? fmtPct(f) : '—'}</span>
            <span className="hint mini-reset">{w?.resetAt ? fmtReset(w.resetAt) : ''}</span>
          </>}
    </div>
  );
}

/** The other proxy's accounts this key can reach, in the order that side would try them. */
function UpstreamAccounts({ q }: { q: UpstreamQuotaDto }) {
  return (
    <div className="upstream-subs">
      {q.accounts.length === 0
        ? <div className="hint">The key reaches no account there.</div>
        : (
          <div className="sub-grid">
            {q.accounts.map((s, i) => (
              <div key={i} className={s.available ? 'sub-card' : 'sub-card off'}>
                <div className="sub-card-head">
                  {s.next && <span className="active-dot" title="The account the other proxy would pick next" aria-label="next" />}
                  <span className="trunc sub-name" title={s.name ?? undefined}>{s.name ?? <span className="hint">account {i + 1}</span>}</span>
                  {subPlanBadge(s)}
                  {s.scope === 'personal' && <span className="badge muted">personal</span>}
                  <span className="grow" />
                  <span className={s.available ? 'sub-state ok' : 'sub-state'}>{s.available ? 'free' : 'busy'}</span>
                </div>
                <MiniWin label="5h" w={s.fiveHour} unlimited={s.plan === 'ultra' && !s.fiveHour} />
                <MiniWin label="7d" w={s.weekly} />
              </div>
            ))}
          </div>
        )}
    </div>
  );
}

/** What is wrong on the other proxy's side, if anything. */
function upstreamBadge(a: AccountDto) {
  const q = a.upstream;
  if (!q) return null;
  if (q.daily?.exhausted) return <span className="badge bad" title="The other proxy's daily USD limit for this key is reached">$ limit reached</span>;
  if (q.fetchedAt && q.totalAccounts > 0 && q.availableAccounts === 0) return <span className="badge warn" title="No account behind this key has room right now">pool busy</span>;
  if (q.error) return <span className="badge warn" title={q.error}>usage n/a</span>;
  return null;
}

/** Plan badge for subscriptions, request profile for API keys. */
/** "proxy · gateway" / "proxy · routing": which datapath of the other claude-proxy the key belongs to. */
const proxyLabel = (a: AccountDto) => `proxy · ${a.upstream?.source === 'routing' ? 'routing' : 'gateway'}`;

/**
 * What kind of account a row is, in a word or two: a key to another claude-proxy, a key to
 * Anthropic's own API, a key to some other API, or a subscription by its plan.
 */
function planBadge(a: AccountDto) {
  if (a.upstream) return <span className="badge muted" title="A key to another claude-proxy: its windows and USD limit are read from that proxy's usage endpoint">{proxyLabel(a)}</span>;
  if (a.type === 'API_KEY') {
    const mode = MODE_LABEL[a.apiKeyMode ?? 'CLAUDE_CODE'];
    return a.baseUrl
      ? <span className="badge muted" title={`API key for ${hostOf(a.baseUrl) ?? a.baseUrl} (${mode} profile) — billed per token, no subscription windows`}>API key</span>
      : <span className="badge muted" title={`Anthropic API key (${mode} profile) — billed per token, no subscription windows`}>Claude API key</span>;
  }
  const k = a.kind ?? 'NONE';
  if (k === 'NONE') return <span className="badge muted" title={`${a.type.toLowerCase()} — plan not set`}>{a.type === 'OAUTH_STATIC' ? 'OAuth token' : 'Subscription'}</span>;
  return <span className={`badge plan plan-${k.toLowerCase()}`} title={KIND_HINT[k]}>{KIND_LABEL[k]}</span>;
}

/** What an API key talks to, in place of the two window columns it does not have. */
function ApiUpstreamCell({ a }: { a: AccountDto }) {
  const host = hostOf(a.baseUrl);
  return (
    <div className="api-upstream">
      <span className="mono">{host ?? 'api.anthropic.com'}</span>
      <span className="hint">{a.upstream
        ? (a.upstream.error ?? 'reading quotas…')
        : `${a.apiAuthStyle === 'BEARER' ? 'bearer token' : 'x-api-key'} · key checked every probe, no windows`}</span>
    </div>
  );
}

function healthBadge(a: AccountDto) {
  const cls = !a.enabled ? 'muted' : a.health === 'OK' ? 'ok' : a.health === 'REFRESH_FAILED' ? 'warn' : 'bad';
  const limited = a.rateLimitedUntil && new Date(a.rateLimitedUntil) > new Date();
  // an API key that fails its check is not a refresh problem — there is nothing to refresh
  const label = !a.enabled ? 'disabled' : limited ? 'limited'
    : a.type === 'API_KEY' && a.health !== 'OK' ? 'key rejected' : a.health.toLowerCase().replace('_', ' ');
  return <span className={`badge ${cls}`}>{label}</span>;
}

/** Why Anthropic says paid credits are unavailable, in words an operator can act on. */
const CREDIT_REASON: Record<string, string> = {
  free: 'plan has no usage credits',
  preference: 'turned off for this account',
  extra_usage_disabled: 'disabled by the organization',
  org_level_disabled: 'disabled at the organization level',
  network_error: 'Anthropic could not report credit state',
};

/**
 * Paid usage credits ("extra usage") on an account. Only shown once there is something to say:
 * credits actually serving traffic, or budget already spent. A plain subscription stays quiet.
 */
function creditsBadge(a: AccountDto) {
  const o = a.overage;
  // credits not allowed: the pool never routes into them, so there is nothing to report
  if (!o || !a.allowCredits) return null;
  // Anthropic reports the credit allowance either as its own window (`overage-utilization`,
  // what live traffic carries) or as a monthly budget; prefer the more specific one.
  const monthly = o.monthlyUtilization ?? o.utilization;
  const budget = monthly != null ? `\nCredit allowance spent: ${fmtPct(monthly)}` : '';
  const channel = o.channelUtilization != null ? `\nThis channel: ${fmtPct(o.channelUtilization)}` : '';
  const reset = o.resetAt ? `\nBudget resets ${fmtReset(o.resetAt)}` : '';
  // Credits keep the upstream serving, but the pool still drops an account past its threshold
  // unless it opted into fallback — so say so, or the account looks unusable for no reason.
  const skipped = !a.overThreshold && (a.usageFraction ?? 0) >= a.threshold
    ? '\n\nThe pool is skipping this account: it is over its threshold and not opted into fallback. Turn on "Over-threshold fallback" in Edit to keep routing to it (on credits).'
    : '';
  if (o.inUse) {
    return (
      <span className="badge warn" title={`Subscription window is spent — requests are being served from paid credits, at API rates.${budget}${channel}${reset}${skipped}`}>
        on credits{monthly != null ? ` ${fmtPct(monthly)}` : ''}
      </span>
    );
  }
  if (monthly != null && monthly > 0) {
    return (
      <span className="badge muted" title={`Paid credits available, partly spent this period.${budget}${channel}${reset}`}>
        credits {fmtPct(monthly)}
      </span>
    );
  }
  const reason = o.disabledReason ? CREDIT_REASON[o.disabledReason] ?? o.disabledReason : null;
  if (reason) {
    return <span className="badge muted" title={`No paid credits: ${reason}. The account stops at its subscription limit.`}>no credits</span>;
  }
  return null;
}

/** Free grace allowance on top of a saturated window — shown only while it is being drawn on. */
function graceBadge(a: AccountDto) {
  const g = a.grace;
  if (!g) return null;
  const active = (g.fiveHourUtilization ?? 0) > 0 || (g.weeklyUtilization ?? 0) > 0;
  if (!active) return null;
  const parts = [
    g.fiveHourUtilization != null ? `5h: ${fmtPct(g.fiveHourUtilization)}` : null,
    g.weeklyUtilization != null ? `7d: ${fmtPct(g.weeklyUtilization)}` : null,
  ].filter(Boolean).join(' · ');
  return <span className="badge muted" title={`Running on Anthropic's grace allowance past the window limit (free, unlike credits).\n${parts}`}>grace</span>;
}

/* ---------------------------------------------------------------- summary cards */

// Pool headroom in Pro-sized windows, shown as a percent: each subscription's remaining fraction is
// weighted by its plan (Pro ×1, Max ×5, Ultra ×20 for 5 hours / ×10 weekly) and summed, so an
// Ultra account contributes up to 2000%. The figure can exceed 100% and is shown out of the pool's
// total plan capacity; API keys have no windows and are left out. The normalized "% of capacity
// left" (always 0..100%) stays on hover.
const fmtPct = (n: number) => `${Math.round(n * 100)}%`;

/** Headroom card: plan-weighted remaining as a percent, out of the pool's plan capacity. */
function HeadroomCard({ label, s }: { label: ReactNode; s: PoolStats }) {
  const capPct = s.totalEffectiveCapacity > 0 ? s.totalEffectiveRemaining / s.totalEffectiveCapacity : 0;
  const wkPct = s.totalWeeklyCapacity > 0 ? s.totalWeeklyRemaining / s.totalWeeklyCapacity : 0;
  const title = `5h: ${Math.round(capPct * 100)}% of capacity left\n`
    + (s.totalWeeklyCapacity > 0 ? `weekly: ${Math.round(wkPct * 100)}% of capacity left` : 'weekly: n/a');
  return (
    <div className="card" title={title}>
      <div className="label">{label}</div>
      <div className="value">{fmtPct(s.totalEffectiveRemaining)} <small className="hint" style={{ fontSize: 13 }}>/ {fmtPct(s.totalEffectiveCapacity)} (5h)</small></div>
      <div className="hint">{s.totalWeeklyCapacity > 0 ? `weekly: ${fmtPct(s.totalWeeklyRemaining)} / ${fmtPct(s.totalWeeklyCapacity)} left` : 'weekly: n/a'}</div>
    </div>
  );
}

/**
 * Requests streaming from Anthropic *right now*, split by datapath. Pool-wide on the Dashboard
 * (everyone), own on "My Accounts". Replaces the all-time request counter, which said nothing
 * about what the proxy is doing at this moment — and is still available per account in the table.
 */
function ActiveSessionsCard({ s, scope }: { s: PoolStats; scope: Scope }) {
  const total = s.activeProxySessions + s.activeRoutingSessions;
  return (
    <div className="card">
      <div className="label">{scope === 'personal' ? 'My active sessions' : 'Active sessions'}</div>
      <div className="value">{total}</div>
      <div className="hint">{s.activeProxySessions} proxy · {s.activeRoutingSessions} routing</div>
      <div className="hint">{total === 0 ? 'nothing streaming' : 'streaming from Anthropic now'}</div>
    </div>
  );
}

export function PoolCards({ stats, scope, shared }: { stats: PoolStats; scope: Scope; shared?: PoolStats | null }) {
  const activeName = stats.activeAccountId ? stats.accounts.find((a) => a.id === stats.activeAccountId)?.name ?? `#${stats.activeAccountId}` : '—';
  return (
    <div className="cards" style={{ marginTop: 18 }}>
      <div className="card"><div className="label">{scope === 'personal' ? 'My accounts healthy' : 'Accounts healthy'}</div><div className="value">{stats.healthyAccounts}/{stats.totalAccounts}</div></div>
      <div className="card"><div className="label">Active now</div><div className="value" style={{ fontSize: 20 }}>{activeName}</div></div>
      <HeadroomCard label="Pool headroom" s={stats} />
      <ActiveSessionsCard s={stats} scope={scope} />
      <div className="card">
        <div className="label">Total cost</div>
        <div className="value">{fmtUsd(stats.totalCost)}</div>
        <div className="hint">{fmtTokens(stats.totalInputTokens)} in / {fmtTokens(stats.totalOutputTokens)} out</div>
        <div className="hint">{fmtTokens(stats.totalCacheReadTokens)} cache-r / {fmtTokens(stats.totalCacheWriteTokens)} cache-w</div>
      </div>
      <div className="card">
        <div className="label">Next reset</div>
        <div className="value" style={{ fontSize: 18 }}>5h: {fmtReset(stats.nextFiveHourReset)}</div>
        <div className="hint">weekly: {fmtReset(stats.nextWeeklyReset)}</div>
      </div>
      {shared && (
        <>
          <HeadroomCard label={<>Shared pool <span className="badge muted">global</span></>} s={shared} />
          <div className="card">
            <div className="label">Shared reset <span className="badge muted">global</span></div>
            <div className="value" style={{ fontSize: 18 }}>5h: {fmtReset(shared.nextFiveHourReset)}</div>
            <div className="hint">weekly: {fmtReset(shared.nextWeeklyReset)}</div>
          </div>
        </>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- rich table */

interface HoverState { a: AccountDto; x: number; y: number; }

/** Cursor-following breakdown for the "Total" tokens column (in/out/cache + cost + requests). */
function TokenTooltip({ h }: { h: HoverState }) {
  const { a } = h;
  const total = a.totalInputTokens + a.totalOutputTokens + a.totalCacheReadTokens + a.totalCacheWriteTokens;
  // clamp within the viewport so it never spills off the edges
  const left = Math.min(h.x + 16, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 210);
  const above = typeof window !== 'undefined' && h.y > window.innerHeight - 200;
  const top = above ? h.y - 200 : h.y + 16;
  const row = (label: string, val: string, cls = '') => (
    <div className={`tp-row ${cls}`.trim()}><span>{label}</span><b>{val}</b></div>
  );
  return (
    <div className="tokpop" style={{ left, top }}>
      {row('Input', a.totalInputTokens.toLocaleString())}
      {row('Output', a.totalOutputTokens.toLocaleString())}
      {row('Cache read', a.totalCacheReadTokens.toLocaleString())}
      {row('Cache write', a.totalCacheWriteTokens.toLocaleString())}
      <div className="tp-div" />
      {row('Total tokens', total.toLocaleString())}
      {row('Requests', a.totalRequests.toLocaleString())}
      {row('Cost', fmtUsd(a.totalCost), 'cost')}
    </div>
  );
}

/* ---------------------------------------------------------------- list filters
   Search + chips for big pools. Pure functions so the filter rules are testable on their own. */
export type HealthFilter = 'all' | 'ok' | 'problem';
export type PlanFilter = 'all' | AccountKind | 'API';
export type EnabledFilter = 'all' | 'on' | 'off';
export interface AccountFilters { health: HealthFilter; plan: PlanFilter; enabled: EnabledFilter; }
export const NO_FILTERS: AccountFilters = { health: 'all', plan: 'all', enabled: 'all' };

const isLimited = (a: AccountDto, now: number) => !!a.rateLimitedUntil && new Date(a.rateLimitedUntil).getTime() > now;
export const planOf = (a: AccountDto): PlanFilter => (a.type === 'API_KEY' ? 'API' : a.kind ?? 'NONE');

export function passesFilters(a: AccountDto, f: AccountFilters, now: number = Date.now()): boolean {
  const healthy = a.health === 'OK' && !isLimited(a, now);
  if (f.health === 'ok' && !healthy) return false;
  if (f.health === 'problem' && healthy) return false;
  if (f.plan !== 'all' && planOf(a) !== f.plan) return false;
  if (f.enabled === 'on' && !a.enabled) return false;
  if (f.enabled === 'off' && a.enabled) return false;
  return true;
}

/** Search over name, owner and group — the three things people remember an account by. */
export function matchesQuery(a: AccountDto, q: string, groupName?: string): boolean {
  return [a.name, a.ownerName, groupName].some((s) => !!s && s.toLowerCase().includes(q));
}

const PLAN_CHIP: Record<string, string> = { NONE: 'No plan', PRO: 'Pro', MAX: 'Max', ULTRA: 'Ultra', API: 'API key' };
/** Below this many rows the toolbar is noise: everything is on screen anyway. */
const TOOLBAR_MIN = 6;

function Chips<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <div className="chip-group" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" className={'chip' + (o.value === value ? ' on' : '')}
          aria-pressed={o.value === value} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

export function AccountsTable({ accounts, activeAccountId = null, groups, showGroup, showOwner = false, canManage, onEdit, onToggle, onRefreshOne, onShare, emptyText = 'No accounts yet.' }: {
  accounts: AccountDto[];
  activeAccountId?: number | null;
  groups: GroupDto[];
  showGroup: boolean;
  /** Admin oversight: a column naming whose personal account each row is. */
  showOwner?: boolean;
  canManage: boolean;
  onEdit: (a: AccountDto) => void;
  onToggle: (a: AccountDto, v: boolean) => void;
  onRefreshOne: (a: AccountDto) => void;
  onShare?: (a: AccountDto, until: string | null) => void;
  emptyText?: string;
}) {
  const groupName = (id: number | null) => groups.find((g) => g.id === id)?.name;
  const [hover, setHover] = useState<HoverState | null>(null);
  const [filters, setFilters] = useState<AccountFilters>(NO_FILTERS);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const toggleOpen = (id: number) => setOpen((o) => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const now = useNow();
  const filtered = accounts.filter((a) => passesFilters(a, filters, now));
  // the incoming order (by priority) is the table's own; a header click re-sorts on top of it
  const sort = useSort(filtered, {
    prio: (a) => a.priority,
    name: (a) => a.name,
    owner: (a) => a.ownerName ?? (a.ownerId != null ? `#${a.ownerId}` : null),
    group: (a) => (a.groupId != null ? groupName(a.groupId) ?? `#${a.groupId}` : null),
    five: (a) => (a.type === 'API_KEY' ? a.upstream?.fiveHour?.usageFraction : a.fiveHourLimited === false ? null : a.fiveHour?.usageFraction),
    weekly: (a) => (a.type === 'API_KEY' ? a.upstream?.weekly?.usageFraction : a.weekly?.usageFraction),
    total: (a) => a.totalInputTokens + a.totalOutputTokens + a.totalCacheReadTokens + a.totalCacheWriteTokens,
    status: (a) => a.health,
  });
  const list = usePaged(sort.rows, (a, q) => matchesQuery(a, q, groupName(a.groupId) ?? undefined));
  const setFilter = (patch: Partial<AccountFilters>) => { setFilters({ ...filters, ...patch }); list.setPage(0); };
  const plans = Array.from(new Set(accounts.map(planOf)));
  const narrowed = list.q.trim() !== '' || filters.health !== 'all' || filters.plan !== 'all' || filters.enabled !== 'all';
  const cols = 6 + (showGroup ? 1 : 0) + (showOwner ? 1 : 0) + (canManage ? 1 : 0);
  return (
    <>
      {accounts.length >= TOOLBAR_MIN && (
        <div className="list-toolbar acct-toolbar">
          <ListSearch value={list.q} onChange={list.setQ}
            placeholder={showOwner ? 'Search name, owner…' : showGroup ? 'Search name, group…' : 'Search accounts…'}
            count={narrowed ? `${list.matched} of ${accounts.length}` : `${accounts.length} accounts`} />
          <Chips<HealthFilter> label="Health" value={filters.health} onChange={(health) => setFilter({ health })}
            options={[{ value: 'all', label: 'Any health' }, { value: 'ok', label: 'Healthy' }, { value: 'problem', label: 'Problems' }]} />
          {plans.length > 1 && (
            <Chips<PlanFilter> label="Plan" value={filters.plan} onChange={(plan) => setFilter({ plan })}
              options={[{ value: 'all', label: 'Any plan' }, ...(['ULTRA', 'MAX', 'PRO', 'NONE', 'API'] as PlanFilter[])
                .filter((p) => plans.includes(p)).map((p) => ({ value: p, label: PLAN_CHIP[p] }))]} />
          )}
          <Chips<EnabledFilter> label="Enabled" value={filters.enabled} onChange={(enabled) => setFilter({ enabled })}
            options={[{ value: 'all', label: 'All' }, { value: 'on', label: 'Enabled' }, { value: 'off', label: 'Disabled' }]} />
          {narrowed && <button type="button" className="ghost sm" onClick={() => { setFilters(NO_FILTERS); list.setQ(''); }}>Clear</button>}
        </div>
      )}
    <div className="tablewrap acct-wrap">
      <table className="acct-table rtable">
        <thead>
          <tr>
            <SortTh k="prio" sort={sort} className="num col-md" title="Priority">Prio</SortTh><SortTh k="name" sort={sort}>Name</SortTh>
            {showOwner && <SortTh k="owner" sort={sort}>Owner</SortTh>}{showGroup && <SortTh k="group" sort={sort} className="col-lg">Group</SortTh>}
            <SortTh k="five" sort={sort}>5-hour</SortTh><SortTh k="weekly" sort={sort}>Weekly</SortTh>
            <SortTh k="total" sort={sort} className="num col-xl">Total</SortTh><SortTh k="status" sort={sort}>Status</SortTh>{canManage && <th><span className="sr-only">Actions</span></th>}
          </tr>
        </thead>
        <tbody>
          {list.rows.map((a) => {
            const total = a.totalInputTokens + a.totalOutputTokens + a.totalCacheReadTokens + a.totalCacheWriteTokens;
            const subs = a.upstream?.fetchedAt ? a.upstream : null;
            const expanded = !!subs && open.has(a.id);
            return (
            <Fragment key={a.id}>
            <tr className={a.enabled ? undefined : 'off'}>
              <td className="num col-md prio hide-stack">
                {/* outside the number's box, so the priorities stay one aligned column */}
                <span className="prio-num">
                  {a.id === activeAccountId && <span className="active-dot" title="Active — the account the pool is using now" aria-label="active" />}
                  {a.priority}
                </span>
              </td>
              <td className="cell-main cell-wrap">
                {/* The plan rides next to the name rather than in its own column: one column less
                    is what lets the table fit a laptop without scrolling sideways. */}
                <div className="acct-name">
                  {/* stacked layout only (the Prio column is hidden there) */}
                  <span className="prio-tag" title="Priority">
                    {a.id === activeAccountId && <span className="active-dot" title="Active — the account the pool is using now" />}#{a.priority}
                  </span>
                  <span className="trunc acct-title" title={a.name}>{a.name}</span>
                  {subs
                    ? (
                      // a key to another claude-proxy: its badge is what opens the accounts behind it
                      <button type="button" className="badge muted sub-toggle" aria-expanded={expanded} onClick={() => toggleOpen(a.id)}
                        title={`${subs.availableAccounts} of ${subs.totalAccounts} accounts behind this key are free — click to ${expanded ? 'hide' : 'show'} them`}>
                        {proxyLabel(a)} <span className="sub-count">{subs.totalAccounts}</span><span className="chev" aria-hidden />
                      </button>
                    )
                    : planBadge(a)}
                </div>
                <div className="acct-meta">
                  {showGroup && a.groupId != null && <span className="grouptag only-lg">{groupName(a.groupId) ?? `#${a.groupId}`}</span>}
                  {a.proxy && <span className="badge muted mono trunc" title={`Outbound ${a.proxy.type} proxy ${a.proxy.host}:${a.proxy.port}${a.proxy.username ? ` (user ${a.proxy.username})` : ''}`}>⇄ {a.proxy.type === 'SOCKS5' ? 'socks5' : 'http'} {a.proxy.host}</span>}
                </div>
              </td>
              {showOwner && <td data-label="Owner"><span className="trunc">{a.ownerName ?? <span className="hint">#{a.ownerId}</span>}</span></td>}
              {showGroup && <td className={'col-lg' + (a.groupId ? '' : ' hide-stack')} data-label="Group">{a.groupId ? <span className="grouptag">{groupName(a.groupId) ?? `#${a.groupId}`}</span> : <span className="hint">—</span>}</td>}
              {a.type === 'API_KEY' && relaysQuota(a)
                ? <>
                    <td data-label="5-hour">
                      {/* the key's USD limit is its shortest horizon: it goes with the 5-hour window, or replaces it */}
                      {(a.upstream!.fiveHour || a.upstream!.daily?.limitUsd == null) && <WindowCell w={a.upstream!.fiveHour ?? null} isApi={false} />}
                      {a.upstream!.daily && <UsdCell d={a.upstream!.daily} />}
                    </td>
                    <td data-label="Weekly"><WindowCell w={a.upstream!.weekly ?? null} isApi={false} /></td>
                  </>
                : a.type === 'API_KEY'
                ? <td colSpan={2} className="cell-wrap cell-full" data-label="Upstream"><ApiUpstreamCell a={a} /></td>
                : <>
                    <td data-label="5-hour">{a.fiveHourLimited === false
                      ? <span className="badge muted" title="This plan has no 5-hour window — Anthropic reports only the weekly limit (verified Ultra).">no 5h limit</span>
                      : <WindowCell w={a.fiveHour} isApi={false} />}</td>
                    <td data-label="Weekly"><WindowCell w={a.weekly} isApi={false} overage={a.allowCredits ? a.overage : null} /></td>
                  </>}
              <td className="num totalcell col-xl" data-label="Total tokens"
                onMouseEnter={(e) => setHover({ a, x: e.clientX, y: e.clientY })}
                onMouseMove={(e) => setHover({ a, x: e.clientX, y: e.clientY })}
                onMouseLeave={() => setHover((h) => (h?.a.id === a.id ? null : h))}>
                {fmtTokens(total)}
              </td>
              <td className="cell-wrap" data-label="Status">
                <div className="badge-row">
                  {healthBadge(a)}{upstreamBadge(a)}{creditsBadge(a)}{graceBadge(a)}
                  {a.sharedUntil && new Date(a.sharedUntil) > new Date() && <span className="badge active" title={`Lent to the shared pool until ${new Date(a.sharedUntil).toLocaleString()}`}>shared · {fmtDate(a.sharedUntil)}</span>}
                  <FreshnessNote a={a} now={now} />
                </div>
              </td>
              {canManage && (
                <td className="cell-actions">
                  <div className="row-actions acct-actions">
                    <Switch checked={a.enabled} onChange={(v) => onToggle(a, v)} label={`${a.name} enabled`} />
                    {onShare && <ShareControl a={a} onShare={(u) => onShare(a, u)} />}
                    <button className="sm ghost" onClick={() => onEdit(a)}>Edit</button>
                    {canRefreshNow(a, now)
                      ? <button className="sm ghost refresh-btn" onClick={() => onRefreshOne(a)} title="Refresh limits" aria-label={`Refresh limits of ${a.name}`}>↻</button>
                      : <span className="refresh-slot" title="Limits were read less than a minute ago" />}
                  </div>
                </td>
              )}
            </tr>
            {expanded && (
              <tr className="sub-row">
                <td colSpan={cols}><UpstreamAccounts q={subs!} /></td>
              </tr>
            )}
            </Fragment>
          ); })}
          {accounts.length === 0 && <tr><td colSpan={cols} className="empty">{emptyText}</td></tr>}
          {accounts.length > 0 && list.rows.length === 0 && <tr><td colSpan={cols} className="empty">No account matches.</td></tr>}
        </tbody>
      </table>
      {hover && <TokenTooltip h={hover} />}
    </div>
    <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
    </>
  );
}

/** Rough wall time of a background bulk probe: ~1s per account plus the server's pause between them. */
export const bulkRefreshMs = (count: number) => count * 1750 + 3000;

/** Confirmation before a bulk probe: it is a real request per subscription, so say how many. */
export function RefreshAllConfirm({ count, onConfirm, onClose }: { count: number; onConfirm: () => void; onClose: () => void }) {
  const noun = count === 1 ? 'account' : 'accounts';
  return (
    <Modal title="Refresh limits" onClose={onClose}
      footer={<><button className="ghost" onClick={onClose}>Cancel</button>
        <button disabled={count === 0} onClick={() => { onConfirm(); onClose(); }}>Probe {count} {noun}</button></>}>
      <p style={{ marginTop: 0 }}><b>{count}</b> {noun} will be probed.</p>
      <p className="hint">Each subscription gets a one-token request on its own credentials; API keys get a free key check.
        They run one at a time with a short pause in between, in the background — the table fills in as readings arrive.
        Limits also refresh on their own with live traffic and every ~30 minutes.</p>
    </Modal>
  );
}

/* ---------------------------------------------------------------- groups (global only) */

export function GroupSelect({ value, groups, onChange }: { value: number | null; groups: GroupDto[]; onChange: (v: number | null) => void }) {
  return (
    <select value={value ?? ''} onChange={(e) => onChange(e.target.value ? +e.target.value : null)}>
      <option value="">— ungrouped —</option>
      {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
    </select>
  );
}

/** One editable group row inside the modal: inline rename + delete. */
function GroupRow({ g, onChange, onAccountsChange }: { g: GroupDto; onChange: (g: GroupDto[]) => void; onAccountsChange: (s: PoolStats) => void }) {
  const [name, setName] = useState(g.name);
  const dirty = name.trim() !== g.name && name.trim() !== '';
  async function save() { if (dirty) onChange(await api.renameGroup(g.id, name.trim())); }
  async function del() {
    if (!confirm(`Delete group "${g.name}"? Accounts in it become ungrouped.`)) return;
    await api.deleteGroup(g.id); onChange(await api.groups()); onAccountsChange(await api.accounts());
  }
  return (
    <div className="grouprow">
      <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
      <span className="gr-count">{g.accountCount} acct{g.accountCount === 1 ? '' : 's'}</span>
      {dirty && <button className="sm" onClick={save}>Save</button>}
      <button className="sm danger" onClick={del}>Delete</button>
    </div>
  );
}

/** Modal to manage account groups: list current (rename/delete) + create new. */
export function GroupsModal({ groups, onChange, onAccountsChange, onClose }: {
  groups: GroupDto[]; onChange: (g: GroupDto[]) => void; onAccountsChange: (s: PoolStats) => void; onClose: () => void;
}) {
  const [name, setName] = useState('');
  async function create() { if (!name.trim()) return; onChange(await api.createGroup(name.trim())); setName(''); }
  return (
    <Modal title="Account groups" onClose={onClose} footer={<button className="ghost" onClick={onClose}>Close</button>}>
      <p className="hint" style={{ marginTop: 0 }}>Group accounts to grant users access to a subset. Ungrouped accounts are usable by everyone.</p>
      <div style={{ marginBottom: 16 }}>
        {groups.length === 0 && <p className="hint">No groups yet.</p>}
        {groups.map((g) => <GroupRow key={g.id} g={g} onChange={onChange} onAccountsChange={onAccountsChange} />)}
      </div>
      <label className="field" style={{ marginBottom: 0 }}><span>New group</span>
        <div className="row">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="group name" onKeyDown={(e) => e.key === 'Enter' && create()} />
          <button onClick={create}>Add</button>
        </div>
      </label>
    </Modal>
  );
}

/* ---------------------------------------------------------------- form pieces */

export const KIND_LABEL: Record<AccountKind, string> = { NONE: 'None', PRO: 'Pro', MAX: 'Max', ULTRA: 'Ultra' };
const KIND_HINT: Record<AccountKind, string> = {
  NONE: 'Plan unknown — counts as one Pro-sized window in pool headroom.',
  PRO: 'Pro: 5-hour session window + weekly limit.',
  MAX: 'Max (formerly Max 5x): 5× Pro in both windows.',
  ULTRA: 'Ultra (formerly Max 20x): weekly limit 10× Pro; verified accounts have no 5-hour window.',
};
const MODE_LABEL: Record<ApiKeyMode, string> = { ANTHROPIC_API: 'Anthropic API', AGENT_SDK: 'Agent SDK', CLAUDE_CODE: 'Claude Code' };
const MODE_HINT: Record<ApiKeyMode, string> = {
  CLAUDE_CODE: 'Forwarded exactly as Claude Code sent it (CLI identity kept). Right for Console keys used as Claude Code, and for another Claude Code proxy.',
  AGENT_SDK: 'Presented as the Claude Agent SDK: SDK user agent and system line, no billing header. Plan-included API credits cover Agent SDK traffic.',
  ANTHROPIC_API: 'A plain Messages API call: Claude Code prompt, identity metadata and CLI headers are stripped.',
};

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).host; } catch { return url; }
}

/** Kind picker shown for subscriptions only. */
function KindField({ value, onChange }: { value: AccountKind; onChange: (k: AccountKind) => void }) {
  return (
    <div className="field">
      <span>Plan</span>
      <Segmented<AccountKind> value={value} onChange={onChange}
        options={(['NONE', 'PRO', 'MAX', 'ULTRA'] as AccountKind[]).map((k) => ({ value: k, label: KIND_LABEL[k] }))} />
      <small className="hint field-note">{KIND_HINT[value]}</small>
    </div>
  );
}

interface ApiFieldsState { mode: ApiKeyMode; baseUrl: string; authStyle: ApiAuthStyle }

/** Request profile + custom upstream for an API key. */
function ApiFields({ v, onChange }: { v: ApiFieldsState; onChange: (v: ApiFieldsState) => void }) {
  return (
    <div>
      <label className="field"><span>Base URL <small className="hint">— empty = api.anthropic.com</small></span>
        <input className="mono" value={v.baseUrl} onChange={(e) => onChange({ ...v, baseUrl: e.target.value })}
          placeholder="https://other-proxy.example.com/gateway" />
        <small className="hint field-note">Any Anthropic-compatible endpoint — another Claude Code proxy, a corporate gateway. Requests go to <span className="mono">{'<base>'}/v1/…</span>.</small>
      </label>
      <div className="field">
        <span>Send the key as</span>
        <Segmented<ApiAuthStyle> value={v.authStyle} onChange={(authStyle) => onChange({ ...v, authStyle })} options={[
          { value: 'X_API_KEY', label: 'x-api-key' },
          { value: 'BEARER', label: 'Authorization: Bearer' },
        ]} />
      </div>
      <div className="field">
        <span>Request profile</span>
        <Segmented<ApiKeyMode> value={v.mode} onChange={(mode) => onChange({ ...v, mode })}
          options={(['CLAUDE_CODE', 'AGENT_SDK', 'ANTHROPIC_API'] as ApiKeyMode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))} />
        <small className="hint field-note">{MODE_HINT[v.mode]}</small>
      </div>
    </div>
  );
}

interface ProxyState { type: ProxyType; host: string; port: number; username: string; password: string; clearPassword: boolean }

const DEFAULT_PORT: Record<ProxyType, number> = { NONE: 0, HTTP: 3128, SOCKS5: 1080 };

function proxyState(p: AccountProxyDto | null | undefined): ProxyState {
  return p
    ? { type: p.type, host: p.host, port: p.port, username: p.username ?? '', password: '', clearPassword: false }
    : { type: 'NONE', host: '', port: 0, username: '', password: '', clearPassword: false };
}

/** Request body for the proxy; password null = keep what is stored. */
function proxyBody(p: ProxyState, stored?: AccountProxyDto | null) {
  if (p.type === 'NONE') return { type: 'NONE' };
  const password = p.clearPassword ? '' : p.password !== '' ? p.password : stored ? null : '';
  return { type: p.type, host: p.host.trim(), port: p.port, username: p.username.trim(), password };
}

/** Outbound proxy for every upstream call of this account. */
function ProxyFields({ v, stored, onChange }: { v: ProxyState; stored?: AccountProxyDto | null; onChange: (v: ProxyState) => void }) {
  const set = (patch: Partial<ProxyState>) => onChange({ ...v, ...patch });
  return (
    <div>
      <div className="field">
        <Segmented<ProxyType> value={v.type}
          onChange={(type) => set({ type, port: v.port && v.type !== 'NONE' ? v.port : DEFAULT_PORT[type] })}
          options={[{ value: 'NONE', label: 'Direct' }, { value: 'HTTP', label: 'HTTP' }, { value: 'SOCKS5', label: 'SOCKS5' }]} />
        <small className="hint field-note">
          {v.type === 'NONE'
            ? 'Requests leave from the server itself (or the deployment-wide ANTHROPIC_PROXY_URL).'
            : `Inference, chat, limit probes and token refresh for this account all go through this proxy${v.type === 'SOCKS5' ? '; hostnames are resolved by the proxy' : ' (HTTP CONNECT)'}. It never falls back to direct.`}
        </small>
      </div>
      {v.type !== 'NONE' && (
        <>
          <div className="grid-host">
            <label className="field"><span>Host</span><input className="mono" value={v.host} onChange={(e) => set({ host: e.target.value })} placeholder="proxy.example.com" /></label>
            <label className="field"><span>Port</span><NumberInput value={v.port} onChange={(port) => set({ port: Math.trunc(port) })} min={1} max={65535} /></label>
          </div>
          <div className="grid2">
            <label className="field"><span>Username <small className="hint">optional</small></span><input value={v.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" /></label>
            <label className="field"><span>Password</span>
              <input type="password" value={v.password} disabled={v.clearPassword} autoComplete="new-password"
                onChange={(e) => set({ password: e.target.value })}
                placeholder={stored?.hasPassword && !v.clearPassword ? '•••••• stored — empty keeps it' : ''} />
            </label>
          </div>
          {stored?.hasPassword && (
            <label className="field switch-field"><span>Remove stored password</span><Switch checked={v.clearPassword} onChange={(clearPassword) => set({ clearPassword, password: '' })} /></label>
          )}
        </>
      )}
    </div>
  );
}

/** Pure: which wizard steps an account type gets. Only API keys have an upstream to configure. */
export function accountStepSkips(isApi: boolean): Record<'upstream', boolean> {
  return { upstream: !isApi };
}

/** Client-side checks that would otherwise come back as a 400 after the last step. */
export function baseUrlProblem(url: string): string | null {
  const u = url.trim();
  if (!u) return null;
  return /^https?:\/\/[^/\s]+/i.test(u) ? null : 'Base URL must be an http(s):// URL';
}
export function proxyProblem(p: { type: ProxyType; host: string; port: number }): string | null {
  if (p.type === 'NONE') return null;
  if (!p.host.trim()) return 'Proxy host is required';
  if (!(p.port >= 1 && p.port <= 65535)) return 'Proxy port must be 1–65535';
  return null;
}

function proxySummary(p: ProxyState): string {
  return p.type === 'NONE' ? 'direct' : `${p.type === 'SOCKS5' ? 'SOCKS5' : 'HTTP'} ${p.host || '?'}:${p.port}${p.username ? ` (user ${p.username})` : ''}`;
}

function Review({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="review">
      {rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
    </dl>
  );
}

/* ---------------------------------------------------------------- edit modal
   The same sections as the add wizard, laid out all at once by default: an edit is usually one
   field, and paging through steps to reach it would be busywork. */

export function AccountEditModal({ a, groups, scope, update, accountApi, onClose, onSaved, onDelete }: {
  a: AccountDto; groups: GroupDto[]; scope: Scope; update: AccountApi['update']; accountApi?: AccountApi;
  onClose: () => void; onSaved: (s: PoolStats) => void;
  /** Deletes the account; the dialog asks first and closes after. */
  onDelete?: () => Promise<unknown>;
}) {
  const [name, setName] = useState(a.name);
  const [prio, setPrio] = useState(a.priority);
  const [thrPct, setThrPct] = useState(Math.round(a.threshold * 100));
  const [kind, setKind] = useState<AccountKind>(a.kind ?? 'NONE');
  const [overThreshold, setOverThreshold] = useState(a.overThreshold);
  const [allowCredits, setAllowCredits] = useState(!!a.allowCredits);
  const [group, setGroup] = useState<number | null>(a.groupId);
  const [deviceId, setDeviceId] = useState(a.deviceId ?? '');
  const [accountUuid, setAccountUuid] = useState(a.accountUuid ?? '');
  const [apiFields, setApiFields] = useState<ApiFieldsState>({
    mode: a.apiKeyMode ?? 'CLAUDE_CODE', baseUrl: a.baseUrl ?? '', authStyle: a.apiAuthStyle ?? 'X_API_KEY',
  });
  const [proxy, setProxy] = useState<ProxyState>(proxyState(a.proxy));
  const isApi = a.type === 'API_KEY';
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isGlobal = scope === 'global';
  const [reauth, setReauth] = useState<{ state: string; authorizeUrl: string } | null>(null);
  const [reauthCode, setReauthCode] = useState('');

  async function startReauth() {
    if (!accountApi) return;
    setBusy(true);
    setErr(null);
    try {
      const session = await accountApi.oauthReauthStart(a.id);
      setReauth(session);
      window.open(session.authorizeUrl, '_blank', 'noopener,noreferrer');
    } catch (e: any) {
      setErr(e.message);
    } finally { setBusy(false); }
  }
  async function completeReauth() {
    if (!accountApi || !reauth) return;
    setBusy(true);
    setErr(null);
    try {
      onSaved(await accountApi.oauthReauth(a.id, { state: reauth.state, code: reauthCode }));
    } catch (e: any) {
      setReauth(null);
      setReauthCode('');
      setErr(e.message);
    } finally { setBusy(false); }
  }

  async function save() {
    setBusy(true); setErr(null);
    try {
      const body: any = { name, priority: prio, deviceId: deviceId.trim() || undefined, proxy: proxyBody(proxy, a.proxy) };
      if (isApi) {
        body.apiKeyMode = apiFields.mode;
        body.baseUrl = apiFields.baseUrl.trim(); // "" = back to api.anthropic.com
        body.apiAuthStyle = apiFields.authStyle;
      } else {
        Object.assign(body, { threshold: thrPct / 100, kind, overThreshold, allowCredits });
        // "" clears it; the next token refresh looks it up again from the profile when it can.
        if (accountUuid.trim() !== (a.accountUuid ?? '')) body.accountUuid = accountUuid.trim();
      }
      if (isGlobal) { body.groupId = group; body.clearGroup = group == null; }
      onSaved(await update(a.id, body));
    } catch (e: any) { setErr(e.message); setBusy(false); }
  }
  async function remove() {
    if (!onDelete || !confirm(`Delete account "${a.name}"? Its usage history stays, the credentials are gone.`)) return;
    setBusy(true); setErr(null);
    try { await onDelete(); onClose(); } catch (e: any) { setErr(e.message); setBusy(false); }
  }
  // 64-hex, shaped like a genuine Claude Code device id.
  function regen() {
    const b = new Uint8Array(32); crypto.getRandomValues(b);
    setDeviceId(Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));
  }
  // The device id only reaches upstream inside Claude Code's metadata, which an API-profile key strips.
  const showDevice = !isApi || apiFields.mode !== 'ANTHROPIC_API';
  const skips = accountStepSkips(isApi);

  const steps: WizardStep[] = [
    {
      key: 'account', title: 'Account',
      invalid: name.trim() ? null : 'The account needs a name',
      content: (
        <>
          <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <p className="hint">Type <b>{isApi ? 'API key' : a.type.toLowerCase()}</b>{a.ownerName ? <> · owned by <b>{a.ownerName}</b></> : null} · created {new Date(a.createdAt).toLocaleString()}</p>
          {!isApi && accountApi && (
            <div className="field"><span>Login<br /><small className="hint">Sign in to the same Anthropic account to replace its credentials and keep its settings and usage history.</small></span>
              {!reauth
                ? <div className="row"><button className="ghost sm" type="button" disabled={busy} onClick={startReauth}>Re-authorize</button></div>
                : <>
                    <p className="hint"><a href={reauth.authorizeUrl} target="_blank" rel="noreferrer">Open the authorization page</a> and paste the code after approving.</p>
                    <div className="row">
                      <input value={reauthCode} onChange={(e) => setReauthCode(e.target.value)} placeholder="paste code (or code#state)" />
                      <button className="sm" type="button" disabled={busy || !reauthCode.trim()} onClick={completeReauth}>{busy ? '…' : 'Complete'}</button>
                    </div>
                  </>}
            </div>
          )}
          <details className="form-advanced">
            <summary>Identity</summary>
            {showDevice && (
              <label className="field"><span>Device ID (per-account fingerprint sent in request body)</span>
                <div className="row"><input className="mono" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} placeholder="64 hex chars" /><button className="ghost sm" onClick={regen} type="button">Regenerate</button></div>
              </label>
            )}
            {!isApi && (
              <label className="field"><span>Account UUID (Anthropic account sent in request metadata)<br /><small className="hint">Filled in at login or from the profile; set by hand for tokens without the profile scope.</small></span>
                <input className="mono" value={accountUuid} onChange={(e) => setAccountUuid(e.target.value)} placeholder="not known yet" />
              </label>
            )}
          </details>
        </>
      ),
    },
    {
      key: 'routing', title: 'Routing',
      content: (
        <>
          <div className="grid2">
            <label className="field"><span>Priority (lower = used first)</span><NumberInput value={prio} onChange={(v) => setPrio(Math.trunc(v))} allowNegative /></label>
            {isGlobal && <label className="field"><span>Group</span><GroupSelect value={group} groups={groups} onChange={setGroup} /></label>}
            {!isApi && <label className="field"><span>Threshold (%)</span><NumberInput value={thrPct} onChange={setThrPct} min={0} max={100} /></label>}
          </div>
          {!isApi && (
            <>
              <KindField value={kind} onChange={setKind} />
              <label className="field switch-field">
                <span>Over-threshold fallback<br /><small className="hint">Keep using this account past its threshold when every account is saturated. Off by default.</small></span>
                <Switch checked={overThreshold} onChange={setOverThreshold} />
              </label>
              <label className="field switch-field">
                <span>Allow paid credits<br /><small className="hint">Once the subscription window is spent, keep routing here and pay API rates from usage credits. Off: the account leaves rotation until its window resets.</small></span>
                <Switch checked={allowCredits} onChange={setAllowCredits} />
              </label>
            </>
          )}
        </>
      ),
    },
    {
      key: 'upstream', title: 'Upstream', skip: skips.upstream,
      invalid: baseUrlProblem(apiFields.baseUrl),
      content: <ApiFields v={apiFields} onChange={setApiFields} />,
    },
    {
      key: 'proxy', title: 'Outbound proxy',
      invalid: proxyProblem(proxy),
      content: <ProxyFields v={proxy} stored={a.proxy} onChange={setProxy} />,
    },
  ];

  return (
    <Modal title={`Edit ${a.name}`} onClose={onClose} width={640}>
      <Wizard steps={steps} finishLabel="Save" busy={busy} onFinish={save} onCancel={onClose} error={err}
        footStart={onDelete && <button type="button" className="danger" disabled={busy} onClick={remove}>Delete</button>} />
    </Modal>
  );
}

/* ---------------------------------------------------------------- add wizard */

export type AddMethod = 'oauth' | 'apikey' | 'tokens';
const METHOD_LABEL: Record<AddMethod, string> = { oauth: 'Login with Claude', apikey: 'API key', tokens: 'OAuth tokens' };

export function AddAccountModal({ scope, groups, accountApi, onClose, onDone }: {
  scope: Scope; groups: GroupDto[]; accountApi: AccountApi; onClose: () => void; onDone: (s: PoolStats) => void;
}) {
  const isGlobal = scope === 'global';
  const [method, setMethod] = useState<AddMethod>('oauth');
  // common config
  const [name, setName] = useState('');
  const [groupId, setGroupId] = useState<number | null>(null);
  const [priority, setPriority] = useState(100);
  const [thresholdPct, setThresholdPct] = useState(90);
  const [kind, setKind] = useState<AccountKind>('MAX');
  const [proxy, setProxy] = useState<ProxyState>(proxyState(null));
  // credential fields
  const [apiFields, setApiFields] = useState<ApiFieldsState>({ mode: 'CLAUDE_CODE', baseUrl: '', authStyle: 'X_API_KEY' });
  const [apiKey, setApiKey] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  // oauth flow
  const [oauthState, setOauthState] = useState<string | null>(null);
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const isApi = method === 'apikey';
  const groupBody = () => (isGlobal ? { groupId } : {});
  // without a refresh token the account cannot renew itself: that is what OAUTH_STATIC means
  const tokenType = refreshToken.trim() ? 'OAUTH' : 'OAUTH_STATIC';

  async function submitCred() {
    setBusy(true); setErr(null);
    try {
      const body: any = { name, type: isApi ? 'API_KEY' : tokenType, priority, proxy: proxyBody(proxy), ...groupBody() };
      if (isApi) {
        Object.assign(body, { apiKey, apiKeyMode: apiFields.mode, baseUrl: apiFields.baseUrl.trim() || undefined, apiAuthStyle: apiFields.authStyle });
      } else {
        Object.assign(body, { accessToken, threshold: thresholdPct / 100, kind });
        if (refreshToken.trim()) body.refreshToken = refreshToken.trim();
      }
      onDone(await accountApi.create(body));
      onClose();
    } catch (e: any) { setErr(e.message); setBusy(false); }
  }
  async function startOauth() {
    setErr(null);
    try { const r = await accountApi.oauthStart(); setOauthState(r.state); setOauthUrl(r.authorizeUrl); setCode(''); window.open(r.authorizeUrl, '_blank'); }
    catch (e: any) { setErr(e.message); }
  }
  async function completeOauth() {
    if (!oauthState) return; setBusy(true); setErr(null);
    try {
      onDone(await accountApi.oauthComplete({ state: oauthState, code, name, priority, threshold: thresholdPct / 100, kind, proxy: proxyBody(proxy), ...groupBody() }));
      onClose();
    } catch (e: any) {
      // the state is single-use server-side: a failed exchange needs a fresh sign-in
      setOauthState(null); setOauthUrl(null); setCode('');
      setErr(`${e.message} — start the sign-in again on the Account step.`);
      setBusy(false);
    }
  }

  const credentialProblem = !name.trim() ? 'Name the account'
    : method === 'apikey' ? (apiKey.trim() ? null : 'Paste the API key')
    : method === 'tokens' ? (accessToken.trim() ? null : 'Paste the access token')
    : !oauthState ? 'Sign in with Claude first'
    : code.trim() ? null : 'Paste the authorization code';
  const skips = accountStepSkips(isApi);
  const groupLabel = groupId == null ? 'ungrouped' : groups.find((g) => g.id === groupId)?.name ?? `#${groupId}`;

  const steps: WizardStep[] = [
    {
      key: 'account', title: 'Account',
      hint: 'How this account authenticates upstream, and what to call it.',
      invalid: credentialProblem,
      content: (
        <>
          <div className="field">
            <Segmented<AddMethod> value={method} onChange={(m) => { setMethod(m); setErr(null); }}
              options={(['oauth', 'apikey', 'tokens'] as AddMethod[]).map((m) => ({ value: m, label: METHOD_LABEL[m] }))} />
          </div>
          <label className="field"><span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)}
              placeholder={isApi ? 'e.g. console-key-1' : 'e.g. max-account-1'} />
          </label>
          {method === 'oauth' && (
            !oauthState ? (
              <div className="field">
                <p className="hint" style={{ marginTop: 0 }}>Runs the same OAuth flow as the Claude Code client: a tab opens, you approve, and paste the code back here. The account is created on the last step.</p>
                <button type="button" onClick={startOauth}>Open Claude sign-in</button>
              </div>
            ) : (
              <>
                <p className="hint">If the tab didn't open: <a href={oauthUrl!} target="_blank" rel="noreferrer">open the authorize page</a>. The code is short-lived — finish the remaining steps without a long pause.</p>
                <label className="field"><span>Authorization code</span>
                  <div className="row">
                    <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="paste code (or code#state)" />
                    <button type="button" className="ghost sm" onClick={startOauth}>Restart</button>
                  </div>
                </label>
              </>
            )
          )}
          {method === 'apikey' && (
            <label className="field"><span>API key / token</span>
              <input className="mono" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-ant-api03-… or another proxy's token" autoComplete="off" />
            </label>
          )}
          {method === 'tokens' && (
            <>
              <label className="field"><span>Access token</span><input className="mono" value={accessToken} onChange={(e) => setAccessToken(e.target.value)} placeholder="sk-ant-oat01-…" autoComplete="off" /></label>
              <label className="field"><span>Refresh token <small className="hint">optional — without it the account can't renew itself</small></span>
                <input className="mono" value={refreshToken} onChange={(e) => setRefreshToken(e.target.value)} placeholder="sk-ant-ort01-…" autoComplete="off" />
              </label>
            </>
          )}
        </>
      ),
    },
    {
      key: 'routing', title: 'Routing',
      hint: isApi ? 'Where the key sits in the rotation.' : 'Plan size and where the account sits in the rotation.',
      content: (
        <>
          {!isApi && <KindField value={kind} onChange={setKind} />}
          <div className="grid2">
            <label className="field"><span>Priority (lower = used first)</span><NumberInput value={priority} onChange={(v) => setPriority(Math.trunc(v))} allowNegative /></label>
            {!isApi && <label className="field"><span>Threshold (%)</span><NumberInput value={thresholdPct} onChange={setThresholdPct} min={0} max={100} /></label>}
            {isGlobal && <label className="field"><span>Group</span><GroupSelect value={groupId} groups={groups} onChange={setGroupId} /></label>}
          </div>
        </>
      ),
    },
    {
      key: 'upstream', title: 'Upstream', skip: skips.upstream,
      hint: 'Where the key is sent and how requests are shaped.',
      invalid: baseUrlProblem(apiFields.baseUrl),
      content: <ApiFields v={apiFields} onChange={setApiFields} />,
    },
    {
      key: 'proxy', title: 'Outbound proxy',
      invalid: proxyProblem(proxy),
      content: <ProxyFields v={proxy} onChange={setProxy} />,
    },
    {
      key: 'review', title: 'Review',
      content: (
        <Review rows={[
          ['Method', METHOD_LABEL[method] + (method === 'tokens' ? ` (${tokenType === 'OAUTH' ? 'auto-refresh' : 'access only'})` : '')],
          ['Name', name || <span className="hint">—</span>],
          ...(isApi ? [] : [['Plan', KIND_LABEL[kind]] as [string, ReactNode], ['Threshold', `${thresholdPct}%`] as [string, ReactNode]]),
          ['Priority', String(priority)],
          ...(isGlobal ? [['Group', groupLabel] as [string, ReactNode]] : []),
          ...(isApi ? [
            ['Upstream', <span className="mono">{hostOf(apiFields.baseUrl.trim()) ?? 'api.anthropic.com'}</span>] as [string, ReactNode],
            ['Profile', `${MODE_LABEL[apiFields.mode]} · ${apiFields.authStyle === 'BEARER' ? 'bearer' : 'x-api-key'}`] as [string, ReactNode],
          ] : []),
          ['Proxy', proxySummary(proxy)],
        ]} />
      ),
    },
  ];

  return (
    <Modal title={isGlobal ? 'Add account' : 'Add my account'} onClose={onClose} width={640}>
      <Wizard steps={steps} finishLabel={method === 'oauth' ? 'Complete & add' : 'Add account'} busy={busy}
        onFinish={method === 'oauth' ? completeOauth : submitCred} onCancel={onClose} error={err} />
    </Modal>
  );
}
