import type { PermissionInfo } from './api';
import { t } from './i18n';

const FALLBACK_CATEGORY = 'Other';

/**
 * The permission editor shared by the role and user dialogs: permissions grouped by category,
 * each row a human label, one line of description and a checkbox. [locked] rows are granted
 * elsewhere (a parent role, an assigned role) — shown checked, not editable, with their source.
 * ADMIN implies every other permission, so once it is on (here or locked) the rest read as
 * included rather than pretending they could be switched off.
 */
export function PermissionEditor({ catalog, categories, value, onChange, locked, lockedLabel = 'from' }: {
  catalog: PermissionInfo[];
  categories?: string[];
  value: string[];
  onChange: (next: string[]) => void;
  locked?: Map<string, string[]>;
  lockedLabel?: string;
}) {
  const lockedMap = locked ?? new Map<string, string[]>();
  const adminOn = value.includes('ADMIN') || lockedMap.has('ADMIN');
  const order = categories?.length ? categories : Array.from(new Set(catalog.map((p) => p.category)));
  const sections = [...order, FALLBACK_CATEGORY]
    .map((c) => ({ c, items: catalog.filter((p) => (order.includes(p.category) ? p.category === c : c === FALLBACK_CATEGORY)) }))
    .filter((s) => s.items.length);
  const toggle = (name: string, on: boolean) => onChange(on ? [...value, name] : value.filter((v) => v !== name));

  return (
    <div className="perm-editor">
      {sections.map(({ c, items }) => {
        const granted = items.filter((p) => value.includes(p.name) || lockedMap.has(p.name) || (adminOn && p.name !== 'ADMIN')).length;
        return (
          <section key={c} className="perm-section">
            <div className="perm-section-head"><span>{t(c)}</span><span className="hint">{granted}/{items.length}</span></div>
            {items.map((p) => {
              const from = lockedMap.get(p.name);
              const implied = !from && adminOn && p.name !== 'ADMIN';
              const isLocked = !!from || implied;
              const checked = isLocked || value.includes(p.name);
              return (
                <label key={p.name} className={`perm-row${isLocked ? ' locked' : ''}`} data-perm={p.name}>
                  <span className="check">
                    <input type="checkbox" checked={checked} disabled={isLocked} aria-label={t(p.label)}
                      onChange={(e) => { if (!isLocked) toggle(p.name, e.target.checked); }} />
                    <span className="box">
                      <svg viewBox="0 0 24 24" fill="none" stroke="var(--on-accent)" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    </span>
                  </span>
                  <span className="perm-text">
                    <span className="perm-label">{t(p.label)}</span>
                    <span className="perm-desc">{t(p.description)}</span>
                  </span>
                  {from && <span className="perm-src" title={from.join(', ')}>{t(lockedLabel)} {from.join(', ')}</span>}
                  {implied && <span className="perm-src">{t('via Administrator')}</span>}
                </label>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
