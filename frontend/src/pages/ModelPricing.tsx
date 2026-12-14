import { useEffect, useState } from 'react';
import { api, CatalogModel, CatalogStatus, ModelPrice, PriceSyncStatus } from '../api';
import { fmtDate, ListSearch, Modal, NumberInput, Pager, SortTh, SortValue, Switch, usePaged, useSort, Wizard, WizardStep } from '../ui';
import { SkeletonTable } from '../Skeleton';

type Field = { key: keyof Omit<ModelPrice, 'pattern' | 'origin' | 'hasBase'>; label: string; hint: string; unit: string; step: number; col?: string };

// Per-1M-token prices. `cacheWrite1hPrice` is its own tier, not a variant of the 5m one:
// Anthropic charges 2× input for a 1-hour cache write against 1.25× for the default 5 minutes,
// and Claude Code writes its main-loop prefix with ttl:"1h" — so most cache-write spend lands
// in that column, not the one next to it.
const TOKEN_FIELDS: Field[] = [
  { key: 'inputPrice', label: 'Input', hint: 'prompt tokens', unit: '$ / 1M', step: 0.5 },
  { key: 'outputPrice', label: 'Output', hint: 'completion tokens', unit: '$ / 1M', step: 0.5 },
  { key: 'cacheReadPrice', label: 'Cache read', hint: 'cache hits', unit: '$ / 1M', step: 0.1, col: 'col-md' },
  { key: 'cacheWritePrice', label: 'Cache write 5m', hint: 'default TTL · ≈1.25× input', unit: '$ / 1M', step: 0.5, col: 'col-lg' },
  { key: 'cacheWrite1hPrice', label: 'Cache write 1h', hint: 'extended TTL · ≈2× input', unit: '$ / 1M', step: 0.5, col: 'col-md' },
];

// Charges that aren't per token.
const EXTRA_FIELDS: Field[] = [
  { key: 'fastMultiplier', label: 'Fast mode', hint: 'premium tier on the same model', unit: '× all tokens', step: 0.25, col: 'col-xl' },
  { key: 'webSearchPrice', label: 'Web search', hint: 'server-side search calls', unit: '$ / request', step: 0.01, col: 'col-xl' },
];

const ALL_FIELDS = [...TOKEN_FIELDS, ...EXTRA_FIELDS];

const PRICE_SORT: Record<string, (p: ModelPrice) => SortValue> = {
  pattern: (p) => p.pattern,
  ...Object.fromEntries(ALL_FIELDS.map((f) => [f.key, (p: ModelPrice) => p[f.key] as number | null | undefined])),
};

const BLANK: Record<string, number> = {
  inputPrice: 0, outputPrice: 0, cacheReadPrice: 0, cacheWritePrice: 0,
  cacheWrite1hPrice: 0, fastMultiplier: 2, webSearchPrice: 0.01,
};

const ORIGIN_BADGE: Record<string, { cls: string; label: string; title: string }> = {
  builtin: { cls: 'muted', label: 'built-in', title: 'Curated default shipped with the proxy' },
  synced: { cls: 'active', label: 'synced', title: 'Pulled automatically from the public price list' },
  override: { cls: 'accent', label: 'override', title: 'Set by an admin — wins over the base price and survives every sync' },
  live: { cls: 'ok', label: 'live', title: 'Listed by Anthropic’s /v1/models' },
  manual: { cls: 'accent', label: 'manual', title: 'Added by an admin; Anthropic does not list it' },
};

function OriginBadge({ origin }: { origin?: string | null }) {
  const b = ORIGIN_BADGE[origin ?? 'override'] ?? ORIGIN_BADGE.override;
  return <span className={`badge ${b.cls}`} title={b.title}>{b.label}</span>;
}

/** "ok: 22 models, 3 updated" + when, as one muted line. */
function SyncLine({ at, result }: { at: string | null; result: string | null }) {
  if (!at) return <span className="hint">never yet</span>;
  const failed = result?.startsWith('error');
  return (
    <span className="hint">
      {fmtDate(at)} · <span style={failed ? { color: 'var(--bad)' } : undefined}>{result}</span>
    </span>
  );
}

export function ModelPricing() {
  const [prices, setPrices] = useState<ModelPrice[] | null>(null);
  const [sync, setSync] = useState<PriceSyncStatus | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // null = closed; {} = a new rule; a row = editing that rule
  const [editing, setEditing] = useState<ModelPrice | 'new' | null>(null);
  const sort = useSort(prices ?? [], PRICE_SORT);
  const list = usePaged(sort.rows, (p, q) => p.pattern.includes(q) || (p.origin ?? 'override').includes(q));

  async function load() {
    try {
      const [p, st] = await Promise.all([api.modelPrices(), api.priceSyncStatus()]);
      setPrices(p); setSync(st);
    } catch (e: any) { setErr(e.message); }
  }
  useEffect(() => { load(); }, []);

  async function syncNow() {
    setSyncing(true);
    try { setSync(await api.syncPrices()); setPrices(await api.modelPrices()); }
    catch (e: any) { setErr(e.message); }
    finally { setSyncing(false); }
  }


  return (
    <div className="main-inner">
      <div className="page-head">
        <div>
          <h1>Models &amp; pricing</h1>
          <p className="sub">Which models the proxy offers, and what each response costs.</p>
        </div>
      </div>
      {err && <div className="err">{err}</div>}

      <ModelCatalogPanel onError={setErr} />

      <div className="panel">
        <div className="panel-head">
          <h2>Pricing</h2>
          <div className="panel-tools">
            {sync && (sync.enabled ? <span className="hint">Last sync: <SyncLine at={sync.at} result={sync.result} /></span> : <span className="hint">Auto-sync is off (see Settings → Pricing sync)</span>)}
            {sync?.enabled && <button className="sm ghost" onClick={syncNow} disabled={syncing}>{syncing ? 'Syncing…' : 'Sync now'}</button>}
            <button className="sm" onClick={() => setEditing('new')}>Add price</button>
          </div>
        </div>
        <p className="hint">
          Base prices are <OriginBadge origin="builtin" /> defaults, kept current by a daily <OriginBadge origin="synced" /> pull
          from the public price list. Editing a row saves an <OriginBadge origin="override" />: it wins over the base price
          and no sync touches it — <b>Reset</b> drops it back to the base.
        </p>
        <p className="hint" style={{ marginTop: 0 }}>
          Matched by substring of the model id, longest match wins — <span className="mono">opus</span> matches{' '}
          <span className="mono">claude-opus-5</span>. Unknown models cost $0.
        </p>
        <details className="disclosure">
          <summary>How cost is computed</summary>
          <p className="hint">
            <b>cost</b> = (input×in + output×out + cache_read×cr + cache_write_5m×cw + cache_write_1h×cw1h) ÷ 1M,
            × the fast-mode multiplier when the response was served in fast mode, + web searches × their per-request price.
          </p>
          <p className="hint">
            Claude Code caches its main-loop prefix at the <b>1h</b> TTL, so that column — not “Cache write 5m” —
            carries most of the cache spend. Leaving it at 0 would price those writes as free.
          </p>
        </details>
        {!prices ? <SkeletonTable rows={4} cols={6} /> : (
          <>
            {prices.length > 7 && (
              <div className="list-toolbar">
                <ListSearch value={list.q} onChange={list.setQ} placeholder="Search patterns…"
                  count={list.q ? `${list.matched} / ${list.total}` : `${list.total} rules`} />
              </div>
            )}
            <div className="tablewrap">
              <table className="rtable price-table">
                <thead>
                  <tr>
                    <SortTh k="pattern" sort={sort}>Model</SortTh>
                    {ALL_FIELDS.map((f) => (
                      <SortTh key={f.key} k={f.key} sort={sort} className={`num ${f.col ?? ''}`.trim()} title={`${f.hint} · ${f.unit}`}>
                        <span className="th-label">{f.label}<span className="th-unit">{f.unit}</span></span>
                      </SortTh>
                    ))}
                    <th><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {list.rows.map((p) => (
                    <PriceRow key={`${p.pattern}:${p.origin}`} p={p} onEdit={() => setEditing(p)}
                      onDelete={async (pat) => {
                        try { setPrices(await api.deleteModelPrice(pat)); } catch (e: any) { setErr(e.message); }
                      }} />
                  ))}
                  {prices.length === 0 && <tr><td colSpan={ALL_FIELDS.length + 2} className="empty">No pricing rules — everything costs $0.</td></tr>}
                  {prices.length > 0 && list.matched === 0 && <tr><td colSpan={ALL_FIELDS.length + 2} className="empty">No rule matches “{list.q}”.</td></tr>}
                </tbody>
              </table>
            </div>
            <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
          </>
        )}
      </div>

      {editing && (
        <PriceWizard initial={editing === 'new' ? null : editing} existing={prices ?? []}
          onClose={() => setEditing(null)}
          onSave={async (np2) => { setPrices(await api.setModelPrice(np2)); setEditing(null); }} />
      )}
    </div>
  );
}

const fmtPrice = (n: number | null | undefined, f: Field) =>
  n == null ? '—' : f.key === 'fastMultiplier' ? `×${n}` : `$${n.toLocaleString(undefined, { maximumFractionDigits: 4 })}`;

function PriceRow({ p, onEdit, onDelete }: { p: ModelPrice; onEdit: () => void; onDelete: (pat: string) => void }) {
  const isOverride = (p.origin ?? 'override') === 'override';
  return (
    <tr>
      <td className="cell-main">
        <div className="name-line">
          <span className="mono trunc" title={p.pattern}>{p.pattern}</span>
          <OriginBadge origin={p.origin} />
        </div>
      </td>
      {ALL_FIELDS.map((f) => (
        <td key={f.key} className={`num ${f.col ?? ''}`.trim()} data-label={f.label}>{fmtPrice((p as any)[f.key], f)}</td>
      ))}
      <td className="cell-actions">
        <div className="row-actions">
          <button className="sm ghost" onClick={onEdit}>{isOverride ? 'Edit' : 'Override'}</button>
          {isOverride && (p.hasBase
            ? <button className="sm ghost" title="Drop the override and go back to the base price" onClick={() => onDelete(p.pattern)}>Reset</button>
            : <button className="sm danger" onClick={() => onDelete(p.pattern)}>Delete</button>)}
        </div>
      </td>
    </tr>
  );
}

/**
 * Add a pricing rule or override an existing one. Three concerns, three steps: which models it
 * matches, the per-token prices, and the charges that are not per token. Editing opens with every
 * step on one page — an override is usually one number.
 */
function PriceWizard({ initial, existing, onClose, onSave }: {
  initial: ModelPrice | null; existing: ModelPrice[];
  onClose: () => void; onSave: (p: ModelPrice) => Promise<void>;
}) {
  const [pattern, setPattern] = useState(initial?.pattern ?? '');
  const [v, setV] = useState<Record<string, number>>(() =>
    Object.fromEntries(ALL_FIELDS.map((f) => [f.key, (initial as any)?.[f.key] ?? BLANK[f.key]])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pat = pattern.trim().toLowerCase();
  const clash = !initial && existing.some((p) => p.pattern === pat);

  async function finish() {
    setBusy(true); setErr(null);
    try { await onSave({ pattern: pat, ...(v as any) }); } catch (e: any) { setErr(e.message); setBusy(false); }
  }
  const fields = (fs: Field[]) => (
    <div className="grid2">
      {fs.map((f) => (
        <label key={f.key} className="field">
          <span>{f.label} <span className="hint">· {f.unit}</span></span>
          <NumberInput value={v[f.key]} onChange={(x) => setV((cur) => ({ ...cur, [f.key]: x }))} min={0} step={f.step} />
          <small className="hint field-note">{f.hint}</small>
        </label>
      ))}
    </div>
  );

  const steps: WizardStep[] = [
    {
      key: 'pattern', title: 'Model',
      hint: 'Matched by substring of the model id; the longest matching pattern wins.',
      invalid: pat ? null : 'A pattern is required',
      content: (
        <label className="field">
          <span>Model pattern</span>
          <input className="mono" placeholder="e.g. opus" value={pattern} disabled={!!initial}
            onChange={(e) => setPattern(e.target.value)} aria-label="Model pattern" />
          {clash && <small className="hint field-note">A rule for this pattern exists — saving overrides it.</small>}
        </label>
      ),
    },
    { key: 'tokens', title: 'Token prices', hint: 'USD per million tokens.', content: fields(TOKEN_FIELDS) },
    {
      key: 'extras', title: 'Extras',
      hint: <>Leave <b>Cache write 1h</b> at 0 to derive it as 2× input; a <b>Fast mode</b> of 0 is read as ×1 (no premium).</>,
      content: fields(EXTRA_FIELDS),
    },
  ];

  return (
    <Modal title={initial ? `Price · ${initial.pattern}` : 'Add a price'} onClose={onClose} width={600}>
      <Wizard steps={steps} busy={busy} onFinish={finish} onCancel={onClose} error={err}
        finishLabel={initial ? ((initial.origin ?? 'override') === 'override' ? 'Save' : 'Save override') : 'Add price'} />
    </Modal>
  );
}

/**
 * The model catalogue: Anthropic's live listing under admin overrides. It is what the routing
 * gateways advertise on /v1/models and what the chat picker offers.
 */
function ModelCatalogPanel({ onError }: { onError: (e: string) => void }) {
  const [cat, setCat] = useState<CatalogStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<CatalogModel | null>(null);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');

  const run = async (f: () => Promise<CatalogStatus>) => {
    try { setCat(await f()); } catch (e: any) { onError(e.message); }
  };
  useEffect(() => { run(api.modelCatalog); }, []);

  async function refresh() {
    setBusy(true);
    await run(api.refreshModels);
    setBusy(false);
  }

  const save = (m: CatalogModel, patch: { displayName?: string | null; description?: string | null; hidden?: boolean }) =>
    run(() => api.setModelOverride({
      id: m.id,
      displayName: patch.displayName !== undefined ? patch.displayName : m.customName,
      description: patch.description !== undefined ? patch.description : m.customDescription,
      hidden: patch.hidden ?? m.hidden,
    }));

  async function add() {
    const id = newId.trim();
    if (!id) return;
    await run(() => api.setModelOverride({ id, displayName: newName.trim() || null, hidden: false }));
    setNewId(''); setNewName('');
  }

  const models = cat?.models ?? null;
  const sort = useSort(models ?? [], {
    model: (m) => m.displayName, source: (m) => m.origin, pricedBy: (m) => m.pricePattern,
  });
  const list = usePaged(sort.rows, (m, q) =>
    m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q));
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Models</h2>
        <div className="panel-tools">
          {cat && <span className="hint">Last listing: <SyncLine at={cat.refreshedAt} result={cat.refreshResult} /></span>}
          <button className="sm ghost" onClick={refresh} disabled={busy}>{busy ? 'Refreshing…' : 'Refresh from Anthropic'}</button>
        </div>
      </div>
      <p className="hint">
        Pulled from Anthropic’s <span className="mono">/v1/models</span> every few hours. This is what the API routing
        gateways list on their <span className="mono">/v1/models</span> and what the chat offers. Rename or hide any model,
        or add one Anthropic doesn’t list yet — any id is forwarded verbatim either way.
      </p>
      {!models ? <SkeletonTable rows={4} cols={5} /> : (
        <>
          {models.length > 7 && (
            <div className="list-toolbar">
              <ListSearch value={list.q} onChange={list.setQ} placeholder="Search models…"
                count={list.q ? `${list.matched} / ${list.total}` : `${list.total} models`} />
            </div>
          )}
          <div className="tablewrap">
            <table className="rtable">
              <thead>
                <tr><SortTh k="model" sort={sort}>Model</SortTh><SortTh k="source" sort={sort} className="col-md">Source</SortTh>
                  <SortTh k="pricedBy" sort={sort} className="col-lg">Priced by</SortTh><th>Offered</th><th><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                {list.rows.map((m) => (
                  <tr key={m.id} className={m.hidden ? 'off' : undefined}>
                    <td className="cell-main cell-wrap">
                      <div className="trunc">{m.displayName}</div>
                      <div className="hint mono trunc" title={m.id}>{m.id}</div>
                      {m.description && <div className="hint clamp-2" title={m.description}>{m.description}</div>}
                    </td>
                    <td className="col-md" data-label="Source"><OriginBadge origin={m.origin} /></td>
                    <td className="col-lg" data-label="Priced by">
                      {m.pricePattern
                        ? <span className="name-line"><span className="mono trunc">{m.pricePattern}</span> <OriginBadge origin={m.priceOrigin} /></span>
                        : <span className="badge bad" title="No pricing pattern matches — this model costs $0">unpriced</span>}
                    </td>
                    <td data-label="Offered"><Switch checked={!m.hidden} onChange={(on) => save(m, { hidden: !on })} label={`Offer ${m.id}`} /></td>
                    <td className="cell-actions">
                      <div className="row-actions">
                        <button className="sm ghost" onClick={() => setEditing(m)}>Edit</button>
                        {m.overridden && (m.origin === 'manual'
                          ? <button className="sm danger" onClick={() => run(() => api.deleteModelOverride(m.id))}>Remove</button>
                          : <button className="sm ghost" title="Drop the rename/hide and follow the listing again" onClick={() => run(() => api.deleteModelOverride(m.id))}>Reset</button>)}
                      </div>
                    </td>
                  </tr>
                ))}
                {models.length > 0 && list.matched === 0 && <tr><td colSpan={5} className="empty">No model matches “{list.q}”.</td></tr>}
              </tbody>
            </table>
          </div>
          <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
        </>
      )}
      <div className="inline-form">
        <label className="field"><span>Add a model id</span>
          <input className="mono" placeholder="e.g. claude-opus-5-5" value={newId} onChange={(e) => setNewId(e.target.value)} />
        </label>
        <label className="field"><span>Display name <span className="hint">· optional</span></span>
          <input placeholder="Claude Opus 5.5" value={newName} onChange={(e) => setNewName(e.target.value)} />
        </label>
        <button onClick={add} disabled={!newId.trim()}>Add model</button>
      </div>
      {editing && <EditModel m={editing} onClose={() => setEditing(null)}
        onSave={async (name, desc) => { await save(editing, { displayName: name, description: desc }); setEditing(null); }} />}
    </div>
  );
}

function EditModel({ m, onClose, onSave }: { m: CatalogModel; onClose: () => void; onSave: (name: string | null, desc: string | null) => void }) {
  const [name, setName] = useState(m.customName ?? '');
  const [desc, setDesc] = useState(m.customDescription ?? '');
  return (
    <Modal title={`Edit ${m.id}`} onClose={onClose}
      footer={<><button className="ghost" onClick={onClose}>Cancel</button>
        <button onClick={() => onSave(name.trim() || null, desc.trim() || null)}>Save</button></>}>
      <label className="field"><span>Display name</span>
        <input placeholder={m.customName ? '' : m.displayName} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="field"><span>Description</span>
        <input placeholder={m.customDescription ? '' : (m.description ?? '')} value={desc} onChange={(e) => setDesc(e.target.value)} />
      </label>
      <p className="hint">Leave a field empty to follow Anthropic’s listing.</p>
    </Modal>
  );
}
