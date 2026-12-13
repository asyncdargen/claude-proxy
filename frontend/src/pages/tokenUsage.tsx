// Per-inbound-token usage: the "Your tokens" table with all-time token/cost totals, plus
// daily cost + tokens charts stacked per token. Shared by the Proxy Tokens (source="proxy")
// and API Routing (source="routing") pages, and reused by the My Stats / User Stats views.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtTokens, fmtUsd, ProxyTokenDto, TokenUsage, TokenUsageSeries } from '../api';
import { ChartMode, SERIES_COLORS, StackedChart } from '../Chart';
import { bucketUnit, fmtBucketSpan, fmtBucketTime, LIVE_REFRESH_MS, LiveRange, useLiveRefresh } from '../liveRange';
import { fmtDate, ListSearch, Pager, PAGE, useChartMode, usePaged } from '../ui';
import { Legend, RangeControls, todayLocal } from './statsShared';

export function seriesLabel(s: TokenUsageSeries): string {
  if (s.tokenId == null) return 'unattributed';
  return s.name ?? `deleted #${s.tokenId}`;
}

/** Tokens with any usage, colored consistently across the table + both charts. */
export function usageItems(data: TokenUsage | null) {
  return (data?.perToken ?? [])
    .filter((s) => s.totalRequests > 0 || s.cost.some((v) => v > 0) || s.tokens.some((v) => v > 0))
    .map((s, i) => ({ key: String(s.tokenId ?? 'none'), label: seriesLabel(s), color: SERIES_COLORS[i % SERIES_COLORS.length], s }));
}

/** Axis + tooltip label formatters for a live payload (ISO bucket starts on the viewer's clock);
    empty for day payloads, whose date labels the chart formats itself. */
export function liveLabels(bucketSeconds?: number | null): { xLabel?: (d: string) => string; tipLabel?: (d: string) => string } {
  if (!bucketSeconds) return {};
  return { xLabel: fmtBucketTime, tipLabel: (d) => fmtBucketSpan(d, bucketSeconds) };
}

/** The Spend/Tokens/Requests charts for one datapath's per-token series — per day, or per live
    bucket when the payload carries `bucketSeconds`. */
export function TokenUsageChartsRow({ data, mode }: { data: TokenUsage; mode: ChartMode }) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const items = useMemo(() => usageItems(data), [data]);
  const visible = items.filter((it) => !hidden.has(it.key));
  const sum = (pick: (s: TokenUsageSeries) => number[]) =>
    visible.reduce((t, it) => t + pick(it.s).reduce((a, b) => a + b, 0), 0);

  function toggle(k: string) {
    setHidden((h) => { const n = new Set(h); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  }

  const unit = bucketUnit(data.bucketSeconds);
  const labels = liveLabels(data.bucketSeconds);
  const charts: { title: string; pick: (s: TokenUsageSeries) => number[]; fmt: (n: number) => string }[] = [
    { title: `Spend per ${unit}`, pick: (s) => s.cost, fmt: fmtUsd },
    { title: `Tokens per ${unit}`, pick: (s) => s.tokens, fmt: fmtTokens },
    { title: `Requests per ${unit}`, pick: (s) => s.requests, fmt: (n) => n.toLocaleString() },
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
  const list = usePaged(tokens, (t, q) =>
    t.name.toLowerCase().includes(q) || (t.defaultModel ?? '').toLowerCase().includes(q), PAGE);

  return (
    <>
      <div className="section-head">
        <h2>Your tokens</h2>
        {tokens.length > PAGE && (
          <ListSearch value={list.q} onChange={list.setQ} placeholder="Search tokens…"
            count={list.q ? `${list.matched} / ${list.total}` : undefined} />
        )}
      </div>
      <div className="tablewrap">
        <table className="rtable">
          <thead>
            <tr>
              <th>Name</th><th className="col-lg">Created</th><th className="col-md">Last used</th>
              <th className="num">Tokens</th><th className="num">Cost</th><th><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {list.rows.map((t) => {
              const u = totals.get(t.id);
              return (
                <tr key={t.id} className={t.enabled ? undefined : 'off'}>
                  <td className="cell-main cell-wrap">
                    <div className="name-line">
                      <span className="trunc" title={t.name}>{t.name}</span>
                      {!t.enabled && <span className="badge muted">disabled</span>}
                      {t.service && <span className="badge muted" title="Shown apart from you in window attribution">service</span>}
                      {t.systemPrompt && <span className="badge accent" title={t.systemPrompt}>prompt</span>}
                      {t.defaultModel && <span className="badge accent mono trunc" title={`Every request of this token runs on ${t.defaultModel}`}>{t.defaultModel}</span>}
                    </div>
                  </td>
                  <td className="hint col-lg" data-label="Created">{fmtDate(t.createdAt)}</td>
                  <td className="hint col-md" data-label="Last used">{t.lastUsedAt ? fmtDate(t.lastUsedAt) : 'never'}</td>
                  <td className="num" data-label="Tokens">{u ? fmtTokens(u.totalTokens) : '—'}</td>
                  <td className="num" data-label="Cost">{u ? fmtUsd(u.totalCost) : '—'}</td>
                  <td className="cell-actions">
                    <div className="row-actions">
                      {onEdit
                        ? <button className="sm ghost" onClick={() => onEdit(t)}>Edit</button>
                        : (
                          <button className="sm ghost" onClick={() => onToggle(t.id, !t.enabled)}>
                            {t.enabled ? 'Disable' : 'Enable'}
                          </button>
                        )}
                      <button className="sm danger" onClick={() => onDelete(t.id)}>Delete</button>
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
        <>
          <h2>Usage by token</h2>
          <RangeControls days={days} onDays={setDays} endDate={endDate} onEndDate={setEndDate} mode={mode} onMode={setMode}
            live={live} onLive={setLive} />
          <TokenUsageChartsRow data={data} mode={mode} />
        </>
      )}
    </>
  );
}
