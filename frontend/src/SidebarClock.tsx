import { useEffect, useState } from 'react';

/*
 * Two clocks, because the app runs on two: daily USD limits reset at 00:00 UTC, while every chart
 * and "today" card slices days on the viewer's own zone. Seeing both makes "why did my limit just
 * reset at 3am?" answer itself.
 */

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(timeZone: string | undefined, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = (timeZone ?? '') + JSON.stringify(opts);
  let f = fmtCache.get(key);
  if (!f) { f = new Intl.DateTimeFormat('en-GB', { ...opts, timeZone }); fmtCache.set(key, f); }
  return f;
}

const HMS: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' };

export interface ClockParts {
  local: string; // HH:MM:SS in the viewer's zone
  localShort: string; // HH:MM
  abbr: string; // e.g. CET, GMT+9
  iana: string; // e.g. Europe/Berlin
  utc: string; // HH:MM:SS in UTC
  isUtc: boolean; // the viewer's zone is UTC itself — one row is enough
}

/** Pure: everything the clock shows for [now]. [timeZone] defaults to the browser's own. */
export function clockParts(now: Date, timeZone?: string): ClockParts {
  const iana = timeZone ?? (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
  })();
  const local = fmt(iana, HMS).format(now);
  const abbr = fmt(iana, { timeZoneName: 'short' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value ?? iana;
  const utc = fmt('UTC', HMS).format(now);
  const offsetZero = local === utc;
  return { local, localShort: local.slice(0, 5), abbr, iana, utc, isUtc: iana === 'UTC' || iana === 'Etc/UTC' || (offsetZero && /^(UTC|GMT)$/.test(abbr)) };
}

/**
 * Ticks once a second, aligned to the wall clock's second boundary so the digits change together
 * with the system clock. Only this component re-renders.
 */
export function SidebarClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined;
    const align = setTimeout(() => {
      setNow(new Date());
      interval = setInterval(() => setNow(new Date()), 1000);
    }, 1000 - (Date.now() % 1000) + 5);
    return () => { clearTimeout(align); if (interval) clearInterval(interval); };
  }, []);

  const c = clockParts(now);
  return (
    <div className="sidebar-clock" title="Daily spend limits reset at 00:00 UTC; charts and “today” use your local day">
      <div className="clk-full">
        <div className="clk-row">
          <span className="clk-time">{c.local}</span>
          <span className="clk-zone">{c.abbr}</span>
        </div>
        {c.iana !== c.abbr && <div className="clk-iana">{c.iana}</div>}
        {!c.isUtc && (
          <div className="clk-row clk-utc">
            <span className="clk-time">{c.utc}</span>
            <span className="clk-zone">UTC</span>
          </div>
        )}
      </div>
      <div className="clk-compact" aria-hidden="true">{c.localShort}</div>
    </div>
  );
}
