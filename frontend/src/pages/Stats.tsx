import { useEffect, useMemo, useState } from 'react';
import {
  api, DailyStats, fmtTokens, fmtUsd, has, ModelBreakdown, TokenKindSeries, TokenStats,
  UsageEvent, UsageSummary, UserDto, WindowDaily, WindowStats,
} from '../api';
import { LineChart, Series, SERIES_COLORS, StackedChart } from '../Chart';
import {
  CacheWriteCell, EVENT_SORT, fmtEventTs, Legend, MODEL_SORT, PremiumMarks, RangeControls, sumKinds, todayLocal, tokenSeries,
  TOKEN_KINDS, W5H, WindowBurnCharts, WWK,
} from './statsShared';
import { ListSearch, Pager, Segmented, Select, SortTh, useChartMode, usePaged, useSort } from '../ui';
import { SkeletonChartRow, SkeletonControls, SkeletonTable } from '../Skeleton';
import { useLiveRefetch } from '../live';
import { t } from '../i18n';

export function Stats({ user }: { user: UserDto }) {
  const canStats = has(user, 'STATS_VIEW');
  const canRecent = has(user, 'STATS_VIEW_RECENT') || canStats;
  const canAccounts = has(user, 'STATS_VIEW_ACCOUNTS') || canStats;

  const [daily, setDaily] = useState<DailyStats | null>(null);
  const [windows, setWindows] = useState<WindowStats | null>(null);
  const [winDaily, setWinDaily] = useState<WindowDaily | null>(null);
  const [tokens, setTokens] = useState<TokenStats | null>(null);
  const [summary, setSummary] = useState<UsageSummary[]>([]);
  const [recent, setRecent] = useState<UsageEvent[] | null>(null);
  const [models, setModels] = useState<ModelBreakdown | null>(null);
  const [modelPeriod, setModelPeriod] = useState<'today' | 'all'>('all');
  const [endDate, setEndDate] = useState(todayLocal());
  const [days, setDays] = useState(7);
  const [mode, setMode] = useChartMode();
  const [err, setErr] = useState<string | null>(null);

  const [modelFilter, setModelFilter] = useState('');
  const [hiddenKinds, setHiddenKinds] = useState<Set<string>>(new Set());
  const [selAcct, setSelAcct] = useState<number | null>(null);

  // Usage-driven data: refetched when a request is recorded.
  async function loadUsage() {
    try {
      if (canStats) {
        const [d, t, s, m] = await Promise.all([
          api.statsDaily(days, endDate), api.statsTokens(days, endDate), api.statsSummary(), api.statsModels(),
        ]);
        setDaily(d); setTokens(t); setSummary(s); setModels(m);
      }
      if (canRecent) setRecent(await api.statsRecent());
      setErr(null);
    } catch (e: any) { setErr(e.message); }
  }
  // Window readings: refetched when an account's limits move.
  async function loadWindows() {
    if (!canStats) return;
    try {
      const [w, wd] = await Promise.all([api.statsWindows(days, endDate), api.statsWindowDaily(days, endDate)]);
      setWindows(w); setWinDaily(wd);
    } catch (e: any) { setErr(e.message); }
  }
  useEffect(() => { loadUsage(); loadWindows(); /* eslint-disable-next-line */ }, [endDate, days]);
  // pushes instead of the old 10s poll, which stays as the fallback while the socket is down
  useLiveRefetch('usage', loadUsage, { fallbackMs: 10_000 });
  useLiveRefetch('limits', loadWindows, { enabled: canStats, fallbackMs: 10_000 });

  // accounts present across any dataset, for the per-account picker
  const accountList = useMemo(() => {
    const m = new Map<number, string | null>();
    daily?.perAccount.forEach((a) => m.set(a.accountId, a.accountName));
    tokens?.perAccount.forEach((a) => m.set(a.accountId, a.accountName));
    windows?.perAccount.forEach((a) => m.set(a.accountId, a.accountName));
    return [...m.entries()].map(([id, name]) => ({ id, name: name ?? `#${id}` }));
  }, [daily, tokens, windows]);
  const accountKey = accountList.map((a) => a.id).join(',');
  useEffect(() => {
    if (!accountList.length) { setSelAcct(null); return; }
    setSelAcct((prev) => (prev != null && accountList.some((a) => a.id === prev)) ? prev : accountList[0].id);
    /* eslint-disable-next-line */
  }, [accountKey]);

  const modelRows = models ? (modelPeriod === 'today' ? models.today : models.allTime) : [];
  const modelSort = useSort(modelRows, MODEL_SORT);
  const modelList = usePaged(modelSort.rows, (m, q) => (m.model ?? '').toLowerCase().includes(q));
  const summarySort = useSort(summary, {
    account: (s) => s.accountName ?? `#${s.accountId}`, requests: (s) => s.requests,
    input: (s) => s.inputTokens, output: (s) => s.outputTokens, cost: (s) => s.cost,
  });
  const summaryList = usePaged(summarySort.rows, (s, q) => (s.accountName ?? `#${s.accountId}`).toLowerCase().includes(q));
  const recentSort = useSort(recent ?? [], EVENT_SORT);
  const recentList = usePaged(recentSort.rows, (e, q) =>
    [e.model, e.accountName, String(e.httpStatus)].some((v) => !!v && v.toLowerCase().includes(q)));

  if (err && !daily) return <div className="main-inner"><div className="err">{err}</div></div>;

  const dayLabels = daily?.days ?? [];
  const zerosD = dayLabels.map(() => 0);
  const emptyKinds: TokenKindSeries = { input: zerosD, output: zerosD, cacheRead: zerosD, cacheWrite: zerosD };

  // --- top row aggregates ---
  const spendByAccount = canAccounts && !!daily?.perAccount.length;
  const spendSeries: Series[] = daily
    ? (spendByAccount
        ? daily.perAccount.map((a, i) => ({ name: a.accountName ?? `#${a.accountId}`, color: SERIES_COLORS[i % SERIES_COLORS.length], values: a.cost }))
        : [{ name: t('Total'), color: SERIES_COLORS[0], values: daily.totalCost }])
    : [];
  const spendLegend = spendByAccount
    ? daily!.perAccount.map((a, i) => ({ key: String(a.accountId), label: a.accountName ?? `#${a.accountId}`, color: SERIES_COLORS[i % SERIES_COLORS.length] }))
    : [];
  const weekTotal = daily ? daily.totalCost.reduce((s, v) => s + v, 0) : 0;

  const tokenTopSrc: TokenKindSeries = tokens
    ? (modelFilter === '' ? tokens.total : (tokens.perModel.find((m) => m.model === modelFilter) ?? tokens.total))
    : emptyKinds;
  const tokenTotal = sumKinds(tokenTopSrc);
  const modelOptions = [{ value: '', label: t('All models') }, ...(tokens?.models ?? []).map((m) => ({ value: m, label: m }))];

  function toggleKind(k: string) {
    setHiddenKinds((prev) => { const n = new Set(prev); n.has(k) ? n.delete(k) : n.add(k); return n; });
  }

  // --- per-account selection ---
  const acct = accountList.find((a) => a.id === selAcct) ?? null;
  const acctCost = daily?.perAccount.find((a) => a.accountId === selAcct)?.cost ?? zerosD;
  const acctTok = tokens?.perAccount.find((a) => a.accountId === selAcct) ?? emptyKinds;
  const wBuckets = windows?.buckets ?? [];
  const wNulls = wBuckets.map(() => null as number | null);
  const acctWin = windows?.perAccount.find((a) => a.accountId === selAcct);

  return (
    <div className="main-inner">
      <div className="page-head">
        <div><h1>{t('Statistics')}</h1><p className="sub">{t('Pool usage.')}</p></div>
        {has(user, 'ADMIN') && <button className="ghost danger-hover" onClick={async () => { if (confirm(t('Reset stats for all users?'))) { await api.resetAllStats(); loadUsage(); loadWindows(); } }}>{t('Reset all stats')}</button>}
      </div>

      {/* first load only — the 10s poll must never flip live numbers back to placeholders */}
      {canStats && !daily && (
        <>
          <SkeletonControls />
          <SkeletonChartRow />
          <SkeletonChartRow n={2} />
          <SkeletonTable rows={4} cols={4} />
        </>
      )}

      {canStats && daily && (
        <>
          {/* control bar — drives every chart at once */}
          <RangeControls days={days} onDays={setDays} endDate={endDate} onEndDate={setEndDate} mode={mode} onMode={setMode} />

          {/* row 1 — three chart types side by side */}
          <div className="chart-row">
            <div className="panel">
              <div className="chart-card-head"><span className="t">{t('Spend per day')}</span><span className="v">{fmtUsd(weekTotal)}</span></div>
              <StackedChart days={daily.days} series={spendSeries} height={190} fmt={fmtUsd} mode={mode} />
              {spendLegend.length > 1 && <Legend items={spendLegend} />}
            </div>

            <div className="panel">
              <div className="chart-card-head">
                <span className="t">{t('Tokens per day')}</span>
                <Select ariaLabel={t('Filter by model')} value={modelFilter} onChange={setModelFilter} options={modelOptions} minWidth={120} />
              </div>
              <StackedChart days={daily.days} series={tokenSeries(tokenTopSrc, hiddenKinds)} height={190} fmt={fmtTokens} mode={mode} />
              <Legend items={TOKEN_KINDS.map((k) => ({ key: k.key, label: t(k.label), color: k.color }))} hidden={hiddenKinds} onToggle={toggleKind} />
              <div className="hint" style={{ marginTop: 6 }}>{t('Total tokens')}: <b style={{ color: 'var(--text)' }}>{fmtTokens(tokenTotal)}</b></div>
            </div>

            {windows && (
              <div className="panel">
                <div className="chart-card-head">
                  <span className="t">{t('Window utilization')}</span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {days > 30 && <span className="hint">{t('30d max')}</span>}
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

          {/* how much of each limit window was actually spent per day (resets included) */}
          {winDaily && (
            <>
              <h2>{t('Window spend per day')}</h2>
              <WindowBurnCharts data={winDaily} mode={mode}
                hint={t('Share of each window used per day, by account. 100% = one full window; 5-hour can pass 100% after resets.')} />
            </>
          )}

          {/* per-account — pick one account, see its three charts */}
          {canAccounts && accountList.length > 0 && (
            <>
              <div className="section-head">
                <h2 style={{ margin: 0 }}>{t('Per account')}</h2>
                <Select ariaLabel={t('Select account')} value={String(selAcct ?? '')} minWidth={160}
                  onChange={(v) => setSelAcct(Number(v))}
                  options={accountList.map((a) => ({ value: String(a.id), label: a.name }))} />
              </div>
              <div className="chart-row">
                <div className="panel">
                  <div className="chart-card-head"><span className="t">{t('Spend per day')}</span><span className="v">{fmtUsd(acctCost.reduce((s, v) => s + v, 0))}</span></div>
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

          {/* pool-wide per-model breakdown with a today / all-time toggle */}
          <div className="head-row">
            <h2>{t('By model')}</h2>
            <div className="head-tools">
              {modelRows.length > 7 && <ListSearch value={modelList.q} onChange={modelList.setQ} placeholder={t('Search models…')} />}
              <Segmented<'today' | 'all'> value={modelPeriod} onChange={(v) => { setModelPeriod(v); modelList.setPage(0); }} options={[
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
                {modelRows.length === 0 && <tr><td colSpan={4} className="empty">{modelPeriod === 'today' ? t('No usage today.') : t('No usage yet.')}</td></tr>}
                {modelRows.length > 0 && modelList.matched === 0 && <tr><td colSpan={4} className="empty">{t('No model matches “{q}”.', { q: modelList.q })}</td></tr>}
              </tbody>
            </table>
          </div>
          <Pager page={modelList.page} pages={modelList.pages} onPage={modelList.setPage} />

          <div className="head-row">
            <h2>{t('Per account (24h)')}</h2>
            {canAccounts && summary.length > 7 && <ListSearch value={summaryList.q} onChange={summaryList.setQ} placeholder={t('Search accounts…')} />}
          </div>
          <div className="tablewrap">
            <table className="rtable">
              <thead><tr>{canAccounts && <SortTh k="account" sort={summarySort}>{t('Account')}</SortTh>}<SortTh k="requests" sort={summarySort} className="num">{t('Requests')}</SortTh>
                <SortTh k="input" sort={summarySort} className="num">{t('Input')}</SortTh><SortTh k="output" sort={summarySort} className="num">{t('Output')}</SortTh>
                <SortTh k="cost" sort={summarySort} className="num">{t('Cost')}</SortTh></tr></thead>
              <tbody>
                {summaryList.rows.map((s) => (
                  <tr key={s.accountId}>
                    {canAccounts && <td className="cell-main"><span className="trunc">{s.accountName ?? `#${s.accountId}`}</span></td>}
                    <td className="num" data-label={t('Requests')}>{s.requests.toLocaleString()}</td>
                    <td className="num" data-label={t('Input')}>{s.inputTokens.toLocaleString()}</td>
                    <td className="num" data-label={t('Output')}>{s.outputTokens.toLocaleString()}</td>
                    <td className="num" data-label={t('Cost')}>{fmtUsd(s.cost)}</td>
                  </tr>
                ))}
                {summary.length === 0 && <tr><td colSpan={canAccounts ? 5 : 4} className="empty">{t('No usage yet.')}</td></tr>}
                {summary.length > 0 && summaryList.matched === 0 && <tr><td colSpan={canAccounts ? 5 : 4} className="empty">{t('No account matches “{q}”.', { q: summaryList.q })}</td></tr>}
              </tbody>
            </table>
          </div>
          <Pager page={summaryList.page} pages={summaryList.pages} onPage={summaryList.setPage} />
        </>
      )}

      {canRecent && !recent && (<><h2>{t('Recent requests')}</h2><SkeletonTable rows={6} cols={6} /></>)}

      {canRecent && recent && (
        <>
          <div className="head-row">
            <h2>{t('Recent requests')}</h2>
            {recent.length > 7 && <ListSearch value={recentList.q} onChange={recentList.setQ} placeholder={t('Model, account, status…')} />}
          </div>
          <div className="tablewrap">
            <table className="rtable">
              <thead><tr><SortTh k="time" sort={recentSort}>{t('Time')}</SortTh>{canAccounts && <SortTh k="account" sort={recentSort} className="col-md">{t('Account')}</SortTh>}
                <SortTh k="model" sort={recentSort}>{t('Model')}</SortTh><SortTh k="input" sort={recentSort} className="num col-lg">{t('In')}</SortTh>
                <SortTh k="output" sort={recentSort} className="num col-lg">{t('Out')}</SortTh><SortTh k="cacheRead" sort={recentSort} className="num col-xl">{t('Cache R')}</SortTh>
                <SortTh k="cacheWrite" sort={recentSort} className="num col-xl">{t('Cache W')}</SortTh><SortTh k="cost" sort={recentSort} className="num">{t('Cost')}</SortTh>
                <SortTh k="status" sort={recentSort}>{t('Status')}</SortTh></tr></thead>
              <tbody>
                {recentList.rows.map((e) => (
                  <tr key={e.id}>
                    <td className="hint" data-label={t('Time')}>{fmtEventTs(e.ts)}</td>
                    {canAccounts && <td className="col-md" data-label={t('Account')}><span className="trunc">{e.accountName ?? '—'}</span></td>}
                    <td className="hint cell-wrap" data-label={t('Model')}>
                      <span className="name-line"><span className="trunc" title={e.model ?? undefined}>{e.model ?? '—'}</span><PremiumMarks e={e} /></span>
                    </td>
                    <td className="num col-lg" data-label={t('In')}>{e.inputTokens.toLocaleString()}</td>
                    <td className="num col-lg" data-label={t('Out')}>{e.outputTokens.toLocaleString()}</td>
                    <td className="num col-xl" data-label={t('Cache R')}>{e.cacheReadTokens.toLocaleString()}</td>
                    <td className="num col-xl" data-label={t('Cache W')}><CacheWriteCell e={e} /></td>
                    <td className="num" data-label={t('Cost')}>{fmtUsd(e.cost)}</td>
                    <td data-label={t('Status')}><span className={`badge ${e.httpStatus >= 200 && e.httpStatus < 300 ? 'ok' : e.httpStatus === 429 ? 'warn' : 'bad'}`}>{e.httpStatus}</span></td>
                  </tr>
                ))}
                {recent.length === 0 && <tr><td colSpan={canAccounts ? 9 : 8} className="empty">{t('No requests yet.')}</td></tr>}
                {recent.length > 0 && recentList.matched === 0 && <tr><td colSpan={canAccounts ? 9 : 8} className="empty">{t('Nothing matches “{q}”.', { q: recentList.q })}</td></tr>}
              </tbody>
            </table>
          </div>
          <Pager page={recentList.page} pages={recentList.pages} onPage={recentList.setPage} />
        </>
      )}
    </div>
  );
}
