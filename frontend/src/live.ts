// Sub-day "live" chart ranges: the last hour in 5-minute buckets, six hours in 30-minute ones,
// a day hourly. The server builds the grid (`range=` on the series endpoints); this module holds
// the range catalogue, the refresh hook and the bucket-label formatting.
import { useEffect, useRef } from 'react';

export type LiveRange = '1h' | '6h' | '24h';

export const LIVE_RANGES: { value: LiveRange; label: string }[] = [
  { value: '1h', label: '1h' }, { value: '6h', label: '6h' }, { value: '24h', label: '1d' },
];

/** How often a live range re-fetches while the tab is visible. */
export const LIVE_REFRESH_MS = 5000;

/**
 * Run `fn` every `ms` while `enabled` and the tab is visible; a tab coming back into view
 * refreshes at once instead of waiting out the interval. The one place live charts get fresh data
 * from — swapping polling for server pushes means replacing this hook's body, not its callers.
 */
export function useLiveRefresh(enabled: boolean, ms: number, fn: () => void) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => { if (timer == null) timer = setInterval(() => fnRef.current(), ms); };
    const stop = () => { if (timer != null) { clearInterval(timer); timer = null; } };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else { fnRef.current(); start(); }
    };
    if (document.visibilityState !== 'hidden') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => { stop(); document.removeEventListener('visibilitychange', onVisibility); };
  }, [enabled, ms]);
}

/** "5 min" / "30 min" / "hour" / "day" — the unit in a chart title like "Spend per 5 min". */
export function bucketUnit(bucketSeconds?: number | null): string {
  if (!bucketSeconds) return 'day';
  if (bucketSeconds % 3600 === 0) return bucketSeconds === 3600 ? 'hour' : `${bucketSeconds / 3600} h`;
  return `${Math.round(bucketSeconds / 60)} min`;
}

const hhmm = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Axis label for a bucket start (ISO instant), on the viewer's clock. */
export function fmtBucketTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : hhmm(d);
}

/** Tooltip label: the bucket's span on the viewer's clock, dated when it isn't today. */
export function fmtBucketSpan(iso: string, bucketSeconds: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const end = new Date(d.getTime() + bucketSeconds * 1000);
  const today = new Date().toDateString() === d.toDateString();
  const day = today ? '' : `${d.toLocaleDateString([], { day: '2-digit', month: 'short' })} `;
  return `${day}${hhmm(d)} – ${hhmm(end)}`;
}
