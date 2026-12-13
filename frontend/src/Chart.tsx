import { useEffect, useRef, useState } from 'react';

// Editorial categorical palette — mid-tone, legible on both cream and warm-dark.
export const SERIES_COLORS = [
  '#c96442', '#5a7fb0', '#4f9d69', '#c08a2e', '#8b6db0', '#3f9aa0', '#c56b8a', '#8f9350',
];

/** Track the container's pixel width so the SVG viewBox renders 1:1 at any size
    (crisp text, no inner horizontal scroll) — key for 3-up + mobile layouts. */
function useMeasuredWidth(fallback = 560, min = 220) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const cw = entries[0]?.contentRect.width ?? 0;
      if (cw > 0) setW(Math.max(min, Math.round(cw)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, w };
}

export interface Series { name: string; color: string; values: number[]; }

/** `bars` / `area` stack the series (top = total); `lines` draws each series on its own,
    unstacked, against a shared scale — for comparing who spent what rather than the sum. */
export type ChartMode = 'bars' | 'area' | 'lines';

/** Tooltip rows for bucket `i`, biggest first so the top spender leads. Zero rows are dropped
    unless `keepEmpty`; null readings sink to the bottom, and ties keep the legend order. */
export function tooltipRows<T extends { values: (number | null)[] }>(series: T[], i: number, keepEmpty = false): T[] {
  const v = (s: T) => s.values[i];
  return series
    .filter((s) => keepEmpty || (v(s) ?? 0) > 0)
    .map((s, k) => ({ s, k }))
    .sort((a, b) => ((v(b.s) ?? -Infinity) - (v(a.s) ?? -Infinity)) || a.k - b.k)
    .map(({ s }) => s);
}

/** Top of the value range before rounding: the stacked total, or in `lines` mode the largest
    single value — a stacked scale would squash every line into the bottom of the plot. */
export function chartDataMax(series: { values: number[] }[], n: number, mode: ChartMode): number {
  let max = 0;
  for (let i = 0; i < n; i++) {
    if (mode === 'lines') for (const se of series) max = Math.max(max, se.values[i] || 0);
    else max = Math.max(max, series.reduce((t, se) => t + (se.values[i] || 0), 0));
  }
  return max;
}

/** Rough advance width of `text` at `fontSize`, in px — per-glyph-class factors of a UI sans.
    Close enough to size an axis gutter without touching the DOM (no measuring, no reflow on
    every hover frame); it errs wide, since spare pixels are invisible and a clipped "$1" is not. */
export function textWidth(text: string, fontSize = 10): number {
  let em = 0;
  for (const ch of text) {
    if (ch >= '0' && ch <= '9') em += 0.6;
    else if (ch === '.' || ch === ',' || ch === ':' || ch === ' ') em += 0.32;
    else if (ch === '%' || ch === 'M' || ch === 'W' || ch === 'm' || ch === 'w') em += 0.9;
    else if (ch >= 'A' && ch <= 'Z') em += 0.7;
    else em += 0.62; // '$', lowercase, dashes, anything else
  }
  return em * fontSize;
}

/** Left gutter that fits the widest y-tick label plus the 6px tick gap, never under `min`. */
export function axisPadLeft(labels: string[], fontSize = 10, min = 28): number {
  const widest = Math.max(0, ...labels.map((l) => textWidth(l, fontSize)));
  return Math.max(min, Math.ceil(widest + 6 + 4));
}

/** Monotone cubic (Fritsch–Carlson) tangents for x-monotone points — no overshoot, so a
    stacked area built from these never dips below its baseline. */
function monoTangents(xs: number[], ys: number[]): number[] {
  const n = xs.length;
  if (n < 2) return ys.map(() => 0);
  const dx: number[] = [], slope: number[] = [];
  for (let i = 0; i < n - 1; i++) { const h = xs[i + 1] - xs[i]; dx.push(h); slope.push(h !== 0 ? (ys[i + 1] - ys[i]) / h : 0); }
  const m = new Array<number>(n);
  m[0] = slope[0]; m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1] * slope[i] <= 0) { m[i] = 0; continue; }
    const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1];
    m[i] = (w1 + w2) / (w1 / slope[i - 1] + w2 / slope[i]);
  }
  return m;
}

/** Smooth (monotone-cubic) SVG path through points. `move=false` emits an `L` to the first
    point instead of `M`, so a reversed edge can continue an open area path. */
function smoothLine(pts: { x: number; y: number }[], move = true): string {
  const n = pts.length;
  if (n === 0) return '';
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  let d = `${move ? 'M' : 'L'}${xs[0].toFixed(1)} ${ys[0].toFixed(1)}`;
  if (n === 1) return d;
  const m = monoTangents(xs, ys);
  for (let i = 0; i < n - 1; i++) {
    const h = xs[i + 1] - xs[i];
    const c1x = xs[i] + h / 3, c1y = ys[i] + (m[i] * h) / 3;
    const c2x = xs[i + 1] - h / 3, c2y = ys[i + 1] - (m[i + 1] * h) / 3;
    d += ` C${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${xs[i + 1].toFixed(1)} ${ys[i + 1].toFixed(1)}`;
  }
  return d;
}

/** Bucketed chart. `days` are bucket labels — date strings by default; `xLabel`/`tipLabel` format
    anything else (the ISO instants of a live grid). Each series has one value per bucket.
    `mode='bars'` draws stacked bars; `mode='area'` draws smooth stacked areas (top contour =
    total); `mode='lines'` draws every series as its own unstacked line on a scale fitted to the
    largest single value. All share the y-axis (niceCeil + fmt), gridlines and hover tooltip. */
export function StackedChart({ days, series, height = 200, fmt, mode = 'bars', xLabel, tipLabel }: {
  days: string[]; series: Series[]; height?: number; fmt: (n: number) => string; mode?: ChartMode;
  xLabel?: (d: string) => string; tipLabel?: (d: string) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const { ref, w } = useMeasuredWidth();
  const W = w, H = height;
  const n = days.length;
  // area and lines need at least two points; a 1-bucket range falls back to a bar
  const asArea = mode === 'area' && n >= 2;
  const asLines = mode === 'lines' && n >= 2;
  const smooth = asArea || asLines;

  const totals = days.map((_, i) => series.reduce((s, se) => s + (se.values[i] || 0), 0));
  const max = Math.max(0.0000001, chartDataMax(series, n, asLines ? 'lines' : 'bars'));
  const niceMax = niceCeil(max);
  const gridLines = 4;
  const ticks = Array.from({ length: gridLines + 1 }, (_, g) => (niceMax / gridLines) * g);
  // gutter sized to the widest tick label ("$1000.00", "12.5M") so nothing clips
  const padL = axisPadLeft(ticks.map(fmt)), padR = 10, padT = 12, padB = 26;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const xText = xLabel ?? ((d: string) => d.slice(5));
  const bandW = plotW / Math.max(1, n);
  const barW = Math.min(38, bandW * 0.64);
  const xBar = (i: number) => padL + i * bandW + (bandW - barW) / 2;
  const xMid = (i: number) => padL + i * bandW + bandW / 2;
  const y = (v: number) => padT + plotH - (v / niceMax) * plotH;

  const everyN = Math.max(1, Math.ceil(n / Math.max(4, Math.floor(plotW / 46))));

  // cumulative stacked edges (bottom→top) for area mode
  const cum: number[][] = [];
  if (asArea) {
    let prev = new Array<number>(n).fill(0);
    for (const se of series) {
      const edge = prev.map((p, i) => p + (se.values[i] || 0));
      cum.push(edge); prev = edge;
    }
  }
  const baseY = y(0);
  const xLabels = days.map((d, i) => (i % everyN === 0) && (
    <text key={`x${i}`} x={xMid(i)} y={H - 8} textAnchor="middle" fontSize={10} fill="var(--faint)">{xText(d)}</text>
  ));
  const cursor = hover != null && <line x1={xMid(hover)} x2={xMid(hover)} y1={padT} y2={padT + plotH} stroke="var(--border-2)" strokeWidth={1} />;

  return (
    <div ref={ref} style={{ position: 'relative', width: '100%' }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: 'block' }}
        onMouseMove={smooth ? (e) => {
          const r = (e.currentTarget as SVGElement).getBoundingClientRect();
          const px = ((e.clientX - r.left) / r.width) * W;
          const i = Math.round((px - padL) / bandW - 0.5);
          setHover(i >= 0 && i < n ? i : null);
        } : undefined}
        onMouseLeave={() => setHover(null)}>
        {ticks.map((v, g) => {
          const yy = y(v);
          return (
            <g key={g}>
              <line x1={padL} x2={W - padR} y1={yy} y2={yy} stroke="var(--border)" strokeWidth={1} />
              <text x={padL - 6} y={yy + 3} textAnchor="end" fontSize={10} fill="var(--faint)">{fmt(v)}</text>
            </g>
          );
        })}

        {asArea ? (
          <>
            {cursor}
            {series.map((se, si) => {
              const upper = cum[si].map((v, i) => ({ x: xMid(i), y: y(v) }));
              const lower = si > 0 ? cum[si - 1].map((v, i) => ({ x: xMid(i), y: y(v) })) : null;
              let d = smoothLine(upper, true);
              if (lower) d += ' ' + smoothLine([...lower].reverse(), false);
              else d += ` L${xMid(n - 1).toFixed(1)} ${baseY.toFixed(1)} L${xMid(0).toFixed(1)} ${baseY.toFixed(1)}`;
              d += ' Z';
              return (
                <g key={si}>
                  <path d={d} fill={se.color} fillOpacity={0.22} stroke="none" />
                  <path d={smoothLine(upper)} fill="none" stroke={se.color} strokeWidth={1.8} strokeLinejoin="round" strokeLinecap="round" />
                  {hover != null && <circle cx={xMid(hover)} cy={y(cum[si][hover])} r={2.6} fill={se.color} />}
                </g>
              );
            })}
            {xLabels}
          </>
        ) : asLines ? (
          <>
            {cursor}
            {series.map((se, si) => (
              <g key={si} data-series={se.name}>
                {/* monotone, so a line never overshoots below zero between two buckets */}
                <path d={smoothLine(days.map((_, i) => ({ x: xMid(i), y: y(se.values[i] || 0) })))}
                  fill="none" stroke={se.color} strokeWidth={1.8} strokeLinejoin="round" strokeLinecap="round" />
                {hover != null && <circle cx={xMid(hover)} cy={y(se.values[hover] || 0)} r={2.6} fill={se.color} />}
              </g>
            ))}
            {xLabels}
          </>
        ) : (
          days.map((d, i) => {
            let acc = 0;
            return (
              <g key={i} onMouseEnter={() => setHover(i)}>
                <rect x={padL + i * bandW} y={padT} width={bandW} height={plotH} fill={hover === i ? 'var(--accent-soft)' : 'transparent'} />
                {series.map((se, si) => {
                  const v = se.values[i] || 0;
                  if (v <= 0) return null;
                  const h = (v / niceMax) * plotH;
                  const yy = padT + plotH - acc - h;
                  acc += h;
                  return <rect key={si} x={xBar(i)} y={yy} width={barW} height={Math.max(0, h)} fill={se.color} rx={1.5} />;
                })}
                {(i % everyN === 0) && <text x={xMid(i)} y={H - 8} textAnchor="middle" fontSize={10} fill="var(--faint)">{xText(d)}</text>}
              </g>
            );
          })
        )}
      </svg>
      {hover != null && (
        <div role="tooltip" style={{ position: 'absolute', top: 4, right: 10, background: 'var(--panel-2)', border: '1px solid var(--border-2)', borderRadius: 8, padding: '8px 10px', fontSize: 12, pointerEvents: 'none', minWidth: 130, boxShadow: 'var(--shadow)' }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>{tipLabel ? tipLabel(days[hover]) : days[hover]}</div>
          <div style={{ fontWeight: 700, marginBottom: 4 }}>{fmt(totals[hover])}</div>
          {tooltipRows(series, hover).slice(0, 8).map((s, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: s.color, display: 'inline-block' }} />
              <span style={{ flex: 1, color: 'var(--muted)' }}>{s.name}</span>
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(s.values[hover] || 0)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface Line { name: string; color: string; values: (number | null)[]; }

/** Multi-line chart over evenly-spaced buckets. Values are fractions shown as %; the y-axis is
    0..100% by default but auto-scales past it (nice ceiling) when a series exceeds 1 — e.g. a
    pool line that sums utilization across accounts. */
export function LineChart({ labels, lines, height = 170 }: { labels: string[]; lines: Line[]; height?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const { ref, w } = useMeasuredWidth();
  const W = w, H = height;
  const n = labels.length;
  // top of the axis: 100% until some series crosses it, then round up to a nice ceiling.
  const dataMax = Math.max(0, ...lines.flatMap((l) => l.values).filter((v): v is number => v != null));
  const top = dataMax > 1 ? niceCeil(dataMax) : 1;
  // gridlines span the whole axis, so a pool line past 100% still has ticks to read against
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const padL = axisPadLeft(ticks.map(pct)), padR = 10, padT = 10, padB = 22;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const x = (i: number) => padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const y = (v: number) => padT + plotH - (Math.max(0, Math.min(top, v)) / top) * plotH;
  const everyN = Math.max(1, Math.ceil(n / Math.max(4, Math.floor(plotW / 46))));

  function path(vals: (number | null)[]): string {
    let d = ''; let pen = false;
    vals.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)} `; pen = true;
    });
    return d;
  }

  return (
    <div ref={ref} style={{ position: 'relative', width: '100%' }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: 'block' }}
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGElement).getBoundingClientRect();
          const px = ((e.clientX - r.left) / r.width) * W;
          const i = Math.round(((px - padL) / plotW) * (n - 1));
          setHover(i >= 0 && i < n ? i : null);
        }}
        onMouseLeave={() => setHover(null)}>
        {ticks.map((f, g) => (
          <g key={g}>
            <line x1={padL} x2={W - padR} y1={y(f)} y2={y(f)} stroke="var(--border)" strokeWidth={1} />
            <text x={padL - 6} y={y(f) + 3} textAnchor="end" fontSize={10} fill="var(--faint)">{pct(f)}</text>
          </g>
        ))}
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={padT} y2={padT + plotH} stroke="var(--border-2)" strokeWidth={1} />}
        {lines.map((l, li) => (
          <path key={li} d={path(l.values)} fill="none" stroke={l.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {labels.map((lb, i) => (i % everyN === 0) && (
          <text key={i} x={x(i)} y={H - 6} textAnchor="middle" fontSize={9} fill="var(--faint)">{lb.slice(0, 5)}</text>
        ))}
      </svg>
      {hover != null && (
        <div role="tooltip" style={{ position: 'absolute', top: 4, right: 10, background: 'var(--panel-2)', border: '1px solid var(--border-2)', borderRadius: 8, padding: '8px 10px', fontSize: 12, pointerEvents: 'none', minWidth: 120, boxShadow: 'var(--shadow)' }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>{labels[hover]}</div>
          {tooltipRows(lines, hover, true).map((l, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: l.color, display: 'inline-block' }} />
              <span style={{ flex: 1, color: 'var(--muted)' }}>{l.name}</span>
              <span>{l.values[hover] == null ? '—' : `${Math.round((l.values[hover] as number) * 100)}%`}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / pow;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nice * pow;
}
