import { useEffect, useState } from 'react';
import { RuntimeSettingDto, runtimeSettingsApi } from '../api';
import { NumberInput, Select, Switch, Wizard, WizardStep } from '../ui';
import { SkeletonLine } from '../Skeleton';
import { plural, t } from '../i18n';

/* Runtime settings: the service's operational knobs (background jobs, routing identity), each
   with its env value and an optional admin override that applies without a restart. Sections are
   wizard steps; the page opens in "all at once" mode since an admin usually comes here for one
   field, but the step-by-step walk works the same. */

const SOURCE_BADGE: Record<RuntimeSettingDto['source'], { cls: string; title: string }> = {
  override: { cls: 'accent', title: 'Set here, overrides the env var' },
  env: { cls: 'active', title: 'From the server environment (.env / compose)' },
  default: { cls: 'muted', title: 'Built-in default, no override or env var set' },
};

const SECTION_HINT: Record<string, string> = {
  'Limit probe': 'Background requests that keep 5h and weekly readings fresh.',
  'Model catalogue': 'Anthropic\'s /v1/models list for the routing gateways and the chat picker.',
  'Pricing sync': 'Base price layer. Overrides on Models & Pricing win.',
  'Routing & identity': 'Account selection and the identity sent upstream.',
  Housekeeping: 'Retention of internal state.',
};

function fmtBound(s: RuntimeSettingDto): string | null {
  if (s.min == null && s.max == null) return null;
  if (s.min != null && s.max != null) return `${s.min} – ${s.max}`;
  return s.min != null ? `≥ ${s.min}` : `≤ ${s.max}`;
}

function invalidReason(s: RuntimeSettingDto, v: string): string | null {
  if (s.type === 'string') return v.trim() ? null : t("{key} can't be empty", { key: s.key });
  if (s.type === 'int' || s.type === 'double') {
    const n = Number(v);
    if (!isFinite(n)) return t('{key}: not a number', { key: s.key });
    if (s.type === 'int' && !Number.isInteger(n)) return t('{key}: must be a whole number', { key: s.key });
    if (s.min != null && n < s.min) return t('{key}: at least {n}', { key: s.key, n: s.min });
    if (s.max != null && n > s.max) return t('{key}: at most {n}', { key: s.key, n: s.max });
  }
  return null;
}

function SettingField({ s, value, onChange, onReset, busy }: {
  s: RuntimeSettingDto; value: string; onChange: (v: string) => void; onReset: () => void; busy: boolean;
}) {
  const badge = SOURCE_BADGE[s.source];
  const dirty = value !== s.effective;
  const bound = fmtBound(s);
  let control;
  if (s.type === 'bool') {
    control = <Switch checked={value === 'true'} onChange={(c) => onChange(String(c))} label={s.key} />;
  } else if (s.choices) {
    control = <Select ariaLabel={s.key} value={value} onChange={onChange} options={s.choices.map((c) => ({ value: c, label: c }))} />;
  } else if (s.type === 'int' || s.type === 'double') {
    control = (
      <NumberInput mono className="rs-num" value={Number(value)} min={s.min} max={s.max}
        onChange={(n) => onChange(String(s.type === 'int' ? Math.round(n) : n))} />
    );
  } else {
    control = <input className="mono rs-text" aria-label={s.key} value={value} onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <div className={`rs-field${dirty ? ' dirty' : ''}`} data-key={s.key}>
      <div className="rs-head">
        <span className="mono rs-key">{s.key}</span>
        <span className={`badge ${badge.cls}`} title={t(badge.title)}>{t(s.source)}</span>
        {dirty && <span className="badge warn" title={t('Not saved yet')}>{t('unsaved')}</span>}
        <span className="grow" />
        {s.override != null && (
          <button type="button" className="ghost sm" disabled={busy} onClick={onReset}
            title={s.envValue != null
              ? t('Remove the override, back to the env value {value}', { value: s.envValue })
              : t('Remove the override, back to the default {value}', { value: s.default })}>
            {t('Reset')}
          </button>
        )}
      </div>
      <p className="hint rs-desc">{s.description}</p>
      <div className="rs-control">{control}</div>
      <div className="hint rs-meta">
        {t('default')} <span className="mono">{s.default}</span>
        {' · '}{t('env')} {s.envValue != null ? <span className="mono">{s.envValue}</span> : <i>{t('unset')}</i>}
        {bound && <>{' · '}{t('range')} {bound}</>}
      </div>
    </div>
  );
}

export function Settings() {
  const [rows, setRows] = useState<RuntimeSettingDto[] | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function apply(list: RuntimeSettingDto[]) {
    setRows(list);
    setDraft(Object.fromEntries(list.map((s) => [s.key, s.effective])));
  }

  async function load() {
    try { apply(await runtimeSettingsApi.list()); setErr(null); } catch (e) { setErr((e as Error).message); }
  }
  useEffect(() => { load(); }, []);

  function replace(updated: RuntimeSettingDto) {
    setRows((rs) => rs?.map((r) => (r.key === updated.key ? updated : r)) ?? rs);
    setDraft((d) => ({ ...d, [updated.key]: updated.effective }));
  }

  const dirty = rows?.filter((s) => draft[s.key] !== s.effective) ?? [];

  async function save() {
    if (!rows) return;
    setBusy(true); setErr(null); setNote(null);
    let saved = 0;
    try {
      for (const s of dirty) {
        const v = draft[s.key];
        const value = s.type === 'bool' ? v === 'true' : s.type === 'string' ? v : Number(v);
        replace(await runtimeSettingsApi.set(s.key, value));
        saved++;
      }
      setNote(saved
        ? t('Saved {n} {what}, applied now.', { n: saved, what: plural(saved, 'setting', 'settings', ['настройка', 'настройки', 'настроек']) })
        : t('Nothing to save.'));
    } catch (e) {
      setErr((e as Error).message);
    } finally { setBusy(false); }
  }

  async function reset(key: string) {
    setBusy(true); setErr(null); setNote(null);
    try { replace(await runtimeSettingsApi.reset(key)); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }

  const sections: string[] = [];
  rows?.forEach((s) => { if (!sections.includes(s.section)) sections.push(s.section); });
  const steps: WizardStep[] = sections.map((sec) => {
    const items = rows!.filter((s) => s.section === sec);
    return {
      key: sec,
      title: t(sec),
      hint: SECTION_HINT[sec] && t(SECTION_HINT[sec]),
      invalid: items.map((s) => invalidReason(s, draft[s.key] ?? '')).find(Boolean) ?? null,
      content: (
        <div className="rs-list">
          {items.map((s) => (
            <SettingField key={s.key} s={s} value={draft[s.key] ?? s.effective} busy={busy}
              onChange={(v) => setDraft((d) => ({ ...d, [s.key]: v }))} onReset={() => reset(s.key)} />
          ))}
        </div>
      ),
    };
  });

  return (
    <div className="main-inner">
      <div className="page-head">
        <div>
          <h1>{t('Settings')}</h1>
          <p className="sub">
            {t('Read live by the service. An override here wins over the env var and applies without a restart. Reset removes it.')}
          </p>
        </div>
      </div>
      {err && <div className="err">{err}</div>}
      {note && <div className="hint rs-note">{note}</div>}
      <div className="panel">
        {rows == null
          ? <div className="rs-list" aria-busy="true">{[0, 1, 2].map((i) => <SkeletonLine key={i} height={64} />)}</div>
          : (
            <Wizard steps={steps} togglePlacement="top" busy={busy} onFinish={save}
              finishLabel={dirty.length
                ? t('Save {n} {what}', { n: dirty.length, what: plural(dirty.length, 'change', 'changes', ['изменение', 'изменения', 'изменений']) })
                : t('Save')} />
          )}
      </div>
    </div>
  );
}
