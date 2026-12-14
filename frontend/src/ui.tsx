import { Fragment, ReactNode, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChartMode } from './Chart';
import { fmtUsd } from './api';
import { Lang, setLang, t, useLang } from './i18n';

/**
 * [t] for a sentence with markup inside: `tNode('Run {cmd}.', { cmd: <span className="mono">x</span> })`.
 * The whole sentence stays one key, so a translation can move the pieces around.
 */
export function tNode(s: string, vars: Record<string, ReactNode>): ReactNode {
  const parts = t(s).split(/(\{\w+\})/);
  return <>{parts.map((p, i) => {
    const m = /^\{(\w+)\}$/.exec(p);
    return m && m[1] in vars ? <Fragment key={i}>{vars[m[1]]}</Fragment> : p;
  })}</>;
}

/* ---------------------------------------------------------------- icons
   Small inline SVG set (Lucide-style, currentColor). No icon dependency. */
const ICON_PATHS: Record<string, ReactNode> = {
  dashboard: (<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /></>),
  accounts: (<><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M6.5 7.5h.01M6.5 16.5h.01" /></>),
  mystats: (<><circle cx="12" cy="8" r="4" /><path d="M4 20c0-4 4-6 8-6s8 2 8 6" /></>),
  stats: (<><path d="M4 20V10" /><path d="M10 20V4" /><path d="M16 20v-7" /><path d="M3 20h18" /></>),
  tokens: (<><circle cx="8" cy="15" r="4" /><path d="M10.8 12.2 20 3" /><path d="m17 6 2 2" /><path d="m14.5 8.5 2 2" /></>),
  routing: (<><circle cx="6" cy="6" r="2.4" /><circle cx="6" cy="18" r="2.4" /><circle cx="18" cy="12" r="2.4" /><path d="M6 8.4v7.2" /><path d="M8.4 6H12a3 3 0 0 1 3 3v1" /><path d="M8.4 18H12a3 3 0 0 0 3-3v-1" /></>),
  pricing: (<><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0l-7-7A2 2 0 0 1 3 12V4a1 1 0 0 1 1-1h8a2 2 0 0 1 1.4.6l7.2 7.2a2 2 0 0 1 0 2.6z" /><path d="M7.5 7.5h.01" /></>),
  users: (<><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c0-3.6 3-5.2 6.5-5.2s6.5 1.6 6.5 5.2" /><path d="M16 5.2a3.5 3.5 0 0 1 0 6.6" /><path d="M17.5 15c2.4.5 4 2 4 5" /></>),
  menu: (<path d="M4 6.5h16M4 12h16M4 17.5h16" />),
  collapse: (<><path d="M11 6l-6 6 6 6" /><path d="M18 6l-6 6 6 6" /></>),
  expand: (<><path d="M13 6l6 6-6 6" /><path d="M6 6l6 6-6 6" /></>),
  'chevron-down': (<path d="M6 9l6 6 6-6" />),
  sun: (<><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" /></>),
  moon: (<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" />),
  auto: (<><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></>),
  logout: (<><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" /><path d="M10 17l5-5-5-5" /><path d="M15 12H3" /></>),
  settings: (<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></>),
  sparkle: (<path d="M12 3l1.9 5.6a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3z" />),
  bars: (<><rect x="4" y="12" width="4" height="8" rx="1" /><rect x="10" y="7" width="4" height="13" rx="1" /><rect x="16" y="14" width="4" height="6" rx="1" /></>),
  // ---- chat ----
  // Drawn on one grid: 2.5px safe margin, 2.5 corner radii, bubbles share one silhouette (chat,
  // ask) so the family reads as a set at 14–17px.
  chat: (<path d="M5 4.5h14A2.5 2.5 0 0 1 21.5 7v8.5A2.5 2.5 0 0 1 19 18h-7.5L7 21.5V18H5a2.5 2.5 0 0 1-2.5-2.5V7A2.5 2.5 0 0 1 5 4.5z" />),
  plus: (<path d="M12 5v14M5 12h14" />),
  'new-chat': (<><path d="M12 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V12" /><path d="M18.3 3.7a2.1 2.1 0 0 1 3 3L13 15l-4 1 1-4z" /></>),
  search: (<><circle cx="10.5" cy="10.5" r="6.5" /><path d="m20 20-4.9-4.9" /></>),
  send: (<><path d="M12 19.5v-15" /><path d="m5.5 11 6.5-6.5 6.5 6.5" /></>),
  stop: (<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" />),
  clip: (<path d="m20.5 11.2-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9" />),
  globe: (<><circle cx="12" cy="12" r="9" /><path d="M3.5 9h17M3.5 15h17" /><path d="M12 3c-2.4 2.6-3.6 5.6-3.6 9s1.2 6.4 3.6 9c2.4-2.6 3.6-5.6 3.6-9S14.4 5.6 12 3z" /></>),
  // "think": a lit bulb reads at 14px where a drawn brain turns into a scribble
  brain: (<><path d="M9.5 17.5h5" /><path d="M10.5 21h3" /><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.1v1.6h5v-1.6c0-.8.4-1.6 1.1-2.1A6 6 0 0 0 12 3z" /><path d="M12 7.5a2.5 2.5 0 0 1 2.5 2.5" /></>),
  ghost: (<><path d="M12 3a7 7 0 0 0-7 7v10.5l2.3-1.6 2.4 1.6 2.3-1.6 2.3 1.6 2.4-1.6 2.3 1.6V10a7 7 0 0 0-7-7z" /><path d="M9.5 10.5h.01M14.5 10.5h.01" /></>),
  memory: (<><rect x="5" y="5" width="14" height="14" rx="3" /><rect x="9" y="9" width="6" height="6" rx="1" /><path d="M9 2.5V5M15 2.5V5M9 19v2.5M15 19v2.5M2.5 9H5M2.5 15H5M19 9h2.5M19 15h2.5" /></>),
  import: (<><path d="M12 3.5v11" /><path d="m7.5 10 4.5 4.5 4.5-4.5" /><path d="M4 15.5v3A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-3" /></>),
  copy: (<><rect x="8.5" y="8.5" width="12" height="12" rx="2.5" /><path d="M15.5 8.5V6A2.5 2.5 0 0 0 13 3.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5h2.5" /></>),
  edit: (<><path d="M16.3 3.7a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z" /><path d="m14.5 5.5 3 3" /></>),
  retry: (<><path d="M20 12a8 8 0 1 1-2.3-5.7" /><path d="M20 4v4.5h-4.5" /></>),
  trash: (<><path d="M4 6.5h16" /><path d="M9.5 6.5V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v1.5" /><path d="m6 6.5.9 12.2A2.5 2.5 0 0 0 9.4 21h5.2a2.5 2.5 0 0 0 2.5-2.3L18 6.5" /><path d="M10 11v5.5M14 11v5.5" /></>),
  pin: (<><path d="M8.5 3.5h7" /><path d="M10 3.5v6l-3.5 3.3V15h11v-2.2L14 9.5v-6" /><path d="M12 15v6" /></>),
  archive: (<><rect x="3" y="4" width="18" height="5" rx="1.5" /><path d="M5 9v9.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V9" /><path d="M10 13h4" /></>),
  continue: (<><path d="M14 4h3.5A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5H14" /><path d="M4 12h11" /><path d="m11 8 4 4-4 4" /></>),
  check: (<path d="m5 12.5 4.5 4.5L19 7.5" />),
  close: (<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />),
  file: (<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></>),
  pdf: (<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M8.5 16v-3h1.2a1.1 1.1 0 0 1 0 2.2H8.5" /></>),
  sidebar: (<><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M9.5 4v16" /><path d="M5.5 8h1.5M5.5 11h1.5" /></>),
  warn: (<><path d="M12 4 2.5 20h19z" /><path d="M12 10v4M12 17.5h.01" /></>),
  dots: (<><circle cx="5.5" cy="12" r="1.6" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" /><circle cx="18.5" cy="12" r="1.6" fill="currentColor" stroke="none" /></>),
  rewind: (<><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></>),
  ask: (<><path d="M5 4.5h14A2.5 2.5 0 0 1 21.5 7v8.5A2.5 2.5 0 0 1 19 18h-7.5L7 21.5V18H5a2.5 2.5 0 0 1-2.5-2.5V7A2.5 2.5 0 0 1 5 4.5z" /><path d="M9.8 9.3a2.3 2.3 0 0 1 4.4.9c0 1.5-2.2 1.8-2.2 3" /><path d="M12 15.6h.01" /></>),
  model: (<><path d="M10 3.5 11.6 8a2 2 0 0 0 1.2 1.2l4.7 1.8-4.7 1.7a2 2 0 0 0-1.2 1.2L10 18.5l-1.6-4.6a2 2 0 0 0-1.2-1.2L2.5 11l4.7-1.8A2 2 0 0 0 8.4 8z" /><path d="M18.5 3v4M16.5 5h4" /><path d="M19 16.5v4M17 18.5h4" /></>),
  eye: (<><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>),
  area: (<><path d="M3 16c3 0 3-6 6-6s4 4 6 4 3-5 6-5" /><path d="M3 20h18" /></>),
  lines: (<><path d="M3 17l5-6 4 3 5-8 4 4" /><path d="M3 12l5 3 4-5 5 4 4-2" /></>),
};

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON_PATHS[name] ?? null}
    </svg>
  );
}

export function IconButton({ icon, onClick, label, className = '' }: {
  icon: string; onClick: () => void; label: string; className?: string;
}) {
  return (
    <button type="button" className={`iconbtn ${className}`} onClick={onClick} aria-label={label} title={label}>
      <Icon name={icon} />
    </button>
  );
}

/* ---------------------------------------------------------------- select */
export interface Opt { value: string; label: string; }
export function Select({ value, options, onChange, minWidth, ariaLabel }: {
  value: string; options: Opt[]; onChange: (v: string) => void; minWidth?: number; ariaLabel?: string;
}) {
  return (
    <span className="uiselect">
      <select aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)}
        style={minWidth ? { minWidth } : undefined}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <span className="chev"><Icon name="chevron-down" /></span>
    </span>
  );
}

/* ---------------------------------------------------------------- number input
   Spinner-free numeric field. Commits on blur/Enter: empty or (unless allowNegative)
   negative values snap to `min` (0 by default), and the value is clamped to [min, max]. */
export function NumberInput({ value, onChange, min = 0, max, step, allowNegative = false, placeholder, className = '', mono = false }: {
  value: number; onChange: (v: number) => void;
  min?: number | null; max?: number | null; step?: number; allowNegative?: boolean;
  placeholder?: string; className?: string; mono?: boolean;
}) {
  const [text, setText] = useState(() => String(value));
  // reflect external value changes (only fires when `value` itself changes, so it never
  // clobbers an in-progress edit triggered by unrelated re-renders)
  useEffect(() => { setText(String(value)); }, [value]);

  function commit() {
    let n = text.trim() === '' ? NaN : Number(text);
    if (!isFinite(n)) n = 0;
    if (!allowNegative && n < 0) n = 0;
    if (min != null && n < min) n = min;
    if (max != null && n > max) n = max;
    onChange(n);
    setText(String(n));
  }
  return (
    <input
      type="text" inputMode="decimal" step={step}
      className={`num-input${mono ? ' mono' : ''} ${className}`.trim()}
      value={text} placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
    />
  );
}

/* ---------------------------------------------------------------- segmented */
export function Segmented<T extends string | number>({ value, options, onChange, className = '', disabled = false }: {
  value: T; options: { value: T; label: ReactNode; title?: string }[]; onChange: (v: T) => void; className?: string; disabled?: boolean;
}) {
  return (
    <div className={`segmented ${className}` + (disabled ? ' disabled' : '')} role="group">
      {options.map((o) => (
        <button key={String(o.value)} type="button" disabled={disabled}
          className={'seg' + (o.value === value ? ' active' : '')}
          aria-pressed={o.value === value} title={o.title} aria-label={o.title}
          onClick={() => { if (!disabled) onChange(o.value); }}>{o.label}</button>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------- theme */
export type ThemeMode = 'auto' | 'light' | 'dark';
const THEME_KEY = 'cp-theme';

function applyTheme(m: ThemeMode) {
  const el = document.documentElement;
  if (m === 'auto') el.removeAttribute('data-theme');
  else el.setAttribute('data-theme', m);
}
export function getStoredTheme(): ThemeMode {
  const v = (typeof localStorage !== 'undefined' && localStorage.getItem(THEME_KEY)) as ThemeMode | null;
  return v === 'light' || v === 'dark' ? v : 'auto';
}
/** Apply the persisted theme once at startup (call before render to avoid a flash). */
export function initTheme() { applyTheme(getStoredTheme()); }

export function ThemeToggle() {
  const [mode, setMode] = useState<ThemeMode>(getStoredTheme);
  function set(m: ThemeMode) { setMode(m); try { localStorage.setItem(THEME_KEY, m); } catch { /* ignore */ } applyTheme(m); }
  return (
    <Segmented<ThemeMode> className="theme" value={mode} onChange={set} options={[
      { value: 'auto', title: t('Auto'), label: <><Icon name="auto" size={15} /><span>{t('Auto')}</span></> },
      { value: 'light', title: t('Light'), label: <><Icon name="sun" size={15} /><span>{t('Light')}</span></> },
      { value: 'dark', title: t('Dark'), label: <><Icon name="moon" size={15} /><span>{t('Dark')}</span></> },
    ]} />
  );
}

/** English / Русский, persisted like the theme; switching re-renders the whole app. */
export function LangToggle() {
  const lang = useLang();
  return (
    <Segmented<Lang> className="theme lang" value={lang} onChange={setLang} options={[
      { value: 'en', title: 'English', label: <><span>English</span><b className="lang-short">EN</b></> },
      { value: 'ru', title: 'Русский', label: <><span>Русский</span><b className="lang-short">RU</b></> },
    ]} />
  );
}

/* ---------------------------------------------------------------- chart mode
   Bars vs smooth stacked area vs unstacked lines for the Spend/Tokens charts — a display preference, so it
   sticks across reloads like the theme choice. */
const CHART_MODE_KEY = 'cp-chart-mode';
export function getStoredChartMode(): ChartMode {
  try { const v = localStorage.getItem(CHART_MODE_KEY); if (v === 'bars' || v === 'area' || v === 'lines') return v; } catch { /* ignore */ }
  return 'bars';
}
export function useChartMode(): [ChartMode, (m: ChartMode) => void] {
  const [mode, setMode] = useState<ChartMode>(getStoredChartMode);
  const set = (m: ChartMode) => { setMode(m); try { localStorage.setItem(CHART_MODE_KEY, m); } catch { /* ignore */ } };
  return [mode, set];
}

/* ---------------------------------------------------------------- existing primitives */
export function Check({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="box">
        <svg viewBox="0 0 24 24" fill="none" stroke="var(--on-accent)" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      </span>
      {label != null && <span>{label}</span>}
    </label>
  );
}

export function Switch({ checked, onChange, label, disabled }: {
  checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean;
}) {
  return (
    <label className={'switch' + (disabled ? ' disabled' : '')}>
      <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled}
        onChange={(e) => onChange(e.target.checked)} />
      <span className="track" />
    </label>
  );
}

/**
 * A dialog, rendered into `document.body` through a portal.
 *
 * The portal is load-bearing, not tidiness: the chat page nests its dialogs inside a column that
 * clips its own overflow and stacks a drawer, a scrim and a sticky header on top of each other.
 * Left in place, a dialog opened from there ends up under that furniture — visible but unclickable.
 * Rendering at the document root puts every dialog in the same, predictable stacking context.
 */
export function Modal({ title, onClose, children, footer, width, className }: {
  title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number;
  /** extra class on the dialog box, e.g. `chat-sheet` for the full-screen phone variant */
  className?: string;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // A dialog is modal: the page behind it must not scroll away under the user's finger.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  return createPortal(
    <div className="overlay" onMouseDown={onClose}>
      <div className={'modal' + (className ? ` ${className}` : '')} style={width ? { width } : undefined} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="x" onClick={onClose} aria-label={t('Close')}>×</button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** True while the viewport matches [query]; follows rotation and window resizes. */
function useMedia(query: string): boolean {
  const get = () => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches;
  const [match, setMatch] = useState(get);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, [query]);
  return match;
}

/**
 * A menu anchored to the element that opened it, rendered at the document root. Same reason as
 * [Modal] — plus the chat list scrolls, and an in-flow menu would be clipped by it.
 *
 * On a phone the same menu becomes a bottom sheet: a popover pinned to a 38px trigger leaves
 * rows too small for a thumb and half off-screen near the edges, while a sheet puts every item
 * in reach at full width. [title] heads the sheet (the popover doesn't need one — it sits right
 * next to what opened it).
 */
export function AnchoredMenu({ anchor, onClose, children, align = 'right', title }: {
  anchor: HTMLElement | null; onClose: () => void; children: ReactNode; align?: 'left' | 'right'; title?: string;
}) {
  const sheet = useMedia('(max-width: 640px)');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    // Any scroll moves the anchor out from under the popover; closing beats chasing it. A sheet
    // isn't tied to its anchor — and iOS fires resize whenever the toolbar slides — so it stays.
    if (!sheet) {
      window.addEventListener('scroll', onClose, true);
      window.addEventListener('resize', onClose);
    }
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose, sheet]);

  if (!anchor) return null;

  if (sheet) {
    return createPortal(
      <>
        <div className="sheet-scrim" onClick={onClose} />
        <div className="row-menu sheet" role="menu" aria-label={title}>
          <div className="sheet-grip" aria-hidden="true" />
          {title && <div className="sheet-title">{title}</div>}
          {children}
        </div>
      </>,
      document.body,
    );
  }

  const r = anchor.getBoundingClientRect();
  const style: React.CSSProperties = align === 'right'
    ? { top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) }
    : { top: r.bottom + 6, left: Math.max(8, r.left) };

  return createPortal(
    <>
      <div className="menu-backdrop" onMouseDown={onClose} />
      <div className="row-menu floating" style={style} role="menu" onMouseDown={(e) => e.stopPropagation()}>
        {children}
      </div>
    </>,
    document.body,
  );
}

/** One row of an [AnchoredMenu]: icon + label, the same shape in the popover and the sheet. */
export function MenuItem({ icon, children, onClick, danger, disabled, className = '' }: {
  icon?: string; children: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean; className?: string;
}) {
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={onClick}
      className={`menu-item${danger ? ' danger' : ''}${className ? ` ${className}` : ''}`}>
      {icon ? <Icon name={icon} size={16} /> : <span className="menu-ico-gap" />}
      <span className="menu-lbl">{children}</span>
    </button>
  );
}

export function MenuSep({ className = '' }: { className?: string }) {
  return <div className={`menu-sep${className ? ` ${className}` : ''}`} role="separator" />;
}

export function Copy({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
    }
    setDone(true); setTimeout(() => setDone(false), 1400);
  }
  return <button className="ghost sm copybtn" onClick={copy}>{done ? t('✓ Copied') : label ?? t('Copy')}</button>;
}

export function CodeBlock({ text }: { text: string }) {
  return (
    <div className="codeblock">
      {text}
      <Copy text={text} />
    </div>
  );
}

/* ---------------------------------------------------------------- OS icons
   Filled brand glyphs (fill=currentColor) — logos read cleaner filled than the
   stroke-based Icon set, so they get their own component. */
const OS_ICON: Record<string, ReactNode> = {
  windows: (<><rect x="3" y="4" width="8" height="8" rx="0.5" /><rect x="13" y="4" width="8" height="8" rx="0.5" /><rect x="3" y="14" width="8" height="8" rx="0.5" /><rect x="13" y="14" width="8" height="8" rx="0.5" /></>),
  mac: (<path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />),
  linux: (<>
    <ellipse cx="9.4" cy="20.4" rx="1.8" ry="0.85" />
    <ellipse cx="14.6" cy="20.4" rx="1.8" ry="0.85" />
    <path fillRule="evenodd" clipRule="evenodd" d="M12 3C9 3 7.5 5.2 7.5 7.6c0 1.2.3 2 .3 2.8 0 1.6-1.8 3.1-1.8 6 0 2.5 2.4 4.1 6 4.1s6-1.6 6-4.1c0-2.9-1.8-4.4-1.8-6 0-.8.3-1.6.3-2.8C16.5 5.2 15 3 12 3zm-1.4 3.8a.85.9 0 1 1 0 1.8.85.9 0 0 1 0-1.8zm2.8 0a.85.9 0 1 1 0 1.8.85.9 0 0 1 0-1.8zM12 8.2l1 1-1 1-1-1 1-1z" />
  </>),
};

export function OsIcon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {OS_ICON[name] ?? null}
    </svg>
  );
}

/* ---------------------------------------------------------------- connect scripts
   OS-aware setup snippets for Claude Code. Auto-detects the current OS for the
   default tab; the choice is manual + remembered. `token` may be a real cxp_...
   or a placeholder; `wrapper` adds the persistent claude-proxy install. */
export type Os = 'mac' | 'linux' | 'windows';
export type WinShell = 'powershell' | 'cmd';
const OS_KEY = 'cp-os';
const WINSHELL_KEY = 'cp-winshell';

export function detectOs(): Os {
  try {
    const uaData = (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData;
    const p = (uaData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
    if (/win/.test(p)) return 'windows';
    if (/mac|iphone|ipad|ipod/.test(p)) return 'mac';
    return 'linux';
  } catch { return 'linux'; }
}
function storedOs(): Os {
  try { const v = localStorage.getItem(OS_KEY); if (v === 'mac' || v === 'linux' || v === 'windows') return v; } catch { /* ignore */ }
  return detectOs();
}
function storedWinShell(): WinShell {
  try { const v = localStorage.getItem(WINSHELL_KEY); if (v === 'powershell' || v === 'cmd') return v; } catch { /* ignore */ }
  return 'powershell';
}

// The install scripts live on the service (/api/install.*) at the same origin as the gateway base.
const scriptOrigin = (base: string) => base.replace(/\/gateway\/?$/, '');
const unixQuick = (base: string, t: string) =>
  `curl -fsSL ${scriptOrigin(base)}/api/install.sh | bash -s -- ${t}`;
const psQuick = (base: string, t: string) =>
  `& ([scriptblock]::Create((irm ${scriptOrigin(base)}/api/install.ps1))) -Token ${t}`;
const unixEnvRun = (base: string, t: string) =>
  `export ANTHROPIC_BASE_URL=${base}\nexport ANTHROPIC_AUTH_TOKEN=${t}\nclaude`;
const unixWrapper = (base: string, t: string) =>
  `mkdir -p ~/.local/bin && cat > ~/.local/bin/claude-proxy <<'EOF'\n` +
  `#!/usr/bin/env bash\n` +
  `ANTHROPIC_BASE_URL="${base}" ANTHROPIC_AUTH_TOKEN="${t}" exec claude "$@"\n` +
  `EOF\n` +
  `chmod +x ~/.local/bin/claude-proxy\n` +
  // macOS (and some distros) don't ship ~/.local/bin on PATH — append it to the shell rc once
  `case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) rc=~/."$(basename "\${SHELL:-zsh}")"rc; ` +
  `echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$rc"; export PATH="$HOME/.local/bin:$PATH"; ` +
  `echo "Added ~/.local/bin to PATH in $rc";; esac\n` +
  `echo 'Installed. Run: claude-proxy [claude args]'`;
const psEnvRun = (base: string, t: string) =>
  `$env:ANTHROPIC_BASE_URL="${base}"\n$env:ANTHROPIC_AUTH_TOKEN="${t}"\nclaude`;
const psWrapper = (base: string, t: string) =>
  `if (!(Test-Path $PROFILE)) { New-Item -ItemType File -Path $PROFILE -Force | Out-Null }\n` +
  `Add-Content $PROFILE 'function claude-proxy { $env:ANTHROPIC_BASE_URL="${base}"; $env:ANTHROPIC_AUTH_TOKEN="${t}"; claude @args }'\n` +
  `. $PROFILE; Write-Host 'Installed. Run: claude-proxy [claude args]'`;
const cmdEnvRun = (base: string, t: string) =>
  `set ANTHROPIC_BASE_URL=${base}\nset ANTHROPIC_AUTH_TOKEN=${t}\nclaude`;

type ConnectMethod = 'quick' | 'env' | 'wrap';
const METHOD_KEY = 'cp-connect-method';
function storedMethod(): ConnectMethod {
  try { const v = localStorage.getItem(METHOD_KEY); if (v === 'quick' || v === 'env' || v === 'wrap') return v; } catch { /* ignore */ }
  return 'quick';
}

/** Remembers the picked OS across the pages that offer per-OS snippets. */
export function useStoredOs(): [Os, (v: Os) => void] {
  const [os, setOs] = useState<Os>(storedOs);
  return [os, (v: Os) => { setOs(v); try { localStorage.setItem(OS_KEY, v); } catch { /* ignore */ } }];
}

export function OsTabs({ value, onChange }: { value: Os; onChange: (v: Os) => void }) {
  return (
    <Segmented<Os> className="ostabs" value={value} onChange={onChange} options={[
      { value: 'windows', label: <><OsIcon name="windows" /><span>Windows</span></> },
      { value: 'mac', label: <><OsIcon name="mac" /><span>macOS</span></> },
      { value: 'linux', label: <><OsIcon name="linux" /><span>Linux</span></> },
    ]} />
  );
}

/**
 * One snippet at a time: OS, shell and method are tabs on a single row, so the card stays a few
 * lines tall instead of a column of three code blocks. `extra` sits at the end of that row.
 */
export function ConnectScripts({ base, token, wrapper = false, extra }: {
  base: string; token: string; wrapper?: boolean; extra?: ReactNode;
}) {
  const [os, pickOs] = useStoredOs();
  const [win, setWin] = useState<WinShell>(storedWinShell);
  const [method, setMethod] = useState<ConnectMethod>(storedMethod);
  const pickWin = (v: WinShell) => { setWin(v); try { localStorage.setItem(WINSHELL_KEY, v); } catch { /* ignore */ } };
  const pickMethod = (v: ConnectMethod) => { setMethod(v); try { localStorage.setItem(METHOD_KEY, v); } catch { /* ignore */ } };

  const cmd = os === 'windows' && win === 'cmd';
  // CMD has no persistent command or one-liner; without `wrapper` there is only the env snippet
  const methods: { value: ConnectMethod; label: string }[] = wrapper && !cmd
    ? [{ value: 'quick', label: t('Quick install') }, { value: 'env', label: t('Env vars') }, { value: 'wrap', label: t('Persistent command') }]
    : [{ value: 'env', label: t('Env vars') }];
  const m: ConnectMethod = methods.some((x) => x.value === method) ? method : 'env';

  let text: string;
  let hint: ReactNode;
  if (m === 'quick') {
    text = os === 'windows' ? psQuick(base, token) : unixQuick(base, token);
    hint = tNode('One line. Installs the {cmd} command.', { cmd: <span className="mono">claude-proxy</span> });
  } else if (m === 'wrap') {
    text = os === 'windows' ? psWrapper(base, token) : unixWrapper(base, token);
    hint = tNode('Paste once, then run {cmd}.', { cmd: <span className="mono">claude-proxy [args]</span> });
  } else {
    text = os === 'windows' ? (cmd ? cmdEnvRun(base, token) : psEnvRun(base, token)) : unixEnvRun(base, token);
    hint = cmd && wrapper
      ? tNode('Set the variables and run. The {cmd} command is on the PowerShell tab.', { cmd: <span className="mono">claude-proxy</span> })
      : t('Set the variables and run.');
  }

  return (
    <div className="connect">
      <div className="connect-tabs">
        <OsTabs value={os} onChange={pickOs} />
        {os === 'windows' && (
          <Segmented<WinShell> className="winshell" value={win} onChange={pickWin} options={[
            { value: 'powershell', label: 'PowerShell' },
            { value: 'cmd', label: 'CMD' },
          ]} />
        )}
        {methods.length > 1 && <Segmented<ConnectMethod> className="methodtabs" value={m} onChange={pickMethod} options={methods} />}
        {extra && <span className="connect-extra">{extra}</span>}
      </div>
      <p className="hint connect-hint">{hint}</p>
      <CodeBlock text={text} />
    </div>
  );
}

/* ---------------------------------------------------------------- wizard
   Long forms (add an account, edit settings) as steps: one concern per screen, so the first-time
   path is "name and credential", then base URL, then proxy. "All settings" lays every step out on
   one page for whoever already knows what they want. Both modes share the same step contents and
   state, so switching mid-way loses nothing. */
export interface WizardStep {
  key: string;
  title: string;
  hint?: ReactNode;
  content: ReactNode;
  /** A reason the step can't be left yet; blocks Next/Finish. */
  invalid?: string | null;
  /** Hidden from the flow (e.g. a step that doesn't apply to the chosen type). */
  skip?: boolean;
}

export function Wizard({ steps, onFinish, finishLabel, busy, onCancel, initialMode = 'steps', togglePlacement = 'bottom', error, footStart }: {
  steps: WizardStep[]; onFinish: () => void; finishLabel?: string; busy?: boolean; onCancel?: () => void;
  /** Rendered first in the button row — a destructive action that belongs to the dialog, not to a step. */
  footStart?: ReactNode;
  /** Shown right above the buttons, outside the scrolling part, so it is never scrolled away. */
  error?: ReactNode;
  initialMode?: 'steps' | 'all';
  /** Where the Wizard / all-at-once switch sits: next to Back/Next in dialogs, on top for pages. */
  togglePlacement?: 'top' | 'bottom';
}) {
  const live = steps.filter((s) => !s.skip);
  const [mode, setMode] = useState<'steps' | 'all'>(initialMode);
  const [at, setAt] = useState(0);
  const idx = Math.min(at, live.length - 1);
  const cur = live[idx];
  const firstInvalid = live.find((s) => s.invalid);
  const last = idx === live.length - 1;
  const toggle = (
    <button type="button" className="ghost sm wizard-toggle" onClick={() => setMode(mode === 'steps' ? 'all' : 'steps')}
      title={mode === 'steps' ? t('Show all steps on one page') : t('One step at a time')}>
      {mode === 'steps' ? t('Configure all at once') : t('Wizard')}
    </button>
  );

  return (
    <div className="wizard">
      {(mode === 'steps' || togglePlacement === 'top') && (
        <div className="wizard-top">
          {mode === 'steps' ? (
            <ol className="wizard-steps">
              {live.map((s, i) => (
                <li key={s.key} className={i === idx ? 'cur' : i < idx ? 'done' : ''}>
                  <button type="button" className="link" disabled={i > idx && !!live.slice(idx, i).find((x) => x.invalid)} onClick={() => setAt(i)}>
                    <span className="num">{i < idx ? '✓' : i + 1}</span><span className="lbl">{s.title}</span>
                  </button>
                </li>
              ))}
            </ol>
          ) : <span className="hint">{t('All settings')}</span>}
          {togglePlacement === 'top' && toggle}
        </div>
      )}

      {mode === 'steps' ? (
        <section className="wizard-body" key={cur.key}>
          <h4>{cur.title}</h4>
          {cur.hint && <p className="hint">{cur.hint}</p>}
          {cur.content}
        </section>
      ) : (
        <div className="wizard-body all">
          {live.map((s) => (
            <section key={s.key} className="wizard-section">
              <h4>{s.title}</h4>
              {s.hint && <p className="hint">{s.hint}</p>}
              {s.content}
            </section>
          ))}
        </div>
      )}

      {error && <div className="err wizard-err" role="alert">{error}</div>}
      <div className="wizard-foot">
        {footStart}
        {onCancel && <button type="button" className="ghost" onClick={onCancel}>{t('Cancel')}</button>}
        {togglePlacement === 'bottom' && toggle}
        <span className="grow" />
        {mode === 'steps' && idx > 0 && <button type="button" className="ghost" onClick={() => setAt(idx - 1)}>{t('Back')}</button>}
        {mode === 'steps' && !last
          ? <button type="button" disabled={!!cur.invalid} title={cur.invalid ?? undefined} onClick={() => setAt(idx + 1)}>{t('Next')}</button>
          : <button type="button" disabled={busy || !!firstInvalid} title={firstInvalid?.invalid ?? undefined} onClick={onFinish}>{busy ? '…' : finishLabel ?? t('Finish')}</button>}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- big lists
   Tables that grow past a screen (accounts, users, tokens, prices) get a search box and paging
   instead of an endless scroll. Pure client-side: every list here is already loaded whole.
   Seven rows a page: a table that short fits a laptop screen under its page header, so the pager
   is always in view and nothing scrolls inside a scrolling page. */
export const PAGE = 7;

/** Compact timestamp for table cells: "Dec 14, 13:05", with the year only when it isn't this one. */
export function fmtDate(iso: string | number | Date): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...(sameYear ? {} : { year: 'numeric' }),
  });
}

export function usePaged<T>(items: T[], match: (item: T, q: string) => boolean, pageSize = PAGE) {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const query = q.trim().toLowerCase();
  const filtered = query ? items.filter((i) => match(i, query)) : items;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const p = Math.min(page, pages - 1);
  return {
    q, setQ: (v: string) => { setQ(v); setPage(0); },
    page: p, setPage, pages, total: items.length, matched: filtered.length,
    rows: filtered.slice(p * pageSize, (p + 1) * pageSize),
  };
}

export function ListSearch({ value, onChange, placeholder: ph, count }: {
  value: string; onChange: (v: string) => void; placeholder?: string; count?: ReactNode;
}) {
  const placeholder = ph ?? t('Search…');
  return (
    <div className="list-search">
      <Icon name="search" size={15} />
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
      {value && <button type="button" className="x" onClick={() => onChange('')} aria-label={t('Clear')}>×</button>}
      {count != null && <span className="hint">{count}</span>}
    </div>
  );
}

export function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (p: number) => void }) {
  if (pages <= 1) return null;
  return (
    <div className="pager">
      <button type="button" className="ghost sm" disabled={page === 0} onClick={() => onPage(page - 1)} aria-label={t('Previous page')}>‹</button>
      <span className="hint pager-pos">{page + 1} / {pages}</span>
      <button type="button" className="ghost sm" disabled={page >= pages - 1} onClick={() => onPage(page + 1)} aria-label={t('Next page')}>›</button>
    </div>
  );
}

/**
 * The all-sources daily limit under a per-source spend card. Shown only when one is set — it caps
 * proxy + routing + chat together, so a datapath's own limit can still have room while this is spent.
 */
export function TotalLimitNote({ used, limit }: { used?: number; limit?: number | null }) {
  if (limit == null) return null;
  const spent = used ?? 0;
  return (
    <p className="hint" style={{ margin: '8px 0 0' }} data-testid="total-limit">
      {t('Total today (all sources)')} <b style={{ color: spent >= limit ? 'var(--bad)' : 'var(--text)' }}>{fmtUsd(spent)}</b> / {fmtUsd(limit)}
    </p>
  );
}

/* ---------------------------------------------------------------- sortable tables
   Click a column header to sort by it; click again to flip, a third time to go back to the
   table's own order. Sort before paging (`usePaged(sort.rows, …)`) so page 1 is the real top. */
export type SortValue = string | number | boolean | null | undefined;
export type SortDir = 'asc' | 'desc';

export function useSort<T>(rows: T[], columns: Record<string, (row: T) => SortValue>,
  initial?: { key: string; dir: SortDir }) {
  const [state, setState] = useState<{ key: string; dir: SortDir } | null>(initial ?? null);
  const get = state ? columns[state.key] : undefined;
  const sorted = useMemo(() => {
    if (!state || !get) return rows;
    const sign = state.dir === 'asc' ? 1 : -1;
    // stable: equal keys keep the table's own order; empty values always sink to the bottom
    return rows.map((r, i) => ({ r, i, v: get(r) })).sort((a, b) => {
      const an = a.v == null || a.v === '', bn = b.v == null || b.v === '';
      if (an || bn) return an === bn ? a.i - b.i : an ? 1 : -1;
      const c = typeof a.v === 'string' && typeof b.v === 'string'
        ? a.v.localeCompare(b.v, undefined, { numeric: true, sensitivity: 'base' })
        : Number(a.v) - Number(b.v);
      return c !== 0 ? c * sign : a.i - b.i;
    }).map((x) => x.r);
  }, [rows, state, get]);
  const toggle = (key: string) => setState((s) => {
    // numbers read best biggest-first; text A→Z
    if (!s || s.key !== key) return { key, dir: 'desc' };
    if (s.dir === 'desc') return { key, dir: 'asc' };
    return initial && initial.key === key ? { key, dir: 'desc' } : null;
  });
  return { rows: sorted, key: state?.key ?? null, dir: state?.dir ?? null, toggle };
}

type SortState = { key: string | null; dir: SortDir | null; toggle: (k: string) => void };

/** The clickable label + arrow every sortable header is made of. */
export function SortButton({ k, sort, children, pressed }: {
  k: string; sort: SortState; children: ReactNode;
  /** outside a header cell (a toolbar) there is no aria-sort to carry the state: say it here */
  pressed?: boolean;
}) {
  const active = sort.key === k;
  return (
    <button type="button" className={'th-sort' + (active ? ' sorted' : '')} onClick={() => sort.toggle(k)}
      aria-pressed={pressed ? active : undefined}>
      {children}
      <span className="th-arrow" aria-hidden="true">{active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>
    </button>
  );
}

const ariaSort = (sort: SortState, k: string) =>
  sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';

/** A header cell that sorts its table. `sort` is what [useSort] returned. */
export function SortTh({ k, sort, children, className, title, style }: {
  k: string; sort: SortState; children: ReactNode; className?: string; title?: string; style?: React.CSSProperties;
}) {
  return (
    <th className={'sortable' + (sort.key === k ? ' sorted' : '') + (className ? ' ' + className : '')} style={style}
      aria-sort={ariaSort(sort, k)} title={title}>
      <SortButton k={k} sort={sort}>{children}</SortButton>
    </th>
  );
}

/** [SortTh] for a CSS-grid "table" (role="table" / "row"): the same button in a columnheader span. */
export function SortCell({ k, sort, children, className }: {
  k: string; sort: SortState; children: ReactNode; className?: string;
}) {
  return (
    <span role="columnheader" aria-sort={ariaSort(sort, k)}
      className={'sortable' + (sort.key === k ? ' sorted' : '') + (className ? ' ' + className : '')}>
      <SortButton k={k} sort={sort}>{children}</SortButton>
    </span>
  );
}
