// Shared account UI: the rich pool table, summary cards, add/edit modals and group
// management. Used by the Dashboard (global pool), My Accounts (personal) and the
// admin oversight view on the Users page.
import { Fragment, ReactNode, useEffect, useState } from 'react';
import { AccountDto, AccountKind, AccountProxyDto, ApiAuthStyle, ApiKeyMode, api, fmtDuration, fmtReset, fmtTokens, fmtUsd, GroupDto, OverageDto, PoolStats, ProxyType, UpstreamDailyDto, UpstreamQuotaDto, UpstreamSubAccountDto, WindowLimitDto } from './api';
import { fmtDate, ListSearch, Modal, NumberInput, Pager, Segmented, SortTh, Switch, usePaged, useSort, Wizard, WizardStep } from './ui';
import { plural, t } from './i18n';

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
    return <button className="sm ghost" title={t('Lent to the shared pool until {time}', { time: until.toLocaleString() })} onClick={() => onShare(null)}>{t('Stop sharing')}</button>;
  }
  return (
    <>
      <select className="sm" value={hours} onChange={(e) => setHours(+e.target.value)} title={t('How long to share with the pool')} aria-label={t('Share for')}>
        {SHARE_HOURS.map((o) => <option key={o.h} value={o.h}>{t(o.label)}</option>)}
      </select>
      <button className="sm ghost" onClick={() => onShare(new Date(Date.now() + hours * 3600_000).toISOString())}>{t('Share to pool')}</button>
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
  if (!iso) return t('never');
  const m = Math.floor(Math.max(0, now - new Date(iso).getTime()) / 60_000);
  return m < 1 ? t('now') : m < 60 ? t('{n}m', { n: m }) : m < 1440 ? t('{n}h', { n: Math.floor(m / 60) }) : t('{n}d', { n: Math.floor(m / 1440) });
}

export function fmtAgo(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return t('never updated');
  const age = Math.max(0, now - new Date(iso).getTime());
  return age < 60_000 ? t('updated just now') : t('updated {ago} ago', { ago: fmtDuration(age) });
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
  fresh: 'live, updated in the last 10 min',
  recent: 'updated within the hour',
  stale: 'stale, no reading for over an hour',
  never: 'no reading yet',
};

function FreshnessNote({ a, now }: { a: AccountDto; now: number }) {
  // an API key has no windows of its own, unless it is a key to another claude-proxy
  if (a.type === 'API_KEY' && !a.upstream) return null;
  const at = a.type === 'API_KEY' ? a.upstream?.fetchedAt : a.limitsUpdatedAt;
  const f = freshnessOf(at, now);
  const exact = at ? new Date(at).toLocaleString() : t('never');
  return (
    <span className="freshness" title={t('Limits: {state}, {ago}\nLast reading: {time}', { state: t(FRESH_LABEL[f]), ago: fmtAgo(at, now), time: exact })}>
      <span className={`fresh-dot ${f}`} aria-label={t(f)} />
      <span className="hint">{fmtAgoShort(at, now)}</span>
    </span>
  );
}

/* ---------------------------------------------------------------- cells */

function WindowCell({ w, isApi, overage }: { w: WindowLimitDto | null; isApi: boolean; overage?: OverageDto | null }) {
  if (isApi) return <span className="hint">{t('n/a')}</span>;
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
    <div className={w.stale ? 'win stale' : 'win'} title={w.stale ? t('Stale reading from the other proxy') : undefined}>
      <div className="win-top">
        <span>{hasPct ? fmtPct(frac) : (w.status === 'REJECTED' ? t('limited') : '—')}</span>
        <span>{t('reset')} <b>{fmtReset(w.resetAt)}</b></span>
      </div>
      <div className="bar"><span style={{ width: `${Math.round(frac * 100)}%` }} /></div>
      {showCredits && (
        <div className="win-top" style={{ marginTop: 2 }} title={t('Weekly usage including paid credits. The window is full; credits cover the rest.')}>
          <span className="hint">{t('with credits')}</span>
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
  const lines = [t('Daily USD limit of this key on the other proxy (UTC day)')];
  if (d.totalLimitUsd != null) lines.push(t('All sources: {used} / {limit}', { used: fmtUsd(d.totalUsedUsd ?? 0), limit: fmtUsd(d.totalLimitUsd) }));
  if (d.exhausted) lines.push(t("Limit reached: only the key owner's personal accounts serve"));
  return (
    <div className="win usd" title={lines.join('\n')}>
      <div className="win-top">
        <span><b>{fmtUsd(d.usedUsd)}</b> / {fmtUsd(d.limitUsd)}</span>
        <span>{t('reset')} <b>{fmtReset(d.resetAt)}</b></span>
      </div>
      <div className={d.exhausted ? 'bar full' : 'bar'}><span style={{ width: `${Math.round(frac * 100)}%` }} /></div>
    </div>
  );
}

function subPlanBadge(s: UpstreamSubAccountDto) {
  if (s.type === 'proxy') return <span className="badge muted" title={t('Key to another claude-proxy')}>{t('proxy')}</span>;
  if (s.type === 'api_key') return <span className="badge muted">{t('API key')}</span>;
  const k = s.plan ? SUB_PLAN[s.plan] : undefined;
  return k ? <span className={`badge plan plan-${k.toLowerCase()}`} title={t(KIND_HINT[k])}>{t(KIND_LABEL[k])}</span> : null;
}

/** One window of a sub-account on a single line: label, bar, percent, time to reset. */
function MiniWin({ label, w, unlimited }: { label: string; w: WindowLimitDto | null | undefined; unlimited?: boolean }) {
  const f = w?.usageFraction;
  return (
    <div className={w?.stale ? 'mini-win stale' : 'mini-win'} title={w?.resetAt ? t('{window} window resets in {time}', { window: label, time: fmtReset(w.resetAt) }) : undefined}>
      <span className="mini-label">{label}</span>
      {unlimited
        ? <span className="hint mini-none">{t('no limit')}</span>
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
        ? <div className="hint">{t('No accounts reachable with this key.')}</div>
        : (
          <div className="sub-grid">
            {q.accounts.map((s, i) => (
              <div key={i} className={s.available ? 'sub-card' : 'sub-card off'}>
                <div className="sub-card-head">
                  {s.next && <span className="active-dot" title={t('Picked next by the other proxy')} aria-label={t('next')} />}
                  <span className="trunc sub-name" title={s.name ?? undefined}>{s.name ?? <span className="hint">{t('account {n}', { n: i + 1 })}</span>}</span>
                  {subPlanBadge(s)}
                  {s.scope === 'personal' && <span className="badge muted">{t('personal')}</span>}
                  <span className="grow" />
                  <span className={s.available ? 'sub-state ok' : 'sub-state'}>{s.available ? t('free') : t('busy')}</span>
                </div>
                <MiniWin label={t('5h')} w={s.fiveHour} unlimited={s.plan === 'ultra' && !s.fiveHour} />
                <MiniWin label={t('7d')} w={s.weekly} />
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
  if (q.daily?.exhausted) return <span className="badge bad" title={t('Daily USD limit of this key reached on the other proxy')}>{t('$ limit reached')}</span>;
  if (q.fetchedAt && q.totalAccounts > 0 && q.availableAccounts === 0) return <span className="badge warn" title={t('No account behind this key has room')}>{t('pool busy')}</span>;
  if (q.error) return <span className="badge warn" title={q.error}>{t('usage n/a')}</span>;
  return null;
}

/** Plan badge for subscriptions, request profile for API keys. */
/** "proxy · gateway" / "proxy · routing": which datapath of the other claude-proxy the key belongs to. */
const proxyLabel = (a: AccountDto) => (a.upstream?.source === 'routing' ? t('proxy · routing') : t('proxy · gateway'));

/**
 * What kind of account a row is, in a word or two: a key to another claude-proxy, a key to
 * Anthropic's own API, a key to some other API, or a subscription by its plan.
 */
function planBadge(a: AccountDto) {
  if (a.upstream) return <span className="badge muted" title={t("Key to another claude-proxy; windows and USD limit come from its usage endpoint")}>{proxyLabel(a)}</span>;
  if (a.type === 'API_KEY') {
    const mode = MODE_LABEL[a.apiKeyMode ?? 'CLAUDE_CODE'];
    return a.baseUrl
      ? <span className="badge muted" title={t('API key for {host}, {mode} profile. Billed per token, no windows.', { host: hostOf(a.baseUrl) ?? a.baseUrl, mode })}>{t('API key')}</span>
      : <span className="badge muted" title={t('Anthropic API key, {mode} profile. Billed per token, no windows.', { mode })}>{t('Claude API key')}</span>;
  }
  const k = a.kind ?? 'NONE';
  if (k === 'NONE') return <span className="badge muted" title={t('{type}, plan not set', { type: a.type.toLowerCase() })}>{a.type === 'OAUTH_STATIC' ? t('OAuth token') : t('Subscription')}</span>;
  return <span className={`badge plan plan-${k.toLowerCase()}`} title={t(KIND_HINT[k])}>{t(KIND_LABEL[k])}</span>;
}

/** What an API key talks to, in place of the two window columns it does not have. */
function ApiUpstreamCell({ a }: { a: AccountDto }) {
  const host = hostOf(a.baseUrl);
  return (
    <div className="api-upstream">
      <span className="mono">{host ?? 'api.anthropic.com'}</span>
      <span className="hint">{a.upstream
        ? (a.upstream.error ?? t('reading quotas…'))
        : t('{auth} · key checked on each probe, no windows', { auth: a.apiAuthStyle === 'BEARER' ? t('bearer token') : 'x-api-key' })}</span>
    </div>
  );
}

function healthBadge(a: AccountDto) {
  const cls = !a.enabled ? 'muted' : a.health === 'OK' ? 'ok' : a.health === 'REFRESH_FAILED' ? 'warn' : 'bad';
  const limited = a.rateLimitedUntil && new Date(a.rateLimitedUntil) > new Date();
  // an API key that fails its check is not a refresh problem — there is nothing to refresh
  const label = !a.enabled ? 'disabled' : limited ? 'limited'
    : a.type === 'API_KEY' && a.health !== 'OK' ? 'key rejected' : a.health.toLowerCase().replace('_', ' ');
  return <span className={`badge ${cls}`}>{t(label)}</span>;
}

/** Why Anthropic says paid credits are unavailable, in words an operator can act on. */
const CREDIT_REASON: Record<string, string> = {
  free: 'plan has no credits',
  preference: 'turned off for this account',
  extra_usage_disabled: 'disabled by the organization',
  org_level_disabled: 'disabled at organization level',
  network_error: 'Anthropic did not report credit state',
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
  const budget = monthly != null ? '\n' + t('Credits spent: {pct}', { pct: fmtPct(monthly) }) : '';
  const channel = o.channelUtilization != null ? '\n' + t('This channel: {pct}', { pct: fmtPct(o.channelUtilization) }) : '';
  const reset = o.resetAt ? '\n' + t('Budget resets in {time}', { time: fmtReset(o.resetAt) }) : '';
  // Credits keep the upstream serving, but the pool still drops an account past its threshold
  // unless it opted into fallback — so say so, or the account looks unusable for no reason.
  const skipped = !a.overThreshold && (a.usageFraction ?? 0) >= a.threshold
    ? '\n\n' + t('The pool skips this account: over its threshold without fallback. Turn on "Over-threshold fallback" in Edit to keep using it.')
    : '';
  if (o.inUse) {
    return (
      <span className="badge warn" title={t('Window spent: requests are paid from credits at API rates.') + budget + channel + reset + skipped}>
        {monthly != null ? t('on credits {pct}', { pct: fmtPct(monthly) }) : t('on credits')}
      </span>
    );
  }
  if (monthly != null && monthly > 0) {
    return (
      <span className="badge muted" title={t('Credits available, partly spent this period.') + budget + channel + reset}>
        {t('credits {pct}', { pct: fmtPct(monthly) })}
      </span>
    );
  }
  const reason = o.disabledReason ? (CREDIT_REASON[o.disabledReason] ? t(CREDIT_REASON[o.disabledReason]) : o.disabledReason) : null;
  if (reason) {
    return <span className="badge muted" title={t('No paid credits: {reason}. The account stops at its limit.', { reason })}>{t('no credits')}</span>;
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
    g.fiveHourUtilization != null ? `${t('5h')}: ${fmtPct(g.fiveHourUtilization)}` : null,
    g.weeklyUtilization != null ? `${t('7d')}: ${fmtPct(g.weeklyUtilization)}` : null,
  ].filter(Boolean).join(' · ');
  return <span className="badge muted" title={t("On Anthropic's free grace allowance past the window limit.\n{parts}", { parts })}>{t('grace')}</span>;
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
  const title = t('5h: {pct} of capacity left', { pct: fmtPct(capPct) }) + '\n'
    + (s.totalWeeklyCapacity > 0 ? t('weekly: {pct} of capacity left', { pct: fmtPct(wkPct) }) : t('weekly: n/a'));
  return (
    <div className="card" title={title}>
      <div className="label">{label}</div>
      <div className="value">{fmtPct(s.totalEffectiveRemaining)} <small className="hint" style={{ fontSize: 13 }}>/ {fmtPct(s.totalEffectiveCapacity)} ({t('5h')})</small></div>
      <div className="hint">{s.totalWeeklyCapacity > 0 ? t('weekly: {left} / {cap} left', { left: fmtPct(s.totalWeeklyRemaining), cap: fmtPct(s.totalWeeklyCapacity) }) : t('weekly: n/a')}</div>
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
      <div className="label">{scope === 'personal' ? t('My active sessions') : t('Active sessions')}</div>
      <div className="value">{total}</div>
      <div className="hint">{t('{proxy} proxy · {routing} routing', { proxy: s.activeProxySessions, routing: s.activeRoutingSessions })}</div>
      <div className="hint">{total === 0 ? t('nothing streaming') : t('streaming from Anthropic now')}</div>
    </div>
  );
}

export function PoolCards({ stats, scope, shared }: { stats: PoolStats; scope: Scope; shared?: PoolStats | null }) {
  const activeName = stats.activeAccountId ? stats.accounts.find((a) => a.id === stats.activeAccountId)?.name ?? `#${stats.activeAccountId}` : '—';
  return (
    <div className="cards" style={{ marginTop: 18 }}>
      <div className="card"><div className="label">{scope === 'personal' ? t('My accounts healthy') : t('Accounts healthy')}</div><div className="value">{stats.healthyAccounts}/{stats.totalAccounts}</div></div>
      <div className="card"><div className="label">{t('Active now')}</div><div className="value value-text">{activeName}</div></div>
      <HeadroomCard label={t('Pool headroom')} s={stats} />
      <ActiveSessionsCard s={stats} scope={scope} />
      <div className="card">
        <div className="label">{t('Total cost')}</div>
        <div className="value">{fmtUsd(stats.totalCost)}</div>
        <div className="hint">{t('{in} in / {out} out', { in: fmtTokens(stats.totalInputTokens), out: fmtTokens(stats.totalOutputTokens) })}</div>
        <div className="hint">{t('{read} cache-r / {write} cache-w', { read: fmtTokens(stats.totalCacheReadTokens), write: fmtTokens(stats.totalCacheWriteTokens) })}</div>
      </div>
      <div className="card">
        <div className="label">{t('Next reset')}</div>
        <div className="value" style={{ fontSize: 18 }}>{t('5h: {time}', { time: fmtReset(stats.nextFiveHourReset) })}</div>
        <div className="hint">{t('weekly: {time}', { time: fmtReset(stats.nextWeeklyReset) })}</div>
      </div>
      {shared && (
        <>
          <HeadroomCard label={<>{t('Shared pool')} <span className="badge muted">{t('global')}</span></>} s={shared} />
          <div className="card">
            <div className="label">{t('Shared reset')} <span className="badge muted">{t('global')}</span></div>
            <div className="value" style={{ fontSize: 18 }}>{t('5h: {time}', { time: fmtReset(shared.nextFiveHourReset) })}</div>
            <div className="hint">{t('weekly: {time}', { time: fmtReset(shared.nextWeeklyReset) })}</div>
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
    <div className={`tp-row ${cls}`.trim()}><span>{t(label)}</span><b>{val}</b></div>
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
    <div className="chip-group" role="group" aria-label={t(label)}>
      {options.map((o) => (
        <button key={o.value} type="button" className={'chip' + (o.value === value ? ' on' : '')}
          aria-pressed={o.value === value} onClick={() => onChange(o.value)}>{t(o.label)}</button>
      ))}
    </div>
  );
}

export function AccountsTable({ accounts, activeAccountId = null, groups, showGroup, showOwner = false, canManage, onEdit, onToggle, onRefreshOne, onShare, emptyText }: {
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
            placeholder={showOwner ? t('Search name, owner…') : showGroup ? t('Search name, group…') : t('Search accounts…')}
            count={narrowed ? t('{n} of {total}', { n: list.matched, total: accounts.length }) : `${accounts.length} ${plural(accounts.length, 'account', 'accounts', ['аккаунт', 'аккаунта', 'аккаунтов'])}`} />
          <Chips<HealthFilter> label="Health" value={filters.health} onChange={(health) => setFilter({ health })}
            options={[{ value: 'all', label: 'Any health' }, { value: 'ok', label: 'Healthy' }, { value: 'problem', label: 'Problems' }]} />
          {plans.length > 1 && (
            <Chips<PlanFilter> label="Plan" value={filters.plan} onChange={(plan) => setFilter({ plan })}
              options={[{ value: 'all', label: 'Any plan' }, ...(['ULTRA', 'MAX', 'PRO', 'NONE', 'API'] as PlanFilter[])
                .filter((p) => plans.includes(p)).map((p) => ({ value: p, label: PLAN_CHIP[p] }))]} />
          )}
          <Chips<EnabledFilter> label="Enabled" value={filters.enabled} onChange={(enabled) => setFilter({ enabled })}
            options={[{ value: 'all', label: 'All' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]} />
          {narrowed && <button type="button" className="ghost sm" onClick={() => { setFilters(NO_FILTERS); list.setQ(''); }}>{t('Clear')}</button>}
        </div>
      )}
    <div className="tablewrap acct-wrap">
      <table className="acct-table rtable">
        <thead>
          <tr>
            <SortTh k="prio" sort={sort} className="num col-md" title={t('Priority')}>{t('Prio')}</SortTh><SortTh k="name" sort={sort}>{t('Name')}</SortTh>
            {showOwner && <SortTh k="owner" sort={sort}>{t('Owner')}</SortTh>}{showGroup && <SortTh k="group" sort={sort} className="col-lg">{t('Group')}</SortTh>}
            <SortTh k="five" sort={sort}>{t('5-hour')}</SortTh><SortTh k="weekly" sort={sort}>{t('Weekly')}</SortTh>
            <SortTh k="total" sort={sort} className="num col-xl">{t('Total')}</SortTh><SortTh k="status" sort={sort}>{t('Status')}</SortTh>{canManage && <th><span className="sr-only">{t('Actions')}</span></th>}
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
                  {a.id === activeAccountId && <span className="active-dot" title={t('Active: the pool uses this account now')} aria-label={t('active')} />}
                  {a.priority}
                </span>
              </td>
              <td className="cell-main cell-wrap">
                {/* The plan rides next to the name rather than in its own column: one column less
                    is what lets the table fit a laptop without scrolling sideways. */}
                <div className="acct-name">
                  {/* stacked layout only (the Prio column is hidden there) */}
                  <span className="prio-tag" title={t('Priority')}>
                    {a.id === activeAccountId && <span className="active-dot" title={t('Active: the pool uses this account now')} />}#{a.priority}
                  </span>
                  <span className="trunc acct-title" title={a.name}>{a.name}</span>
                  {subs
                    ? (
                      // a key to another claude-proxy: its badge is what opens the accounts behind it
                      <button type="button" className="badge muted sub-toggle" aria-expanded={expanded} onClick={() => toggleOpen(a.id)}
                        title={t(expanded ? '{free} of {total} accounts behind this key are free. Click to hide.' : '{free} of {total} accounts behind this key are free. Click to show.', { free: subs.availableAccounts, total: subs.totalAccounts })}>
                        {proxyLabel(a)} <span className="sub-count">{subs.totalAccounts}</span><span className="chev" aria-hidden />
                      </button>
                    )
                    : planBadge(a)}
                </div>
                <div className="acct-meta">
                  {showGroup && a.groupId != null && <span className="grouptag only-lg">{groupName(a.groupId) ?? `#${a.groupId}`}</span>}
                  {a.proxy && <span className="badge muted mono trunc" title={a.proxy.username
                    ? t('Outbound {type} proxy {addr}, user {user}', { type: a.proxy.type, addr: `${a.proxy.host}:${a.proxy.port}`, user: a.proxy.username })
                    : t('Outbound {type} proxy {addr}', { type: a.proxy.type, addr: `${a.proxy.host}:${a.proxy.port}` })}>⇄ {a.proxy.type === 'SOCKS5' ? 'socks5' : 'http'} {a.proxy.host}</span>}
                </div>
              </td>
              {showOwner && <td data-label={t('Owner')}><span className="trunc">{a.ownerName ?? <span className="hint">#{a.ownerId}</span>}</span></td>}
              {showGroup && <td className={'col-lg' + (a.groupId ? '' : ' hide-stack')} data-label={t('Group')}>{a.groupId ? <span className="grouptag">{groupName(a.groupId) ?? `#${a.groupId}`}</span> : <span className="hint">—</span>}</td>}
              {a.type === 'API_KEY' && relaysQuota(a)
                ? <>
                    <td data-label={t('5-hour')}>
                      {/* the key's USD limit is its shortest horizon: it goes with the 5-hour window, or replaces it */}
                      {(a.upstream!.fiveHour || a.upstream!.daily?.limitUsd == null) && <WindowCell w={a.upstream!.fiveHour ?? null} isApi={false} />}
                      {a.upstream!.daily && <UsdCell d={a.upstream!.daily} />}
                    </td>
                    <td data-label={t('Weekly')}><WindowCell w={a.upstream!.weekly ?? null} isApi={false} /></td>
                  </>
                : a.type === 'API_KEY'
                ? <td colSpan={2} className="cell-wrap cell-full" data-label={t('Upstream')}><ApiUpstreamCell a={a} /></td>
                : <>
                    <td data-label={t('5-hour')}>{a.fiveHourLimited === false
                      ? <span className="badge muted" title={t('No 5-hour window: Anthropic reports only the weekly limit (verified Ultra).')}>{t('no 5h limit')}</span>
                      : <WindowCell w={a.fiveHour} isApi={false} />}</td>
                    <td data-label={t('Weekly')}><WindowCell w={a.weekly} isApi={false} overage={a.allowCredits ? a.overage : null} /></td>
                  </>}
              <td className="num totalcell col-xl" data-label={t('Total tokens')}
                onMouseEnter={(e) => setHover({ a, x: e.clientX, y: e.clientY })}
                onMouseMove={(e) => setHover({ a, x: e.clientX, y: e.clientY })}
                onMouseLeave={() => setHover((h) => (h?.a.id === a.id ? null : h))}>
                {fmtTokens(total)}
              </td>
              <td className="cell-wrap" data-label={t('Status')}>
                <div className="badge-row">
                  {healthBadge(a)}{upstreamBadge(a)}{creditsBadge(a)}{graceBadge(a)}
                  {a.sharedUntil && new Date(a.sharedUntil) > new Date() && <span className="badge active" title={t('Lent to the shared pool until {time}', { time: new Date(a.sharedUntil).toLocaleString() })}>{t('shared · {date}', { date: fmtDate(a.sharedUntil) })}</span>}
                  <FreshnessNote a={a} now={now} />
                </div>
              </td>
              {canManage && (
                <td className="cell-actions">
                  <div className="row-actions acct-actions">
                    <Switch checked={a.enabled} onChange={(v) => onToggle(a, v)} label={t('{name} enabled', { name: a.name })} />
                    {onShare && <ShareControl a={a} onShare={(u) => onShare(a, u)} />}
                    <button className="sm ghost" onClick={() => onEdit(a)}>{t('Edit')}</button>
                    {canRefreshNow(a, now)
                      ? <button className="sm ghost refresh-btn" onClick={() => onRefreshOne(a)} title={t('Refresh limits')} aria-label={t('Refresh limits of {name}', { name: a.name })}>↻</button>
                      : <span className="refresh-slot" title={t('Limits read under a minute ago')} />}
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
          {accounts.length === 0 && <tr><td colSpan={cols} className="empty">{emptyText ?? t('No accounts yet.')}</td></tr>}
          {accounts.length > 0 && list.rows.length === 0 && <tr><td colSpan={cols} className="empty">{t('No account matches.')}</td></tr>}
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
  const noun = plural(count, 'account', 'accounts', ['аккаунт', 'аккаунта', 'аккаунтов']);
  return (
    <Modal title={t('Refresh limits')} onClose={onClose}
      footer={<><button className="ghost" onClick={onClose}>{t('Cancel')}</button>
        <button disabled={count === 0} onClick={() => { onConfirm(); onClose(); }}>{t('Probe {n} {noun}', { n: count, noun })}</button></>}>
      <p style={{ marginTop: 0 }}>{t('{n} {noun} will be probed.', { n: count, noun })}</p>
      <p className="hint">{t('Subscriptions get a one-token request, API keys a free key check. Runs in the background, one account at a time. Limits also refresh with traffic and every ~30 min.')}</p>
    </Modal>
  );
}

/* ---------------------------------------------------------------- groups (global only) */

export function GroupSelect({ value, groups, onChange }: { value: number | null; groups: GroupDto[]; onChange: (v: number | null) => void }) {
  return (
    <select value={value ?? ''} onChange={(e) => onChange(e.target.value ? +e.target.value : null)}>
      <option value="">{t('— ungrouped —')}</option>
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
    if (!confirm(t('Delete group "{name}"? Its accounts become ungrouped.', { name: g.name }))) return;
    await api.deleteGroup(g.id); onChange(await api.groups()); onAccountsChange(await api.accounts());
  }
  return (
    <div className="grouprow">
      <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
      <span className="gr-count">{g.accountCount} {plural(g.accountCount, 'acct', 'accts', ['акк.', 'акк.', 'акк.'])}</span>
      {dirty && <button className="sm" onClick={save}>{t('Save')}</button>}
      <button className="sm danger" onClick={del}>{t('Delete')}</button>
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
    <Modal title={t('Account groups')} onClose={onClose} footer={<button className="ghost" onClick={onClose}>{t('Close')}</button>}>
      <p className="hint" style={{ marginTop: 0 }}>{t('Groups limit which accounts a user can reach. Ungrouped accounts are open to everyone.')}</p>
      <div style={{ marginBottom: 16 }}>
        {groups.length === 0 && <p className="hint">{t('No groups yet.')}</p>}
        {groups.map((g) => <GroupRow key={g.id} g={g} onChange={onChange} onAccountsChange={onAccountsChange} />)}
      </div>
      <label className="field" style={{ marginBottom: 0 }}><span>{t('New group')}</span>
        <div className="row">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('group name')} onKeyDown={(e) => e.key === 'Enter' && create()} />
          <button onClick={create}>{t('Add')}</button>
        </div>
      </label>
    </Modal>
  );
}

/* ---------------------------------------------------------------- form pieces */

export const KIND_LABEL: Record<AccountKind, string> = { NONE: 'None', PRO: 'Pro', MAX: 'Max', ULTRA: 'Ultra' };
const KIND_HINT: Record<AccountKind, string> = {
  NONE: 'Plan unknown: counts as one Pro in pool headroom.',
  PRO: 'Pro: 5-hour window + weekly limit.',
  MAX: 'Max (formerly Max 5x): 5× Pro in both windows.',
  ULTRA: 'Ultra (formerly Max 20x): weekly 10× Pro; verified accounts have no 5-hour window.',
};
const MODE_LABEL: Record<ApiKeyMode, string> = { ANTHROPIC_API: 'Anthropic API', AGENT_SDK: 'Agent SDK', CLAUDE_CODE: 'Claude Code' };
const MODE_HINT: Record<ApiKeyMode, string> = {
  CLAUDE_CODE: 'Forwarded as Claude Code sent it. For Console keys used as Claude Code, or another Claude Code proxy.',
  AGENT_SDK: 'Sent as the Claude Agent SDK: SDK user agent and system line, no billing header. Plan-included API credits cover it.',
  ANTHROPIC_API: 'Plain Messages API call: Claude Code prompt, identity metadata and CLI headers removed.',
};

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).host; } catch { return url; }
}

/** Kind picker shown for subscriptions only. */
function KindField({ value, onChange }: { value: AccountKind; onChange: (k: AccountKind) => void }) {
  return (
    <div className="field">
      <span>{t('Plan')}</span>
      <Segmented<AccountKind> value={value} onChange={onChange}
        options={(['NONE', 'PRO', 'MAX', 'ULTRA'] as AccountKind[]).map((k) => ({ value: k, label: t(KIND_LABEL[k]) }))} />
      <small className="hint field-note">{t(KIND_HINT[value])}</small>
    </div>
  );
}

interface ApiFieldsState { mode: ApiKeyMode; baseUrl: string; authStyle: ApiAuthStyle }

/** Request profile + custom upstream for an API key. */
function ApiFields({ v, onChange }: { v: ApiFieldsState; onChange: (v: ApiFieldsState) => void }) {
  return (
    <div>
      <label className="field"><span>{t('Base URL')} <small className="hint">{t('empty = api.anthropic.com')}</small></span>
        <input className="mono" value={v.baseUrl} onChange={(e) => onChange({ ...v, baseUrl: e.target.value })}
          placeholder="https://other-proxy.example.com/gateway" />
        <small className="hint field-note">{t('Any Anthropic-compatible endpoint. Requests go to {url}.', { url: '<base>/v1/…' })}</small>
      </label>
      <div className="field">
        <span>{t('Send the key as')}</span>
        <Segmented<ApiAuthStyle> value={v.authStyle} onChange={(authStyle) => onChange({ ...v, authStyle })} options={[
          { value: 'X_API_KEY', label: 'x-api-key' },
          { value: 'BEARER', label: 'Authorization: Bearer' },
        ]} />
      </div>
      <div className="field">
        <span>{t('Request profile')}</span>
        <Segmented<ApiKeyMode> value={v.mode} onChange={(mode) => onChange({ ...v, mode })}
          options={(['CLAUDE_CODE', 'AGENT_SDK', 'ANTHROPIC_API'] as ApiKeyMode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))} />
        <small className="hint field-note">{t(MODE_HINT[v.mode])}</small>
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
          options={[{ value: 'NONE', label: t('Direct') }, { value: 'HTTP', label: 'HTTP' }, { value: 'SOCKS5', label: 'SOCKS5' }]} />
        <small className="hint field-note">
          {v.type === 'NONE'
            ? t('Requests go out from the server (or via ANTHROPIC_PROXY_URL if set).')
            : v.type === 'SOCKS5'
            ? t('All upstream calls of this account go through this proxy; DNS resolves on the proxy. No fallback to direct.')
            : t('All upstream calls of this account go through this proxy (HTTP CONNECT). No fallback to direct.')}
        </small>
      </div>
      {v.type !== 'NONE' && (
        <>
          <div className="grid-host">
            <label className="field"><span>{t('Host')}</span><input className="mono" value={v.host} onChange={(e) => set({ host: e.target.value })} placeholder="proxy.example.com" /></label>
            <label className="field"><span>{t('Port')}</span><NumberInput value={v.port} onChange={(port) => set({ port: Math.trunc(port) })} min={1} max={65535} /></label>
          </div>
          <div className="grid2">
            <label className="field"><span>{t('Username')} <small className="hint">{t('optional')}</small></span><input value={v.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" /></label>
            <label className="field"><span>{t('Password')}</span>
              <input type="password" value={v.password} disabled={v.clearPassword} autoComplete="new-password"
                onChange={(e) => set({ password: e.target.value })}
                placeholder={stored?.hasPassword && !v.clearPassword ? t('•••••• stored, leave empty to keep') : ''} />
            </label>
          </div>
          {stored?.hasPassword && (
            <label className="field switch-field"><span>{t('Remove stored password')}</span><Switch checked={v.clearPassword} onChange={(clearPassword) => set({ clearPassword, password: '' })} /></label>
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
  return /^https?:\/\/[^/\s]+/i.test(u) ? null : t('Base URL must start with http(s)://');
}
export function proxyProblem(p: { type: ProxyType; host: string; port: number }): string | null {
  if (p.type === 'NONE') return null;
  if (!p.host.trim()) return t('Proxy host is required');
  if (!(p.port >= 1 && p.port <= 65535)) return t('Proxy port must be 1–65535');
  return null;
}

function proxySummary(p: ProxyState): string {
  if (p.type === 'NONE') return t('direct');
  const base = `${p.type === 'SOCKS5' ? 'SOCKS5' : 'HTTP'} ${p.host || '?'}:${p.port}`;
  return p.username ? t('{proxy} (user {user})', { proxy: base, user: p.username }) : base;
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
    if (!onDelete || !confirm(t('Delete account "{name}"? Usage history is kept, credentials are removed.', { name: a.name }))) return;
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
      key: 'account', title: t('Account'),
      invalid: name.trim() ? null : t('Name the account'),
      content: (
        <>
          <label className="field"><span>{t('Name')}</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <p className="hint">{t('Type')} <b>{isApi ? t('API key') : a.type.toLowerCase()}</b>{a.ownerName ? <> · {t('owner')} <b>{a.ownerName}</b></> : null} · {t('created {time}', { time: new Date(a.createdAt).toLocaleString() })}</p>
          {!isApi && accountApi && (
            <div className="field"><span>{t('Login')}<br /><small className="hint">{t('Sign in to the same Anthropic account to replace credentials. Settings and history are kept.')}</small></span>
              {!reauth
                ? <div className="row"><button className="ghost sm" type="button" disabled={busy} onClick={startReauth}>{t('Re-authorize')}</button></div>
                : <>
                    <p className="hint"><a href={reauth.authorizeUrl} target="_blank" rel="noreferrer">{t('Open the authorization page')}</a>. {t('After approving, paste the code below.')}</p>
                    <div className="row">
                      <input value={reauthCode} onChange={(e) => setReauthCode(e.target.value)} placeholder={t('paste code (or code#state)')} />
                      <button className="sm" type="button" disabled={busy || !reauthCode.trim()} onClick={completeReauth}>{busy ? '…' : t('Complete')}</button>
                    </div>
                  </>}
            </div>
          )}
          <details className="form-advanced">
            <summary>{t('Identity')}</summary>
            {showDevice && (
              <label className="field"><span>{t('Device ID (per-account fingerprint in the request body)')}</span>
                <div className="row"><input className="mono" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} placeholder={t('64 hex chars')} /><button className="ghost sm" onClick={regen} type="button">{t('Regenerate')}</button></div>
              </label>
            )}
            {!isApi && (
              <label className="field"><span>{t('Account UUID (sent in request metadata)')}<br /><small className="hint">{t('Set at login or from the profile. Enter by hand for tokens without profile scope.')}</small></span>
                <input className="mono" value={accountUuid} onChange={(e) => setAccountUuid(e.target.value)} placeholder={t('not known yet')} />
              </label>
            )}
          </details>
        </>
      ),
    },
    {
      key: 'routing', title: t('Routing'),
      content: (
        <>
          <div className="grid2">
            <label className="field"><span>{t('Priority (lower = used first)')}</span><NumberInput value={prio} onChange={(v) => setPrio(Math.trunc(v))} allowNegative /></label>
            {isGlobal && <label className="field"><span>{t('Group')}</span><GroupSelect value={group} groups={groups} onChange={setGroup} /></label>}
            {!isApi && <label className="field"><span>{t('Threshold (%)')}</span><NumberInput value={thrPct} onChange={setThrPct} min={0} max={100} /></label>}
          </div>
          {!isApi && (
            <>
              <KindField value={kind} onChange={setKind} />
              <label className="field switch-field">
                <span>{t('Over-threshold fallback')}<br /><small className="hint">{t('Keep using past the threshold when all accounts are saturated.')}</small></span>
                <Switch checked={overThreshold} onChange={setOverThreshold} />
              </label>
              <label className="field switch-field">
                <span>{t('Allow paid credits')}<br /><small className="hint">{t('When the window is spent, keep routing and pay API rates from credits. Off: the account waits for the reset.')}</small></span>
                <Switch checked={allowCredits} onChange={setAllowCredits} />
              </label>
            </>
          )}
        </>
      ),
    },
    {
      key: 'upstream', title: t('Upstream'), skip: skips.upstream,
      invalid: baseUrlProblem(apiFields.baseUrl),
      content: <ApiFields v={apiFields} onChange={setApiFields} />,
    },
    {
      key: 'proxy', title: t('Outbound proxy'),
      invalid: proxyProblem(proxy),
      content: <ProxyFields v={proxy} stored={a.proxy} onChange={setProxy} />,
    },
  ];

  return (
    <Modal title={t('Edit {name}', { name: a.name })} onClose={onClose} width={640}>
      <Wizard steps={steps} finishLabel={t('Save')} busy={busy} onFinish={save} onCancel={onClose} error={err}
        footStart={onDelete && <button type="button" className="danger" disabled={busy} onClick={remove}>{t('Delete')}</button>} />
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
      setErr(t('{error}. Start the sign-in again on the Account step.', { error: e.message }));
      setBusy(false);
    }
  }

  const credentialProblem = !name.trim() ? t('Name the account')
    : method === 'apikey' ? (apiKey.trim() ? null : t('Paste the API key'))
    : method === 'tokens' ? (accessToken.trim() ? null : t('Paste the access token'))
    : !oauthState ? t('Sign in with Claude first')
    : code.trim() ? null : t('Paste the authorization code');
  const skips = accountStepSkips(isApi);
  const groupLabel = groupId == null ? t('ungrouped') : groups.find((g) => g.id === groupId)?.name ?? `#${groupId}`;

  const steps: WizardStep[] = [
    {
      key: 'account', title: t('Account'),
      hint: t('How the account signs in upstream, and its name.'),
      invalid: credentialProblem,
      content: (
        <>
          <div className="field">
            <Segmented<AddMethod> value={method} onChange={(m) => { setMethod(m); setErr(null); }}
              options={(['oauth', 'apikey', 'tokens'] as AddMethod[]).map((m) => ({ value: m, label: t(METHOD_LABEL[m]) }))} />
          </div>
          <label className="field"><span>{t('Name')}</span>
            <input value={name} onChange={(e) => setName(e.target.value)}
              placeholder={t('e.g. {name}', { name: isApi ? 'console-key-1' : 'max-account-1' })} />
          </label>
          {method === 'oauth' && (
            !oauthState ? (
              <div className="field">
                <p className="hint" style={{ marginTop: 0 }}>{t('Same OAuth flow as Claude Code: approve in the new tab, then paste the code here. The account is created on the last step.')}</p>
                <button type="button" onClick={startOauth}>{t('Open Claude sign-in')}</button>
              </div>
            ) : (
              <>
                <p className="hint">{t("Tab didn't open?")} <a href={oauthUrl!} target="_blank" rel="noreferrer">{t('Open the authorization page')}</a>. {t('The code expires soon, so finish the steps promptly.')}</p>
                <label className="field"><span>{t('Authorization code')}</span>
                  <div className="row">
                    <input value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('paste code (or code#state)')} />
                    <button type="button" className="ghost sm" onClick={startOauth}>{t('Restart')}</button>
                  </div>
                </label>
              </>
            )
          )}
          {method === 'apikey' && (
            <label className="field"><span>{t('API key / token')}</span>
              <input className="mono" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={t("sk-ant-api03-… or another proxy's token")} autoComplete="off" />
            </label>
          )}
          {method === 'tokens' && (
            <>
              <label className="field"><span>{t('Access token')}</span><input className="mono" value={accessToken} onChange={(e) => setAccessToken(e.target.value)} placeholder="sk-ant-oat01-…" autoComplete="off" /></label>
              <label className="field"><span>{t('Refresh token')} <small className="hint">{t("optional; without it the account can't renew")}</small></span>
                <input className="mono" value={refreshToken} onChange={(e) => setRefreshToken(e.target.value)} placeholder="sk-ant-ort01-…" autoComplete="off" />
              </label>
            </>
          )}
        </>
      ),
    },
    {
      key: 'routing', title: t('Routing'),
      hint: isApi ? t('Where the key sits in the rotation.') : t('Plan and place in the rotation.'),
      content: (
        <>
          {!isApi && <KindField value={kind} onChange={setKind} />}
          <div className="grid2">
            <label className="field"><span>{t('Priority (lower = used first)')}</span><NumberInput value={priority} onChange={(v) => setPriority(Math.trunc(v))} allowNegative /></label>
            {!isApi && <label className="field"><span>{t('Threshold (%)')}</span><NumberInput value={thresholdPct} onChange={setThresholdPct} min={0} max={100} /></label>}
            {isGlobal && <label className="field"><span>{t('Group')}</span><GroupSelect value={groupId} groups={groups} onChange={setGroupId} /></label>}
          </div>
        </>
      ),
    },
    {
      key: 'upstream', title: t('Upstream'), skip: skips.upstream,
      hint: t('Where the key goes and how requests look.'),
      invalid: baseUrlProblem(apiFields.baseUrl),
      content: <ApiFields v={apiFields} onChange={setApiFields} />,
    },
    {
      key: 'proxy', title: t('Outbound proxy'),
      invalid: proxyProblem(proxy),
      content: <ProxyFields v={proxy} onChange={setProxy} />,
    },
    {
      key: 'review', title: t('Review'),
      content: (
        <Review rows={[
          [t('Method'), t(METHOD_LABEL[method]) + (method === 'tokens' ? ` (${tokenType === 'OAUTH' ? t('auto-refresh') : t('access only')})` : '')],
          [t('Name'), name || <span className="hint">—</span>],
          ...(isApi ? [] : [[t('Plan'), t(KIND_LABEL[kind])] as [string, ReactNode], [t('Threshold'), `${thresholdPct}%`] as [string, ReactNode]]),
          [t('Priority'), String(priority)],
          ...(isGlobal ? [[t('Group'), groupLabel] as [string, ReactNode]] : []),
          ...(isApi ? [
            [t('Upstream'), <span className="mono">{hostOf(apiFields.baseUrl.trim()) ?? 'api.anthropic.com'}</span>] as [string, ReactNode],
            [t('Profile'), `${MODE_LABEL[apiFields.mode]} · ${apiFields.authStyle === 'BEARER' ? 'bearer' : 'x-api-key'}`] as [string, ReactNode],
          ] : []),
          [t('Proxy'), proxySummary(proxy)],
        ]} />
      ),
    },
  ];

  return (
    <Modal title={isGlobal ? t('Add account') : t('Add my account')} onClose={onClose} width={640}>
      <Wizard steps={steps} finishLabel={method === 'oauth' ? t('Complete and add') : t('Add account')} busy={busy}
        onFinish={method === 'oauth' ? completeOauth : submitCred} onCancel={onClose} error={err} />
    </Modal>
  );
}
