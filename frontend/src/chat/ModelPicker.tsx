import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChatEffort, ChatModelDto, getChatEffort, setChatEffort } from '../api';
import { Icon } from '../ui';
import { t } from '../i18n';
import './modelpick.css';

/**
 * Model picker for the composer: a small trigger beside Send, opening a menu upward (a bottom
 * sheet on phones).
 *
 * The menu leads with the newest model of each family — Opus, Fable, Sonnet, Haiku — which is
 * what nearly every turn picks from; the full catalogue is one tap further. Effort sits in the
 * same menu because it is a property of the model choice: Haiku has none, and a deep effort on
 * a fast model is the usual way to trade one for the other.
 *
 * A native `<select>` would be one line, but it can't show the per-model note and on iOS it hands
 * the choice to a full-screen wheel. This is a plain button + popover, dismissed by click-outside
 * or Escape.
 */

const FAMILIES = ['opus', 'fable', 'sonnet', 'haiku'] as const;

/** `claude-opus-5-5` → { family: 'opus', version: 505 }; dated ids sort after their alias. */
export function familyOf(id: string): { family: string; version: number } | null {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-|$)/.exec(id.toLowerCase());
  return m ? { family: m[1], version: Number(m[2]) * 100 + Number(m[3] ?? 0) } : null;
}

/** The newest model of each family, in family order, and everything else. */
export function splitModels(models: ChatModelDto[]): { top: ChatModelDto[]; rest: ChatModelDto[] } {
  const top: ChatModelDto[] = [];
  for (const fam of FAMILIES) {
    const best = models
      .map((m) => ({ m, f: familyOf(m.id) }))
      .filter((x) => x.f?.family === fam)
      // newest version first; between an alias and its dated snapshot, the shorter id
      .sort((a, b) => b.f!.version - a.f!.version || a.m.id.length - b.m.id.length)[0];
    if (best) top.push(best.m);
  }
  const ids = new Set(top.map((m) => m.id));
  return { top, rest: models.filter((m) => !ids.has(m.id)) };
}

/** Haiku and pre-4.5 models take no effort setting; the server leaves it out for them anyway. */
export const takesEffort = (id: string): boolean => {
  const f = familyOf(id);
  return !!f && f.family !== 'haiku' && f.version >= 405;
};

const EFFORTS: { value: ChatEffort; label: string; hint: string }[] = [
  { value: '', label: 'Auto', hint: "The model's default" },
  { value: 'low', label: 'Low', hint: 'Fastest and cheapest' },
  { value: 'medium', label: 'Medium', hint: 'Balanced' },
  { value: 'high', label: 'High', hint: 'Thinks more' },
  { value: 'xhigh', label: 'XHigh', hint: 'For hard problems' },
  { value: 'max', label: 'Max', hint: 'Deepest, slowest' },
];

export function ModelPicker({ models, value, onChange, disabled }: {
  models: ChatModelDto[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [effort, setEffort] = useState<ChatEffort>(getChatEffort);
  const box = useRef<HTMLDivElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  // On a phone the menu is a bottom sheet portalled to <body>: inside the composer it would sit
  // in the composer's stacking context, under its own scrim and behind the input.
  const [sheet, setSheet] = useState(() => typeof matchMedia === 'function' && matchMedia('(max-width: 640px)').matches);
  const current = models.find((m) => m.id === value);
  const { top, rest } = splitModels(models);
  const effortOn = takesEffort(value);

  useEffect(() => {
    if (!open) return;
    // a model outside the top four is only visible with the full list open
    setMore(rest.some((m) => m.id === value));
    if (typeof matchMedia === 'function') setSheet(matchMedia('(max-width: 640px)').matches);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !menu.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function pickEffort(e: ChatEffort) { setEffort(e); setChatEffort(e); }

  const item = (m: ChatModelDto) => (
    <button
      key={m.id} type="button" role="option" aria-selected={m.id === value}
      className={'modelpick-item' + (m.id === value ? ' active' : '')}
      onClick={() => { onChange(m.id); setOpen(false); }}
    >
      <span className="n">{m.label}</span>
      {m.note && <span className="d">{m.note}</span>}
      {m.id === value && <span className="tick" aria-hidden><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg></span>}
    </button>
  );

  const name = current?.label ?? value;
  const wrap = (node: React.ReactNode) => (sheet ? createPortal(node, document.body) : node);
  const effortLabel = effortOn && effort ? t(EFFORTS.find((e) => e.value === effort)!.label) : null;

  return (
    <div className="modelpick" ref={box}>
      <button
        type="button" className={'modelpick-btn' + (open ? ' open' : '')} disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox" aria-expanded={open}
        aria-label={t('Model: {name}', { name })}
        title={t('Model: {name}', { name })}
      >
        <Icon name="model" size={15} />
        <span className="lbl">{name}</span>
        {effortLabel && <span className="eff">{effortLabel}</span>}
        <Icon name="chevron-down" size={13} />
      </button>

      {open && wrap(
        <>
          {sheet && <div className="modelpick-scrim" aria-hidden onClick={() => setOpen(false)} />}
          <div className={'modelpick-menu' + (sheet ? ' sheet' : '')} role="listbox" aria-label={t('Model')} ref={menu}>
            <div className="modelpick-head">{t('Model')}</div>
            {top.map(item)}
            {rest.length > 0 && (
              <button type="button" className="modelpick-more" aria-expanded={more} onClick={() => setMore((v) => !v)}>
                <span>{more ? t('Fewer models') : t('More models')}</span>
                <span className="cnt">{rest.length}</span>
                <span className="chev" aria-hidden><Icon name="chevron-down" size={14} /></span>
              </button>
            )}
            {more && <div className="modelpick-rest">{rest.map(item)}</div>}
            {models.length === 0 && <div className="modelpick-item empty">{t('No models available')}</div>}

            <div className="modelpick-effort">
              <div className="modelpick-head">
                {t('Effort')}
                {!effortOn && <span className="hint">{t('not supported by this model')}</span>}
              </div>
              <div className="effort-grid" role="radiogroup" aria-label={t('Effort')}>
                {EFFORTS.map((e) => (
                  <button key={e.value || 'auto'} type="button" role="radio" aria-checked={effort === e.value}
                    className={'effort-opt' + (effort === e.value ? ' on' : '')} disabled={!effortOn}
                    title={t(e.hint)} onClick={() => pickEffort(e.value)}>
                    {t(e.label)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
