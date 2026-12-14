// Per-inbound-token usage: the "Your tokens" table with all-time token/cost totals, plus
// daily cost + tokens charts stacked per token. Shared by the Proxy Tokens (source="proxy")
// and API Routing (source="routing") pages, and reused by the My Stats / User Stats views.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtTokens, fmtUntilUtcMidnight, fmtUsd, ProxyTokenDto, TokenUsage, TokenUsageSeries } from '../api';
import { ChartMode, SERIES_COLORS, StackedChart } from '../Chart';
import { bucketUnit, fmtBucketSpan, fmtBucketTime, LIVE_REFRESH_MS, LiveRange, useLiveRefresh } from '../liveRange';
import { Check, fmtDate, ListSearch, Pager, PAGE, SortTh, useChartMode, usePaged, useSort } from '../ui';
import { Legend, RangeControls, todayLocal } from './statsShared';
import { t } from '../i18n';

export function seriesLabel(s: TokenUsageSeries): string {
  if (s.tokenId == null) return t('unattributed');
  return s.name ?? t('deleted #{id}', { id: s.tokenId });
}

export type UsageItem = ReturnType<typeof usageItems>[number];

/** Tokens with any usage, colored consistently across the table + both charts. */
export function usageItems(data: TokenUsage | null) {
  return (data?.perToken ?? [])
    .filter((s) => s.totalRequests > 0 || s.cost.some((v) => v > 0) || s.tokens.some((v) => v > 0))
    .map((s, i) => ({ key: String(s.tokenId ?? 'none'), label: seriesLabel(s), color: SERIES_COLORS[i % SERIES_COLORS.length], s }));
}

/** A series whose token no longer exists: the server keeps its id but has no name for it. */
export const isDeletedSeries = (s: TokenUsageSeries) => s.tokenId != null && s.name == null;
/** Any request, token or cent inside the selected range (day or live grid alike). */
export const usedInRange = (s: TokenUsageSeries) =>
  s.requests.some((v) => v > 0) || s.cost.some((v) => v > 0) || s.tokens.some((v) => v > 0);

export interface UsageFilter { hideDeleted: boolean; hideUnused: boolean }
const FILTER_KEY = 'cp-token-usage-filter';
const DEFAULT_FILTER: UsageFilter = { hideDeleted: true, hideUnused: true };

function storedFilter(): UsageFilter {
  try {
    const v = JSON.parse(localStorage.getItem(FILTER_KEY) ?? 'null');
    if (v && typeof v === 'object') {
      return {
        hideDeleted: typeof v.hideDeleted === 'boolean' ? v.hideDeleted : DEFAULT_FILTER.hideDeleted,
        hideUnused: typeof v.hideUnused === 'boolean' ? v.hideUnused : DEFAULT_FILTER.hideUnused,
      };
    }
  } catch { /* no storage, or garbage in it */ }
  return DEFAULT_FILTER;
}

export function useUsageFilter(): [UsageFilter, (f: UsageFilter) => void] {
  const [f, setF] = useState<UsageFilter>(storedFilter);
  return [f, (v) => { setF(v); try { localStorage.setItem(FILTER_KEY, JSON.stringify(v)); } catch { /* ignore */ } }];
}

/** Items left after the filter, plus how many each switch took out (a deleted token counts once). */
export function filterUsage(items: UsageItem[], f: UsageFilter) {
  let deleted = 0, unused = 0;
  const shown = items.filter((it) => {
    if (f.hideDeleted && isDeletedSeries(it.s)) { deleted++; return false; }
    if (f.hideUnused && !usedInRange(it.s)) { unused++; return false; }
    return true;
  });
  return { shown, deleted, unused };
}

/** Axis + tooltip label formatters for a live payload (ISO bucket starts on the viewer's clock);
    empty for day payloads, whose date labels the chart formats itself. */
/** bucketUnit() speaks English ("day", "hour", "6 h", "30 min"); this puts it in the UI language. */
function unitLabel(unit: string): string {
  const m = /^(\d+) (h|min)$/.exec(unit);
  if (m) return t(m[2] === 'h' ? '{n} h' : '{n} min', { n: m[1] });
  return t(unit);
}

export function liveLabels(bucketSeconds?: number | null): { xLabel?: (d: string) => string; tipLabel?: (d: string) => string } {
  if (!bucketSeconds) return {};
  return { xLabel: fmtBucketTime, tipLabel: (d) => fmtBucketSpan(d, bucketSeconds) };
}

/** The Spend/Tokens/Requests charts for one datapath's per-token series — per day, or per live
    bucket when the payload carries `bucketSeconds`. `items` narrows them (colors stay put). */
export function TokenUsageChartsRow({ data, mode, items: only }: { data: TokenUsage; mode: ChartMode; items?: UsageItem[] }) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const all = useMemo(() => usageItems(data), [data]);
  const items = only ?? all;
  const visible = items.filter((it) => !hidden.has(it.key));
  const sum = (pick: (s: TokenUsageSeries) => number[]) =>
    visible.reduce((t, it) => t + pick(it.s).reduce((a, b) => a + b, 0), 0);

  function toggle(k: string) {
    setHidden((h) => { const n = new Set(h); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  }

  const unit = unitLabel(bucketUnit(data.bucketSeconds));
  const labels = liveLabels(data.bucketSeconds);
  const charts: { title: string; pick: (s: TokenUsageSeries) => number[]; fmt: (n: number) => string }[] = [
    { title: t('Spend per {unit}', { unit }), pick: (s) => s.cost, fmt: fmtUsd },
    { title: t('Tokens per {unit}', { unit }), pick: (s) => s.tokens, fmt: fmtTokens },
    { title: t('Requests per {unit}', { unit }), pick: (s) => s.requests, fmt: (n) => n.toLocaleString() },
  ];

  return (
    <div className="chart-row">
      {charts.map((c) => (
        <div className="panel" key={c.title}>
          <div className="chart-card-head"><span className="t">{c.title}</span><span className="v">{c.fmt(sum(c.pick))}</span></div>
          <StackedChart days={data.days} height={190} fmt={c.fmt} mode={mode} {...labels}
            series={visible.map((it) => ({ name: it.label, color: it.color, values: c.pick(it.s) }))} />
          <Legend items={items} hidden={hidden} onToggle={toggle} />
        </div>
      ))}
    </div>
  );
}

/** Today's spend on one datapath against its daily limit, which runs on UTC days. */
export function SpendToday({ spent, limit, none }: { spent: number; limit: number | null; none: string }) {
  if (limit == null) return <p className="tk-spend">{t('Spent today')} <b>{fmtUsd(spent)}</b> <span className="hint">· {none}</span></p>;
  return (
    <>
      <div className="tk-spend tk-spend-row">
        <span>{t('Spent today')} <b>{fmtUsd(spent)}</b> / {fmtUsd(limit)}</span>
        {/* the limit runs on UTC days regardless of your clock — say when it lifts */}
        <span className="hint">{t('Resets in {time} (00:00 UTC)', { time: fmtUntilUtcMidnight() })}</span>
      </div>
      <div className="bar"><span style={{ width: `${Math.min(100, Math.round((spent / limit) * 100))}%` }} /></div>
    </>
  );
}

const sumOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** The usage block under the token table: range, filter switches, a per-token table and the charts. */
function UsageByToken({ data, days, setDays, endDate, setEndDate, mode, setMode, live, setLive }: {
  data: TokenUsage;
  days: number; setDays: (d: number) => void;
  endDate: string; setEndDate: (d: string) => void;
  mode: ChartMode; setMode: (m: ChartMode) => void;
  live: LiveRange | null; setLive: (r: LiveRange | null) => void;
}) {
  const [filter, setFilter] = useUsageFilter();
  const items = useMemo(() => usageItems(data), [data]);
  const { shown, deleted, unused } = useMemo(() => filterUsage(items, filter), [items, filter]);
  const hiddenCount = deleted + unused;

  const rows = useMemo(() => shown.map((it) => ({
    it, requests: sumOf(it.s.requests), tokens: sumOf(it.s.tokens), cost: sumOf(it.s.cost),
  })), [shown]);
  const sort = useSort(rows, {
    name: (r) => r.it.label, requests: (r) => r.requests, tokens: (r) => r.tokens,
    cost: (r) => r.cost, total: (r) => r.it.s.totalCost,
  });
  const list = usePaged(sort.rows, (r, q) => r.it.label.toLowerCase().includes(q), PAGE);
  const periodCost = live ? t('Range cost') : t('Period cost');
  const periodHint = live ? t('Spend in the selected range') : t('Spend in the selected period');

  return (
    <>
      <div className="section-head">
        <h2>{t('Usage by token')}</h2>
        {rows.length > PAGE && <ListSearch value={list.q} onChange={list.setQ} placeholder={t('Search usage…')} />}
      </div>
      <RangeControls days={days} onDays={setDays} endDate={endDate} onEndDate={setEndDate} mode={mode} onMode={setMode}
        live={live} onLive={setLive} />
      <div className="tk-filters">
        <Check checked={filter.hideDeleted} onChange={(v) => setFilter({ ...filter, hideDeleted: v })}
          label={<>{t('Hide deleted')}{deleted > 0 && <span className="hint"> ({deleted})</span>}</>} />
        <Check checked={filter.hideUnused} onChange={(v) => setFilter({ ...filter, hideUnused: v })}
          label={<>{t('Hide unused in period')}{unused > 0 && <span className="hint"> ({unused})</span>}</>} />
        {hiddenCount > 0 && <span className="hint" data-testid="usage-hidden">{t('{n} hidden', { n: hiddenCount })}</span>}
      </div>

      {shown.length === 0 ? (
        <p className="empty tk-empty">{filter.hideUnused ? t('No tokens used in this period.') : t('No tokens match the filters.')}</p>
      ) : (
        <>
          <div className="tablewrap">
            <table className="rtable" aria-label={t('Usage by token')}>
              <thead>
                <tr>
                  <SortTh k="name" sort={sort}>{t('Token')}</SortTh>
                  <SortTh k="requests" sort={sort} className="num">{t('Requests')}</SortTh>
                  <SortTh k="tokens" sort={sort} className="num">{t('Tokens')}</SortTh>
                  <SortTh k="cost" sort={sort} className="num" title={periodHint}>{periodCost}</SortTh>
                  <SortTh k="total" sort={sort} className="num col-md" title={t('All-time spend')}>{t('All-time')}</SortTh>
                </tr>
              </thead>
              <tbody>
                {list.rows.map(({ it, requests, tokens, cost }) => (
                  <tr key={it.key} className={isDeletedSeries(it.s) ? 'off' : undefined}>
                    <td className="cell-main"><span className="lg"><span className="sw" style={{ background: it.color }} /><span className="trunc" title={it.label}>{it.label}</span></span></td>
                    <td className="num" data-label={t('Requests')}>{requests.toLocaleString()}</td>
                    <td className="num" data-label={t('Tokens')}>{fmtTokens(tokens)}</td>
                    <td className="num" data-label={periodCost}>{fmtUsd(cost)}</td>
                    <td className="num col-md" data-label={t('All-time')}>{fmtUsd(it.s.totalCost)}</td>
                  </tr>
                ))}
                {list.matched === 0 && <tr><td colSpan={5} className="empty">{t('No tokens match “{q}”.', { q: list.q })}</td></tr>}
              </tbody>
            </table>
          </div>
          <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
          <TokenUsageChartsRow data={data} mode={mode} items={shown} />
        </>
      )}
    </>
  );
}

export function TokenUsageSection({ source, tokens, onDelete, onToggle, onEdit, emptyHint }: {
  source: 'proxy' | 'routing';
  tokens: ProxyTokenDto[];
  onDelete: (id: number) => void;
  // Disable/enable the token: reversible, so no confirmation — unlike delete.
  onToggle: (id: number, enabled: boolean) => void;
  // When supplied, the row offers "Edit" (a settings dialog) instead of an inline enable toggle —
  // tokens with more than one setting get a dialog.
  onEdit?: (t: ProxyTokenDto) => void;
  emptyHint: string;
}) {
  const [data, setData] = useState<TokenUsage | null>(null);
  const [days, setDays] = useState(7);
  const [endDate, setEndDate] = useState(todayLocal());
  const [mode, setMode] = useChartMode();
  const [live, setLive] = useState<LiveRange | null>(null);

  // `seq` drops a slow response that lands after the range already changed (or a newer poll).
  const seq = useRef(0);
  const load = useCallback(() => {
    const my = ++seq.current;
    api.tokenUsage(source, days, endDate, live ?? undefined)
      .then((d) => { if (my === seq.current) setData(d); }).catch(() => {});
  }, [source, days, endDate, live]);
  // `tokens` in deps: a token created/deleted on the page should refresh attribution.
  useEffect(() => { load(); return () => { seq.current++; }; }, [load, tokens.length]);
  useLiveRefresh(live != null, LIVE_REFRESH_MS, load);

  // All-time totals per existing token, for the table columns.
  const totals = useMemo(() => {
    const m = new Map<number, TokenUsageSeries>();
    data?.perToken.forEach((s) => { if (s.tokenId != null) m.set(s.tokenId, s); });
    return m;
  }, [data]);

  const hasUsage = usageItems(data).length > 0;
  const sort = useSort(tokens, {
    name: (t) => t.name,
    created: (t) => t.createdAt,
    used: (t) => t.lastUsedAt,
    tokens: (t) => totals.get(t.id)?.totalTokens,
    cost: (t) => totals.get(t.id)?.totalCost,
  });
  const list = usePaged(sort.rows, (t, q) =>
    t.name.toLowerCase().includes(q) || (t.defaultModel ?? '').toLowerCase().includes(q), PAGE);

  return (
    <>
      <div className="section-head">
        <h2>{t('Your tokens')}</h2>
        {tokens.length > PAGE && (
          <ListSearch value={list.q} onChange={list.setQ} placeholder={t('Search tokens…')}
            count={list.q ? `${list.matched} / ${list.total}` : undefined} />
        )}
      </div>
      <div className="tablewrap">
        <table className="rtable">
          <thead>
            <tr>
              <SortTh k="name" sort={sort}>{t('Name')}</SortTh>
              <SortTh k="created" sort={sort} className="col-lg">{t('Created')}</SortTh>
              <SortTh k="used" sort={sort} className="col-md">{t('Last used')}</SortTh>
              <SortTh k="tokens" sort={sort} className="num" title={t('All-time')}>{t('Tokens')}</SortTh>
              <SortTh k="cost" sort={sort} className="num" title={t('All-time')}>{t('Cost')}</SortTh>
              <th><span className="sr-only">{t('Actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {list.rows.map((tk) => {
              const u = totals.get(tk.id);
              return (
                <tr key={tk.id} className={tk.enabled ? undefined : 'off'}>
                  <td className="cell-main cell-wrap">
                    <div className="name-line">
                      <span className="trunc" title={tk.name}>{tk.name}</span>
                      {!tk.enabled && <span className="badge muted">{t('disabled')}</span>}
                      {tk.service && <span className="badge muted" title={t('Shown separately in window attribution')}>{t('service')}</span>}
                      {tk.systemPrompt && <span className="badge accent" title={tk.systemPrompt}>{t('prompt')}</span>}
                      {tk.defaultModel && <span className="badge accent mono trunc" title={t('All requests use {model}', { model: tk.defaultModel })}>{tk.defaultModel}</span>}
                    </div>
                  </td>
                  <td className="hint col-lg" data-label={t('Created')}>{fmtDate(tk.createdAt)}</td>
                  <td className="hint col-md" data-label={t('Last used')}>{tk.lastUsedAt ? fmtDate(tk.lastUsedAt) : t('never')}</td>
                  <td className="num" data-label={t('Tokens')}>{u ? fmtTokens(u.totalTokens) : '—'}</td>
                  <td className="num" data-label={t('Cost')}>{u ? fmtUsd(u.totalCost) : '—'}</td>
                  <td className="cell-actions">
                    <div className="row-actions">
                      {onEdit
                        ? <button className="sm ghost" onClick={() => onEdit(tk)}>{t('Edit')}</button>
                        : (
                          <button className="sm ghost" onClick={() => onToggle(tk.id, !tk.enabled)}>
                            {tk.enabled ? t('Disable') : t('Enable')}
                          </button>
                        )}
                      <button className="sm danger" onClick={() => onDelete(tk.id)}>{t('Delete')}</button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {tokens.length === 0 && <tr><td colSpan={6} className="empty">{emptyHint}</td></tr>}
            {tokens.length > 0 && list.matched === 0 && <tr><td colSpan={6} className="empty">No tokens match “{list.q}”.</td></tr>}
          </tbody>
        </table>
      </div>
      <Pager page={list.page} pages={list.pages} onPage={list.setPage} />

      {hasUsage && data && (
        <UsageByToken data={data} days={days} setDays={setDays} endDate={endDate} setEndDate={setEndDate}
          mode={mode} setMode={setMode} live={live} setLive={setLive} />
      )}
    </>
  );
}
