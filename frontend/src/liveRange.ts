// Sub-day "live" chart ranges: the last hour in 5-minute buckets, six hours in 30-minute ones,
// a day hourly. The server builds the grid (`range=` on the series endpoints); this module holds
// the range catalogue, the refresh hook and the bucket-label formatting.
import { useLiveRefetch } from './live';
import { t } from './i18n';

export type LiveRange = '1h' | '6h' | '24h';

export const LIVE_RANGES: { value: LiveRange; label: string }[] = [
  { value: '1h', label: '1h' }, { value: '6h', label: '6h' }, { value: '24h', label: '1d' },
];

/** How often a live range re-fetches while the socket is down (pushes drive it otherwise). */
export const LIVE_REFRESH_MS = 5000;

/**
 * Refetch a live range when new usage lands: on the socket's `usage` event, coalesced to ~1s, or
 * every `ms` while the socket is down. Hidden tabs neither listen nor poll, and a tab coming back
 * into view refreshes at once. The one place live charts get fresh data from.
 */
export function useLiveRefresh(enabled: boolean, ms: number, fn: () => void) {
  useLiveRefetch('usage', fn, { enabled, fallbackMs: ms });
}

/** "5 min" / "30 min" / "hour" / "day" — the unit in a chart title like "Spend per 5 min". */
export function bucketUnit(bucketSeconds?: number | null): string {
  if (!bucketSeconds) return t('day');
  if (bucketSeconds % 3600 === 0) return bucketSeconds === 3600 ? t('hour') : t('{n} h', { n: bucketSeconds / 3600 });
  return t('{n} min', { n: Math.round(bucketSeconds / 60) });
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
