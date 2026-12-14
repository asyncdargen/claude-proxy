// The full per-user statistics view: headline cards, daily/token/window charts, per-inbound-token
// breakdowns for both datapaths, per-model table and recent requests — all filterable by source
// (proxy | routing | both). Rendered as "My Stats" (userId=null) and as the admin per-user view.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, DailyStats, fmtTokens, fmtUntilUtcMidnight, fmtUsd, LiveStats, McpUsage, MyStats as MyStatsDto,
  StatsSource, TokenKindSeries, TokenStats, TokenUsage, WindowDaily, WindowStats,
} from '../api';
import { bucketUnit, LIVE_REFRESH_MS, LiveRange, useLiveRefresh } from '../liveRange';
import { LineChart, SERIES_COLORS, StackedChart } from '../Chart';
import {
  CacheWriteCell, EVENT_SORT, fmtEventTs, Legend, MODEL_SORT, PremiumMarks, RangeControls, sumKinds, todayLocal, tokenSeries,
  TOKEN_KINDS, W5H, WindowBurnCharts, WWK,
} from './statsShared';
import { ListSearch, Pager, Segmented, Select, SortTh, useChartMode, usePaged, useSort } from '../ui';
import { liveLabels, TokenUsageChartsRow, usageItems } from './tokenUsage';
import { ChartMode } from '../Chart';
import { SkeletonChartRow, SkeletonControls, SkeletonStatsPage } from '../Skeleton';
import {
  LimitEvent, LiveSessions, UsageEvent as LiveUsageEvent, useLiveRefetch, useLiveState, useLiveTopic,
} from '../live';
import { plural, t } from '../i18n';

type SourceSel = 'all' | 'proxy' | 'routing' | 'chat';
const SOURCE_OPTIONS: { value: SourceSel; label: string }[] = [
  { value: 'all', label: 'All sources' }, { value: 'proxy', label: 'Proxy' },
  { value: 'routing', label: 'Routing' }, { value: 'chat', label: 'Chat' },
];

export function sourceBadge(source: string) {
  const tone = source === 'routing' ? 'accent' : source === 'chat' ? 'active' : 'muted';
  return <span className={`badge ${tone}`}>{t(source)}</span>;
}

export function UserStatsView({ userId, canReset, onResetDone }: {
  userId: number | null;               // null = the caller's own stats
  canReset: boolean;
  onResetDone?: () => void;
}) {
  const [s, setS] = useState<MyStatsDto | null>(null);
  const [period, setPeriod] = useState<'today' | 'all'>('all');
  const [err, setErr] = useState<string | null>(null);
  const [sourceSel, setSourceSel] = useState<SourceSel>('all');
  const source: StatsSource = sourceSel === 'all' ? undefined : sourceSel;

  // time-series charts (the user's usage + their personal accounts)
  const [daily, setDaily] = useState<DailyStats | null>(null);
  const [tokens, setTokens] = useState<TokenStats | null>(null);
  const [windows, setWindows] = useState<WindowStats | null>(null);
  const [winDaily, setWinDaily] = useState<WindowDaily | null>(null);
  const [days, setDays] = useState(7);
  const [endDate, setEndDate] = useState(todayLocal());
  const [mode, setMode] = useChartMode();
  const [modelFilter, setModelFilter] = useState('');
  const [hiddenKinds, setHiddenKinds] = useState<Set<string>>(new Set());
  const [selAcct, setSelAcct] = useState<number | null>(null);

  async function load() {
    try { setS(await api.userStats(userId, source)); } catch (e: any) { setErr(e.message); }
  }
  useEffect(() => { load(); /* eslint-disable-line */ }, [userId, sourceSel]);
  // Refetched when this user's usage is recorded (8s polls while the socket is down). The limit
  // card covers every source, so the source filter doesn't narrow which events count.
  const ownUsage = (e: LiveUsageEvent) => userId == null || e.userId == null || e.userId === userId;
  useLiveRefetch<LiveUsageEvent>('usage', load, { fallbackMs: 8_000, filter: ownUsage });
  // In-flight requests start long before their usage row lands: the `sessions` topic carries the
  // caller's own counts. Another user's view keeps the figure from their stats payload, and so
  // does a socket-down tab: the stats poll already carries it, and following the topic there would
  // only add its fallback poll next to that one.
  const liveOpen = useLiveState() === 'open';
  const sessionsTopic = useLiveTopic<LiveSessions>('sessions', api.liveSessions, 8_000, userId == null && liveOpen).data;
  const sessions = liveOpen ? sessionsTopic?.own : undefined;

  // sub-day live range (null = the day ranges above); spend/tokens + per-token charts follow it
  const [live, setLive] = useState<LiveRange | null>(null);
  const [liveData, setLiveData] = useState<LiveStats | null>(null);
  const liveSeq = useRef(0);
  const loadLive = useCallback(() => {
    if (live == null) return;
    const my = ++liveSeq.current;
    api.userStatsLive(userId, live, source)
      .then((d) => { if (my === liveSeq.current) setLiveData(d); })
      .catch((e: any) => setErr(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, live, sourceSel]);
  useEffect(() => {
    setLiveData(null);
    loadLive();
    return () => { liveSeq.current++; };
  }, [loadLive]);
  useLiveRefresh(live != null, LIVE_REFRESH_MS, loadLive);

  // Day charts in two halves, each refetched by what moves it: spend/tokens on usage, the window
  // charts on limit readings. A live range refreshes on its own; the day charts are hidden then.
  const windowAccountIds = useRef<Set<number>>(new Set());
  async function loadUsageCharts() {
    if (live != null) return;
    try {
      const [d, t] = await Promise.all([
        api.userStatsDaily(userId, days, endDate, source),
        api.userStatsTokens(userId, days, endDate, source),
      ]);
      setDaily(d); setTokens(t);
    } catch (e: any) { setErr(e.message); }
  }
  async function loadWindowCharts() {
    if (live != null) return;
    try {
      const [w, wd] = await Promise.all([
        api.userStatsWindows(userId, days, endDate),
        api.userStatsWindowDaily(userId, days, endDate),
      ]);
      setWindows(w); setWinDaily(wd);
    } catch (e: any) { setErr(e.message); }
  }
  function loadCharts() { loadUsageCharts(); loadWindowCharts(); }
  useEffect(() => { loadCharts(); /* eslint-disable-next-line */ }, [userId, days, endDate, sourceSel, live]);
  // the old 10s poll survives only as the socket-down fallback
  useLiveRefetch<LiveUsageEvent>('usage', loadUsageCharts, {
    enabled: live == null, fallbackMs: 10_000,
    filter: (e) => ownUsage(e) && (source == null || e.source === source),
  });
  // only this user's personal accounts are charted
  useLiveRefetch<LimitEvent>('limits', loadWindowCharts, {
    enabled: live == null, fallbackMs: 10_000,
    filter: (e) => windowAccountIds.current.has(e.accountId),
  });

  // personal accounts seen across any dataset — drives the per-account picker + window section
  const accountList = useMemo(() => {
    const m = new Map<number, string | null>();
    daily?.perAccount.forEach((a) => m.set(a.accountId, a.accountName));
    tokens?.perAccount.forEach((a) => m.set(a.accountId, a.accountName));
    windows?.perAccount.forEach((a) => m.set(a.accountId, a.accountName));
    return [...m.entries()].map(([id, name]) => ({ id, name: name ?? `#${id}` }));
  }, [daily, tokens, windows]);
  windowAccountIds.current = new Set(accountList.map((a) => a.id));
  const accountKey = accountList.map((a) => a.id).join(',');
  useEffect(() => {
    if (!accountList.length) { setSelAcct(null); return; }
    setSelAcct((prev) => (prev != null && accountList.some((a) => a.id === prev)) ? prev : accountList[0].id);
    /* eslint-disable-next-line */
  }, [accountKey]);

  const modelRows = s ? (period === 'today' ? s.perModelToday : s.perModel) : [];
  const modelSort = useSort(modelRows, MODEL_SORT);
  const modelList = usePaged(modelSort.rows, (m, q) => (m.model ?? '').toLowerCase().includes(q));
  const recentSort = useSort(s?.recent ?? [], EVENT_SORT);
  const recentList = usePaged(recentSort.rows, (e, q) =>
    [e.model, e.accountName, e.source, String(e.httpStatus)].some((v) => !!v && v.toLowerCase().includes(q)));

  if (err) return <div className="err">{err}</div>;
  // first load only — the polls below refresh in place rather than falling back to placeholders
  if (!s) return <SkeletonStatsPage />;

  function statusBadge(st: number) {
    const cls = st >= 200 && st < 300 ? 'ok' : st === 429 ? 'warn' : 'bad';
    return <span className={`badge ${cls}`}>{st}</span>;
  }

  async function reset() {
    if (!confirm(userId == null
      ? t('Reset your stats? This can\'t be undone.')
      : t('Reset this user\'s stats? This can\'t be undone.'))) return;
    if (userId == null) await api.resetMyStats(); else await api.resetUserStats(userId);
    load(); loadCharts(); onResetDone?.();
  }

  const zerosD = (daily?.days ?? []).map(() => 0);
  const emptyKinds: TokenKindSeries = { input: zerosD, output: zerosD, cacheRead: zerosD, cacheWrite: zerosD };

  // Spend + Tokens panels read the live grid while a sub-day range is picked, the days otherwise.
  const isLive = live != null;
  const zerosL = (liveData?.buckets ?? []).map(() => 0);
  const topDays = isLive ? (liveData?.buckets ?? []) : (daily?.days ?? []);
  const topCost = isLive ? (liveData?.cost ?? []) : (daily?.totalCost ?? []);
  const topTokens = isLive
    ? (liveData ? { total: liveData.total, perModel: liveData.perModel, models: liveData.models } : null)
    : tokens;
  const topEmpty: TokenKindSeries = isLive ? { input: zerosL, output: zerosL, cacheRead: zerosL, cacheWrite: zerosL } : emptyKinds;
  const topLabels = isLive ? liveLabels(liveData?.bucketSeconds) : {};
  const unit = isLive ? bucketUnit(liveData?.bucketSeconds) : t('day');
  const spendTotal = topCost.reduce((a, b) => a + b, 0);
  const tokenTopSrc: TokenKindSeries = topTokens
    ? (modelFilter === '' ? topTokens.total : (topTokens.perModel.find((m) => m.model === modelFilter) ?? topTokens.total))
    : topEmpty;
  const tokenTotal = sumKinds(tokenTopSrc);
  const modelOptions = [{ value: '', label: t('All models') }, ...(topTokens?.models ?? []).map((m) => ({ value: m, label: m }))];
  function toggleKind(k: string) {
    setHiddenKinds((prev) => { const n = new Set(prev); n.has(k) ? n.delete(k) : n.add(k); return n; });
  }

  // per-account selection (personal accounts only)
  const acct = accountList.find((a) => a.id === selAcct) ?? null;
  const acctCost = daily?.perAccount.find((a) => a.accountId === selAcct)?.cost ?? zerosD;
  const acctTok = tokens?.perAccount.find((a) => a.accountId === selAcct) ?? emptyKinds;
  const wBuckets = windows?.buckets ?? [];
  const wNulls = wBuckets.map(() => null as number | null);
  const acctWin = windows?.perAccount.find((a) => a.accountId === selAcct);
  const hasAccounts = accountList.length > 0;
  const srcHint = sourceSel === 'all' ? '' : ` · ${t(sourceSel)}`;
  const activeProxy = sessions?.proxy ?? s.activeProxySessions;
  const activeRouting = sessions?.routing ?? s.activeRoutingSessions;

  return (
    <>
      <div className="section-head" style={{ marginTop: 0 }}>
        <Segmented<SourceSel> value={sourceSel} onChange={setSourceSel} options={SOURCE_OPTIONS.map((o) => ({ value: o.value, label: t(o.label) }))} />
        {canReset && <button className="ghost" onClick={reset}>{userId == null ? t('Reset my stats') : t('Reset stats')}</button>}
      </div>

      <div className="cards" style={{ marginTop: 18 }}>
        <div className="card"><div className="label">{t('Spent today')}{srcHint}</div><div className="value">{fmtUsd(s.todayCost)}</div><div className="hint">{t('{v} all-time', { v: fmtUsd(s.totalCost) })}</div></div>
        <div className="card">
          <div className="label">{t('Daily limits')}</div>
          {/* the all-sources cap, only when one is set: it applies on top of the three below */}
          {s.dailyTotalCostLimit != null && <LimitRow label={t('total (all sources)')} used={s.totalTodayCost ?? 0} limit={s.dailyTotalCostLimit} />}
          <LimitRow label={t('proxy')} used={s.proxyTodayCost} limit={s.dailyCostLimit} />
          <LimitRow label={t('routing')} used={s.routingTodayCost} limit={s.dailyRoutingCostLimit} />
          <LimitRow label={t('chat')} used={s.chatTodayCost} limit={s.dailyChatCostLimit} />
          {/* the limit is enforced on UTC days, so spell out when it actually rolls over —
              the charts above are on local days and the two boundaries rarely coincide */}
          <div className="hint" style={{ marginTop: 8 }}>{t('resets in {t} · 00:00 UTC', { t: fmtUntilUtcMidnight() })}</div>
        </div>
        <div className="card"><div className="label">{t('Requests today')}{srcHint}</div><div className="value">{s.todayRequests.toLocaleString()}</div><div className="hint">{t('{v} all-time', { v: s.totalRequests.toLocaleString() })}</div></div>
        {/* in-flight right now, not a daily total — the source filter doesn't apply, both
            datapaths are always broken out and summed */}
        <div className="card">
          <div className="label">{t('Active sessions')}</div>
          <div className="value">{activeProxy + activeRouting}</div>
          <div className="hint">{t('{p} proxy · {r} routing', { p: activeProxy, r: activeRouting })}</div>
          <div className="hint">{activeProxy + activeRouting === 0 ? t('idle') : t('streaming now')}</div>
        </div>
        <div className="card"><div className="label">{t('Tokens today')}{srcHint}</div><div className="value" style={{ fontSize: 22 }}>{fmtTokens(s.todayClean)}</div><div className="hint">{t('{v} all-time', { v: fmtTokens(s.totalClean) })}</div></div>
      </div>

      {!daily && (<><SkeletonControls /><SkeletonChartRow /></>)}

      {daily && (
        <>
          {/* control bar — drives every chart at once */}
          <RangeControls days={days} onDays={setDays} endDate={endDate} onEndDate={setEndDate} mode={mode} onMode={setMode}
            live={live} onLive={setLive} />

          {/* row 1 — usage (Spend + Tokens); window is per personal account */}
          <div className="chart-row">
            <div className="panel">
              <div className="chart-card-head"><span className="t">{t('Spend per {unit}', { unit })}{srcHint}</span><span className="v">{fmtUsd(spendTotal)}</span></div>
              <StackedChart days={topDays} height={190} fmt={fmtUsd} mode={mode} {...topLabels}
                series={[{ name: t('Total'), color: SERIES_COLORS[0], values: topCost }]} />
            </div>

            <div className="panel">
              <div className="chart-card-head">
                <span className="t">{t('Tokens per {unit}', { unit })}{srcHint}</span>
                <Select ariaLabel={t('Filter by model')} value={modelFilter} onChange={setModelFilter} options={modelOptions} minWidth={120} />
              </div>
              <StackedChart days={topDays} series={tokenSeries(tokenTopSrc, hiddenKinds)} height={190} fmt={fmtTokens} mode={mode} {...topLabels} />
              <Legend items={TOKEN_KINDS.map((k) => ({ key: k.key, label: t(k.label), color: k.color }))} hidden={hiddenKinds} onToggle={toggleKind} />
              <div className="hint" style={{ marginTop: 6 }}>{t('Total tokens')}: <b style={{ color: 'var(--text)' }}>{fmtTokens(tokenTotal)}</b></div>
            </div>

            {!isLive && hasAccounts && windows && (
              <div className="panel">
                <div className="chart-card-head">
                  <span className="t">{t('Window utilization')}</span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="hint">{t('personal accounts')}{days > 30 ? ` · ${t('30d max')}` : ''}</span>
                  </span>
                </div>
                <LineChart labels={windows.buckets} height={190} lines={[
                  { name: t('5-hour'), color: W5H, values: windows.totalFiveHour },
                  { name: t('Weekly'), color: WWK, values: windows.totalWeekly },
                ]} />
                <Legend items={[{ key: '5h', label: t('5-hour'), color: W5H }, { key: 'wk', label: t('Weekly'), color: WWK }]} />
              </div>
            )}
          </div>

          {/* how much of each limit window the personal accounts burned per day (resets included) */}
          {isLive && (
            <p className="hint" style={{ marginTop: 0 }}>
              {t('Window, MCP and per-account charts show only on day ranges.')}
            </p>
          )}

          {!isLive && hasAccounts && winDaily && (
            <>
              <h2>{t('Window spend per day')}</h2>
              <WindowBurnCharts data={winDaily} mode={mode}
                hint={t('Personal accounts. Share of each window used per day; 100% = one full window; 5-hour can pass 100% after resets.')} />
            </>
          )}

          {/* per-inbound-token breakdowns — one block per datapath, following the source filter */}
          {(sourceSel === 'all' || sourceSel === 'proxy') && (
            <PerTokenBlock userId={userId} source="proxy" title={t('By proxy token')} days={days} endDate={endDate} mode={mode} live={live} />
          )}
          {(sourceSel === 'all' || sourceSel === 'routing') && (
            <PerTokenBlock userId={userId} source="routing" title={t('By routing token')} days={days} endDate={endDate} mode={mode} live={live} />
          )}

          {/* MCP tool calls — Claude Code datapath only, so hidden under the other filters */}
          {!isLive && (sourceSel === 'all' || sourceSel === 'proxy') && (
            <McpBlock userId={userId} days={days} endDate={endDate} mode={mode} />
          )}

          {/* per-account — pick one personal account, see its three charts */}
          {!isLive && hasAccounts && (
            <>
              <div className="section-head">
                <h2 style={{ margin: 0 }}>{t('Per account')}</h2>
                <Select ariaLabel={t('Select account')} value={String(selAcct ?? '')} minWidth={160}
                  onChange={(v) => setSelAcct(Number(v))}
                  options={accountList.map((a) => ({ value: String(a.id), label: a.name }))} />
              </div>
              <div className="chart-row">
                <div className="panel">
                  <div className="chart-card-head"><span className="t">{t('Spend per day')}</span><span className="v">{fmtUsd(acctCost.reduce((a, v) => a + v, 0))}</span></div>
                  <StackedChart days={daily.days} height={175} fmt={fmtUsd} mode={mode}
                    series={[{ name: acct?.name ?? '', color: SERIES_COLORS[0], values: acctCost }]} />
                </div>
                <div className="panel">
                  <div className="chart-card-head"><span className="t">{t('Tokens per day')}</span><span className="v">{fmtTokens(sumKinds(acctTok))}</span></div>
                  <StackedChart days={daily.days} height={175} fmt={fmtTokens} mode={mode}
                    series={tokenSeries(acctTok, hiddenKinds)} />
                  <Legend items={TOKEN_KINDS.map((k) => ({ key: k.key, label: t(k.label), color: k.color }))} hidden={hiddenKinds} onToggle={toggleKind} />
                </div>
                <div className="panel">
                  <div className="chart-card-head">
                    <span className="t">{t('Window utilization')}</span>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {days > 30 && <span className="hint">{t('30d max')}</span>}
                    </span>
                  </div>
                  <LineChart labels={wBuckets} height={175} lines={[
                    { name: t('5-hour'), color: W5H, values: acctWin?.fiveHour ?? wNulls },
                    { name: t('Weekly'), color: WWK, values: acctWin?.weekly ?? wNulls },
                  ]} />
                  <Legend items={[{ key: '5h', label: t('5-hour'), color: W5H }, { key: 'wk', label: t('Weekly'), color: WWK }]} />
                </div>
              </div>
            </>
          )}
        </>
      )}

      <div className="head-row">
        <h2>{t('By model')}{srcHint}</h2>
        <div className="head-tools">
          {modelRows.length > 7 && <ListSearch value={modelList.q} onChange={modelList.setQ} placeholder={t('Search models…')} />}
          <Segmented<'today' | 'all'> value={period} onChange={(v) => { setPeriod(v); modelList.setPage(0); }} options={[
            { value: 'today', label: t('Today') }, { value: 'all', label: t('All time') },
          ]} />
        </div>
      </div>
      <div className="tablewrap">
        <table className="rtable">
          <thead><tr><SortTh k="model" sort={modelSort}>{t('Model')}</SortTh><SortTh k="requests" sort={modelSort} className="num">{t('Requests')}</SortTh>
            <SortTh k="tokens" sort={modelSort} className="num">{t('Tokens')}</SortTh><SortTh k="cost" sort={modelSort} className="num">{t('Cost')}</SortTh></tr></thead>
          <tbody>
            {modelList.rows.map((m, i) => (
              <tr key={m.model ?? `none-${i}`}>
                <td className="cell-main"><span className="mono trunc" title={m.model ?? undefined}>{m.model ?? '—'}</span></td>
                <td className="num" data-label={t('Requests')}>{m.requests.toLocaleString()}</td>
                <td className="num" data-label={t('Tokens')}>{m.cleanTokens.toLocaleString()}</td>
                <td className="num" data-label={t('Cost')}>{fmtUsd(m.cost)}</td>
              </tr>
            ))}
            {modelRows.length === 0 && <tr><td colSpan={4} className="empty">{period === 'today' ? t('No usage today.') : t('No usage yet.')}</td></tr>}
            {modelRows.length > 0 && modelList.matched === 0 && <tr><td colSpan={4} className="empty">{t('No model matches “{q}”.', { q: modelList.q })}</td></tr>}
          </tbody>
        </table>
      </div>
      <Pager page={modelList.page} pages={modelList.pages} onPage={modelList.setPage} />

      <div className="head-row">
        <h2>{t('Recent requests')}{srcHint}</h2>
        {s.recent.length > 7 && <ListSearch value={recentList.q} onChange={recentList.setQ} placeholder={t('Model, account, status…')} />}
      </div>
      <div className="tablewrap">
        <table className="rtable">
          <thead><tr><SortTh k="time" sort={recentSort}>{t('Time')}</SortTh><SortTh k="source" sort={recentSort} className="col-md">{t('Source')}</SortTh>
            <SortTh k="account" sort={recentSort} className="col-lg">{t('Account')}</SortTh><SortTh k="model" sort={recentSort}>{t('Model')}</SortTh>
            <SortTh k="input" sort={recentSort} className="num col-lg">{t('In')}</SortTh><SortTh k="output" sort={recentSort} className="num col-lg">{t('Out')}</SortTh>
            <SortTh k="cacheRead" sort={recentSort} className="num col-xl">{t('Cache R')}</SortTh><SortTh k="cacheWrite" sort={recentSort} className="num col-xl">{t('Cache W')}</SortTh>
            <SortTh k="cost" sort={recentSort} className="num">{t('Cost')}</SortTh><SortTh k="status" sort={recentSort}>{t('Status')}</SortTh></tr></thead>
          <tbody>
            {recentList.rows.map((e) => (
              <tr key={e.id}>
                <td className="hint" data-label={t('Time')}>{fmtEventTs(e.ts)}</td>
                <td className="col-md" data-label={t('Source')}>{sourceBadge(e.source)}</td>
                <td className="col-lg" data-label={t('Account')}><span className="trunc">{e.accountName ?? '—'}</span></td>
                <td className="hint cell-wrap" data-label={t('Model')}>
                  <span className="name-line"><span className="trunc" title={e.model ?? undefined}>{e.model ?? '—'}</span><PremiumMarks e={e} /></span>
                </td>
                <td className="num col-lg" data-label={t('In')}>{e.inputTokens.toLocaleString()}</td>
                <td className="num col-lg" data-label={t('Out')}>{e.outputTokens.toLocaleString()}</td>
                <td className="num col-xl" data-label={t('Cache R')}>{e.cacheReadTokens.toLocaleString()}</td>
                <td className="num col-xl" data-label={t('Cache W')}><CacheWriteCell e={e} /></td>
                <td className="num" data-label={t('Cost')}>{fmtUsd(e.cost)}</td>
                <td data-label={t('Status')}>{statusBadge(e.httpStatus)}</td>
              </tr>
            ))}
            {s.recent.length === 0 && <tr><td colSpan={10} className="empty">{t('No requests yet.')}</td></tr>}
            {s.recent.length > 0 && recentList.matched === 0 && <tr><td colSpan={10} className="empty">{t('Nothing matches “{q}”.', { q: recentList.q })}</td></tr>}
          </tbody>
        </table>
      </div>
      <Pager page={recentList.page} pages={recentList.pages} onPage={recentList.setPage} />
    </>
  );
}

/**
 * MCP tool-call accounting (Claude Code datapath): top-tools table + daily stacked chart.
 * Renders nothing until the user has MCP calls in the selected range.
 */
function McpBlock({ userId, days, endDate, mode }: {
  userId: number | null; days: number; endDate: string; mode: ChartMode;
}) {
  const [data, setData] = useState<McpUsage | null>(null);
  const toolSort = useSort(data?.tools ?? [], {
    server: (t) => splitMcpName(t.name)[0] || 'mcp', tool: (t) => splitMcpName(t.name)[1], calls: (t) => t.totalCalls, share: (t) => t.totalCalls,
  });
  const toolList = usePaged(toolSort.rows, (t, q) => t.name.toLowerCase().includes(q));
  const loadRef = useRef<() => void>(() => {});
  useEffect(() => {
    let gone = false;
    const load = () => api.userMcpUsage(userId, days, endDate).then((d) => { if (!gone) setData(d); }).catch(() => {});
    load();
    loadRef.current = load;
    return () => { gone = true; };
  }, [userId, days, endDate]);
  // MCP calls ride on proxy usage only; the old 10s poll is the socket-down fallback
  useLiveRefetch<LiveUsageEvent>('usage', () => loadRef.current(), {
    fallbackMs: 10_000,
    filter: (e) => e.source === 'proxy' && (userId == null || e.userId == null || e.userId === userId),
  });

  if (!data || data.tools.length === 0) return null;
  const total = data.tools.reduce((a, t) => a + t.totalCalls, 0);
  const totalPerDay = data.days.map((_, i) => data.tools.reduce((a, t) => a + t.calls[i], 0));
  const maxCalls = data.tools[0]?.totalCalls ?? 0; // sorted desc server-side
  const servers = new Set(data.tools.map((t) => splitMcpName(t.name)[0])).size;

  // Per-tool chart: top tools as their own series, everything else folded into "other".
  const TOP = 6;
  const top = data.tools.slice(0, TOP);
  const rest = data.tools.slice(TOP);
  const series = top.map((t, i) => ({
    name: splitMcpName(t.name)[1], color: SERIES_COLORS[i % SERIES_COLORS.length], values: t.calls,
  }));
  if (rest.length > 0) {
    const other = data.days.map((_, i) => rest.reduce((a, t) => a + t.calls[i], 0));
    series.push({ name: t('other ({n})', { n: rest.length }), color: SERIES_COLORS[TOP % SERIES_COLORS.length], values: other });
  }
  const fmtCalls = (n: number) => n.toLocaleString();

  return (
    <>
      <h2>{t('MCP tools')}</h2>
      <div className="chart-row">
        <div className="panel">
          <div className="chart-card-head">
            <span className="t">{t('MCP calls')}</span>
            <span className="v">{fmtCalls(total)}</span>
          </div>
          <StackedChart days={data.days} height={190} fmt={fmtCalls} mode={mode}
            series={[{ name: t('MCP calls'), color: SERIES_COLORS[0], values: totalPerDay }]} />
          <div className="hint" style={{ marginTop: 6 }}>
            {t('{tools} on {servers}', {
              tools: `${data.tools.length} ${plural(data.tools.length, 'tool', 'tools', ['инструмент', 'инструмента', 'инструментов'])}`,
              servers: `${servers} ${plural(servers, 'server', 'servers', ['сервере', 'серверах', 'серверах'])}`,
            })}
          </div>
        </div>
        <div className="panel">
          <div className="chart-card-head"><span className="t">{t('Calls per day by tool')}</span></div>
          <StackedChart days={data.days} series={series} height={190} fmt={fmtCalls} mode={mode} />
          <Legend items={series.map((s) => ({ key: s.name, label: s.name, color: s.color }))} />
        </div>
      </div>
      {data.tools.length > 7 && (
        <div className="list-toolbar">
          <ListSearch value={toolList.q} onChange={toolList.setQ} placeholder={t('Search tools…')}
            count={toolList.q ? `${toolList.matched} / ${toolList.total}` : `${toolList.total} ${plural(toolList.total, 'tool', 'tools', ['инструмент', 'инструмента', 'инструментов'])}`} />
        </div>
      )}
      <div className="tablewrap">
        <table className="rtable">
          <thead><tr><SortTh k="server" sort={toolSort}>{t('Server')}</SortTh><SortTh k="tool" sort={toolSort}>{t('Tool')}</SortTh>
            <SortTh k="calls" sort={toolSort} className="num">{t('Calls')}</SortTh>
            <SortTh k="share" sort={toolSort} className="col-md" style={{ width: '30%' }}>{t('Share')}</SortTh></tr></thead>
          <tbody>
            {toolList.rows.map((tl) => {
              const i = data.tools.indexOf(tl);
              const [server, tool] = splitMcpName(tl.name);
              const share = total > 0 ? (tl.totalCalls / total) * 100 : 0;
              return (
                <tr key={tl.name}>
                  <td data-label={t('Server')}>
                    <span className="lg">
                      <span className="sw" style={{ background: i < TOP ? SERIES_COLORS[i % SERIES_COLORS.length] : SERIES_COLORS[TOP % SERIES_COLORS.length] }} />
                      <span className="badge muted trunc">{server || 'mcp'}</span>
                    </span>
                  </td>
                  <td data-label={t('Tool')}><span className="mono trunc" title={tl.name}>{tool}</span></td>
                  <td className="num" data-label={t('Calls')}>{fmtCalls(tl.totalCalls)}</td>
                  <td className="col-md cell-full" data-label={t('Share')}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div className="bar" style={{ flex: 1 }}>
                        <span style={{ width: `${maxCalls > 0 ? Math.max(2, Math.round((tl.totalCalls / maxCalls) * 100)) : 0}%` }} />
                      </div>
                      <span className="hint" style={{ minWidth: 38, textAlign: 'right' }}>{share < 1 ? '<1' : Math.round(share)}%</span>
                    </div>
                  </td>
                </tr>
              );
            })}
            {toolList.matched === 0 && <tr><td colSpan={4} className="empty">{t('No tool matches “{q}”.', { q: toolList.q })}</td></tr>}
          </tbody>
        </table>
      </div>
      <Pager page={toolList.page} pages={toolList.pages} onPage={toolList.setPage} />
    </>
  );
}

/** "mcp__server__tool" → [server, tool] (tool names may themselves contain "__"). */
function splitMcpName(name: string): [string, string] {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? [m[1], m[2]] : ['', name];
}

/** One datapath's per-inbound-token breakdown: totals table + stacked per-token charts. */
function PerTokenBlock({ userId, source, title, days, endDate, mode, live }: {
  userId: number | null; source: 'proxy' | 'routing'; title: string;
  days: number; endDate: string; mode: ChartMode; live: LiveRange | null;
}) {
  const [data, setData] = useState<TokenUsage | null>(null);
  const seq = useRef(0);
  const load = useCallback(() => {
    const my = ++seq.current;
    api.userTokenUsage(userId, source, days, endDate, live ?? undefined)
      .then((d) => { if (my === seq.current) setData(d); }).catch(() => {});
  }, [userId, source, days, endDate, live]);
  useEffect(() => { load(); return () => { seq.current++; }; }, [load]);
  useLiveRefresh(live != null, LIVE_REFRESH_MS, load);

  const items = useMemo(() => usageItems(data), [data]);
  const sort = useSort(items, {
    token: (it) => it.label, requests: (it) => it.s.totalRequests, tokens: (it) => it.s.totalTokens, cost: (it) => it.s.totalCost,
  });
  const list = usePaged(sort.rows, (it, q) => it.label.toLowerCase().includes(q));
  if (!data || items.length === 0) return null;

  return (
    <>
      <div className="head-row">
        <h2>{title}</h2>
        {items.length > 7 && <ListSearch value={list.q} onChange={list.setQ} placeholder={t('Search tokens…')} />}
      </div>
      <div className="tablewrap">
        <table className="rtable">
          <thead><tr><SortTh k="token" sort={sort}>{t('Token')}</SortTh><SortTh k="requests" sort={sort} className="num">{t('Requests')}</SortTh>
            <SortTh k="tokens" sort={sort} className="num">{t('Tokens')}</SortTh><SortTh k="cost" sort={sort} className="num">{t('Cost')}</SortTh></tr></thead>
          <tbody>
            {list.rows.map((it) => (
              <tr key={it.key}>
                <td className="cell-main"><span className="lg"><span className="sw" style={{ background: it.color }} /><span className="trunc" title={it.label}>{it.label}</span></span></td>
                <td className="num" data-label={t('Requests')}>{it.s.totalRequests.toLocaleString()}</td>
                <td className="num" data-label={t('Tokens')}>{fmtTokens(it.s.totalTokens)}</td>
                <td className="num" data-label={t('Cost')}>{fmtUsd(it.s.totalCost)}</td>
              </tr>
            ))}
            {list.matched === 0 && <tr><td colSpan={4} className="empty">{t('No token matches “{q}”.', { q: list.q })}</td></tr>}
          </tbody>
        </table>
      </div>
      <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
      <TokenUsageChartsRow data={data} mode={mode} />
    </>
  );
}

/** Compact "used / limit" gauge line for the Daily limits card. */
function LimitRow({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  return (
    <div style={{ marginTop: 8 }}>
      <div className="hint" style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
        <span>{label}</span>
        <span><b style={{ color: 'var(--text)' }}>{fmtUsd(used)}</b>{limit != null ? ` / ${fmtUsd(limit)}` : ` · ${t('unlimited')}`}</span>
      </div>
      {limit != null && (
        <div className="bar" style={{ marginTop: 4 }}>
          <span style={{ width: `${Math.min(100, Math.round((used / limit) * 100))}%` }} />
        </div>
      )}
    </div>
  );
}
