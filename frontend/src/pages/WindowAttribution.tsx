import { useEffect, useRef, useState } from 'react';
import { SERIES_COLORS } from '../Chart';
import { api, AttributionPeriod, UserDto, WindowAttribution } from '../api';
import { useLiveRefetch } from '../live';
import { Icon } from '../ui';
import { t } from '../i18n';
import './window-attribution.css';

function percent(value: number): string {
  return `${Number((value * 100).toFixed(6))}%`;
}
/** Estimated shares: one decimal — extra digits would imply precision the estimate does not have. */
function approx(value: number): string {
  return `≈ ${Number((value * 100).toFixed(1))}%`;
}
function timestamp(value: string): string { return new Date(value).toLocaleString(); }
function contributorName(c: AttributionPeriod['contributors'][number], me: number): string {
  if (c.userId == null || c.key === 'unattributed') return t('Unattributed');
  if (c.service) return t('{name} (service)', { name: c.username ?? '' });
  return c.userId === me ? t('{name} (you)', { name: c.username ?? '' }) : `${c.username}`;
}

/** Default account: most windows with a current period, then most windows with any data, then freshest reading. */
function defaultAccount(accounts: WindowAttribution['accounts']): WindowAttribution['accounts'][number] | undefined {
  const score = (a: WindowAttribution['accounts'][number]) => [
    a.windows.filter((w) => w.periods.some((p) => p.current)).length,
    a.windows.filter((w) => w.periods.length > 0).length,
    Math.max(0, ...a.windows.flatMap((w) => w.periods).map((p) => Date.parse(p.observedAt) || 0)),
  ];
  return [...accounts].sort((a, b) => {
    const x = score(a), y = score(b);
    return (y[0] - x[0]) || (y[1] - x[1]) || (y[2] - x[2]);
  })[0];
}

function contributorColor(c: AttributionPeriod['contributors'][number]): string {
  if (c.userId == null || c.key === 'unattributed') return 'var(--muted)';
  // a service token gets its own color, stable by key, so it never blends into its owner's band
  const seed = c.service ? [...c.key].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7) : c.userId;
  return SERIES_COLORS[Math.abs(seed) % SERIES_COLORS.length];
}

/** Only connect observed samples, linearly, at their actual timestamps. No synthetic reset/baseline samples. */
function AttributionChart({ period, label, user }: { period: AttributionPeriod; label: string; user: UserDto }) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(520);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    if (!container.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const measured = entries[0]?.contentRect.width;
      if (measured > 0) setWidth(Math.max(180, measured));
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [period.points.length > 0]);
  const points = [...period.points].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  if (!points.length) return <p className="hint attribution-empty">{t('No samples yet.')}</p>;
  const left = 48, right = width - 12, top = 12, bottom = 188, height = 226;
  const times = points.map((p) => Date.parse(p.ts));
  const first = times[0], last = times[times.length - 1];
  const x = (time: number) => first === last ? (left + right) / 2 : left + (time - first) / (last - first) * (right - left);
  let accumulated = points.map(() => 0);
  const layers = [...period.contributors].sort((a, b) => ((a.userId ?? Infinity) - (b.userId ?? Infinity)) || (Number(!!a.service) - Number(!!b.service)) || a.key.localeCompare(b.key)).map((c) => {
    const lower = accumulated;
    const upper = points.map((p, i) => lower[i] + (p.values[c.key] ?? 0));
    accumulated = upper;
    return { c, lower, upper };
  });
  const maximum = Math.ceil(Math.max(1, ...points.map((p) => p.total), ...accumulated) * 4) / 4;
  const y = (v: number) => bottom - v / maximum * (bottom - top);
  const line = (values: number[]) => values.map((v, i) => `${i ? 'L' : 'M'}${x(times[i])} ${y(v)}`).join(' ');
  const selected = active == null ? null : points[Math.min(active, points.length - 1)];
  const timeLabel = (ms: number) => new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return <div ref={container} className="attribution-chart">
    <svg role="img" aria-label={t('{window} cumulative quota', { window: label })} viewBox={`0 0 ${width} ${height}`} width="100%"
      onMouseMove={(e) => {
        const bounds = e.currentTarget.getBoundingClientRect();
        if (!bounds.width) return;
        const px = (e.clientX - bounds.left) / bounds.width * width;
        const nearest = times.reduce((best, t, i) => Math.abs(x(t) - px) < Math.abs(x(times[best]) - px) ? i : best, 0);
        setActive(nearest);
      }} onMouseLeave={() => setActive(null)}>
      <title>{t('{window}: cumulative share of one account quota, time drawn to scale.', { window: label })}</title>
      {[0, maximum / 2, maximum].map((v) => <g key={v}>
        <line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke="var(--border)" />
        <text x={left - 7} y={y(v) + 4} textAnchor="end" fill="var(--muted)" fontSize="10">{percent(v)}</text>
      </g>)}
      {layers.map(({ c, lower, upper }) => <path key={c.key} data-series={c.key}
        d={`${line(upper)} ${lower.map((_, j) => { const i = lower.length - 1 - j; return `L${x(times[i])} ${y(lower[i])}`; }).join(' ')} Z`}
        fill={contributorColor(c)} fillOpacity={c.service ? 0.2 : 0.38} stroke={contributorColor(c)} strokeWidth="1"
        strokeDasharray={c.service ? '4 3' : undefined} />)}
      <path d={line(points.map((p) => p.total))} fill="none" stroke="var(--text)" strokeWidth="1.6" />
      {points.map((p, i) => <circle key={`${p.ts}:${i}`} data-ts={p.ts} cx={x(times[i])} cy={y(p.total)} r="2" fill="var(--text)" />)}
      {first === last ? <text x={x(first)} y={height - 12} textAnchor="middle" fill="var(--muted)" fontSize="10">{timeLabel(first)}</text>
        : [first, last].map((time, i) => <text key={time} x={x(time)} y={height - 12} textAnchor={i ? 'end' : 'start'} fill="var(--muted)" fontSize="10">{timeLabel(time)}</text>)}
      {selected && <line x1={x(Date.parse(selected.ts))} x2={x(Date.parse(selected.ts))} y1={top} y2={bottom} stroke="var(--text)" strokeDasharray="3 3" />}
    </svg>
    <label className="attribution-field attribution-scrubber"><span>{t('{window} observation', { window: label })}</span>
      <input type="range" min="0" max={points.length - 1} step="1" value={active ?? points.length - 1}
        aria-valuetext={timestamp(points[active ?? points.length - 1]?.ts ?? points[0].ts)}
        onFocus={() => setActive((a) => a ?? points.length - 1)} onChange={(e) => setActive(Number(e.target.value))} />
    </label>
    {selected && <div className="attribution-tooltip" role="status" aria-label={t('{window} observation details', { window: label })}>
      <div className="hint">{timestamp(selected.ts)}</div><strong>{percent(selected.total)}</strong> {t('observed total')}
      {/* biggest share first; the chart layers keep their stable order */}
      {[...period.contributors].sort((a, b) => (selected.values[b.key] ?? 0) - (selected.values[a.key] ?? 0)).map((c) => <div className="attribution-tooltip-row" key={c.key}>
        <span>{contributorName(c, user.id)}</span><strong>{approx(selected.values[c.key] ?? 0)}</strong>
      </div>)}
    </div>}
  </div>;
}

function PeriodCard({ kind, periods, user, now }: { kind: '5h' | '7d'; periods: AttributionPeriod[]; user: UserDto; now: number }) {
  const [selected, setSelected] = useState<string | null>(null);
  const period = periods.find((p) => p.id === selected)
    ?? [...periods].reverse().find((p) => p.current) ?? periods[periods.length - 1];
  const title = kind === '5h' ? t('5-hour window') : t('Weekly window');
  return <section className="panel attribution-card" aria-label={title}>
    <div className="attribution-card-head">
      <h3>{title}</h3>
      {period && <label className="attribution-field"><span>{kind === '5h' ? t('5-hour period') : t('Weekly period')}</span>
        <select value={period.id} onChange={(e) => setSelected(e.target.value)}>
          {[...periods].reverse().map((p) => <option key={p.id} value={p.id}>
            {p.current ? t('Current') : t('Previous')} · {timestamp(p.startAt)}
          </option>)}
        </select>
      </label>}
    </div>
    {!period ? <p className="hint attribution-empty">{t('No data for this window.')}</p> : <>
      <div className="attribution-total"><strong>{percent(period.total)}</strong><span>{period.current ? t('Current reported quota') : t('Observed total')}</span></div>
      <div className="attribution-badges">
        <span className={`badge ${period.current ? 'active' : 'muted'}`}>{period.current ? t('Current') : t('Previous period')}</span>
        {period.estimatedBounds && <span className="badge warn">{t('Estimated bounds')}</span>}
        {period.partial && <span className="badge warn">{t('Partial history')}</span>}
        {period.current && <span className={`badge ${now - Date.parse(period.observedAt) > 600_000 ? 'warn' : 'ok'}`}>
          {now - Date.parse(period.observedAt) > 600_000 ? t('Stale · over 10 min') : t('Observed recently')}
        </span>}
      </div>
      <div className="attribution-meta hint">
        <span>{t('Started {time}', { time: timestamp(period.startAt) })}</span>
        <span>{period.endAt ? t(period.current ? 'Resets {time}' : 'Period ended {time}', { time: timestamp(period.endAt) }) : t('Reset unknown')}</span>
        <span>{t('Observed {time}', { time: timestamp(period.observedAt) })}</span>
      </div>
      <AttributionChart key={period.id} period={period} label={kind === '5h' ? t('5-hour') : t('Weekly')} user={user} />
      <ul className="attribution-contributors" aria-label={t('{window} estimated breakdown', { window: title })}>
        {period.contributors.map((c) => <li key={c.key}>
          <span><i aria-hidden="true" className="attribution-swatch" style={{ background: contributorColor(c) }} />{contributorName(c, user.id)}</span><strong>{approx(c.amount)}</strong>
        </li>)}
      </ul>
    </>}
  </section>;
}

const OPEN_KEY = 'cp.attribution.open';

export function WindowAttributionBlock({ user }: { user: UserDto }) {
  const [data, setData] = useState<WindowAttribution | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<number | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const [refresh, setRefresh] = useState(0);
  // Collapsed by default and remembered: a 30-day computation nobody should pay for unasked.
  const [open, setOpenState] = useState(() => { try { return localStorage.getItem(OPEN_KEY) === '1'; } catch { return false; } });
  const setOpen = (v: boolean) => { setOpenState(v); try { localStorage.setItem(OPEN_KEY, v ? '1' : '0'); } catch { /* ignore */ } };
  useEffect(() => {
    if (!open) return;
    let controller: AbortController | null = null;
    let stopped = false;
    async function load() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      setNow(Date.now());
      try {
        const result = await api.windowAttribution(30, request.signal);
        if (stopped || request.signal.aborted) return;
        setData(result); setUpdatedAt(new Date().toISOString()); setError(null);
      } catch (e) {
        if (!stopped && !request.signal.aborted) setError(e instanceof Error ? e.message : t('Request failed'));
      }
    }
    load();
    return () => { stopped = true; controller?.abort(); };
  }, [refresh, open]);
  // Re-read when a window reading moves (a 30-day computation: at most every 3s), every 30s
  // while the socket is down — only while expanded. Hidden tabs refresh once visible again.
  useLiveRefetch('limits', () => setRefresh((r) => r + 1), { enabled: open, fallbackMs: 30_000, delayMs: 300, minGapMs: 3_000 });
  const account = data?.accounts.find((a) => a.accountId === accountId) ?? defaultAccount(data?.accounts ?? []);
  return <section className="attribution-block" aria-label={t('Window attribution')}>
    <div className="section-head">
      <h2>{t('Window attribution')}</h2>
      <div className="row attribution-actions">
        {open && <button className="ghost sm" onClick={() => setRefresh((r) => r + 1)}>{t('Refresh attribution')}</button>}
        <button className="ghost sm attribution-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('Collapse') : t('Expand')}
          <span className={'attribution-chevron' + (open ? ' open' : '')}><Icon name="chevron-down" size={14} /></span>
        </button>
      </div>
    </div>
    {open && <>
    {!!data?.accounts.length && <label className="attribution-field attribution-account"><span>{t('Attribution account')}</span>
      <select value={account?.accountId} onChange={(e) => setAccountId(Number(e.target.value))}>
        {data.accounts.map((a) => <option key={a.accountId} value={a.accountId}>{a.accountName} · {a.provider} · #{a.accountId}</option>)}
      </select>
    </label>}
    {updatedAt && <p className="hint">{t('Updated {updated} · Generated {generated} · Refreshes when limits change', { updated: timestamp(updatedAt), generated: timestamp(data!.generatedAt) })}</p>}
    {error && <div className="err" role="alert">{data ? t('Could not refresh attribution: {error}. Showing last data.', { error }) : t('Could not refresh attribution: {error}.', { error })}</div>}
    {!data && !error && <p className="hint" role="status">{t('Loading window attribution…')}</p>}
    {data?.accounts.length === 0 && <p className="hint">{t('No shared accounts with windows.')}</p>}
    {account && <div className="attribution-grid">
      {(['5h', '7d'] as const).map((kind) => <PeriodCard key={`${account.accountId}:${kind}`} kind={kind}
        periods={account.windows.find((w) => w.kind === kind)?.periods ?? []} user={user} now={now} />)}
    </div>}
    </>}
  </section>;
}
