import { useEffect, useState } from 'react';
import { api, fmtTokens, fmtUntilUtcMidnight, fmtUsd, ProxyTokenDto, UserDto } from '../api';
import { ConnectScripts, Copy, TotalLimitNote } from '../ui';
import { TokenSettingsModal } from './tokenSettings';
import { TokenUsageSection } from './tokenUsage';
import { UsageEvent as LiveUsageEvent, useLiveRefetch } from '../live';

export function Tokens() {
  const [tokens, setTokens] = useState<ProxyTokenDto[]>([]);
  const [name, setName] = useState('');
  const [revealed, setRevealed] = useState<ProxyTokenDto | null>(null);
  const [editing, setEditing] = useState<ProxyTokenDto | null>(null);
  // The datapath is fronted by nginx under /gateway (Claude Code appends /v1/...).
  const [base, setBase] = useState(window.location.origin + '/gateway');
  const [me, setMe] = useState<UserDto | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // tokens + today's spend against the limit: both move with usage
  async function load() {
    try {
      setTokens(await api.tokens());
      setMe(await api.me().catch(() => null));
    } catch (e: any) { setErr(e.message); }
  }
  useEffect(() => {
    load();
    api.config().then((c) => { if (c.publicBaseUrl) setBase(c.publicBaseUrl + '/gateway'); }).catch(() => {});
  }, []);
  // refetched on this user's proxy usage; the old 10s poll is the socket-down fallback
  useLiveRefetch<LiveUsageEvent>('usage', load, {
    fallbackMs: 10_000, minGapMs: 3_000,
    filter: (e) => e.source === 'proxy' && (!me || e.userId == null || e.userId === me.id),
  });

  async function create() {
    setErr(null);
    try { const t = await api.createToken(name || 'token'); setRevealed(t); setName(''); load(); }
    catch (e: any) { setErr(e.message); }
  }
  async function del(id: number) {
    if (!confirm('Delete this token? Clients using it stop working.')) return;
    await api.deleteToken(id); load();
  }
  async function toggle(id: number, enabled: boolean) {
    setErr(null);
    try { setTokens(await api.setTokenEnabled(id, enabled)); }
    catch (e: any) { setErr(e.message); }
  }

  const tok = revealed?.token;

  return (
    <div className="main-inner">
      <div className="page-head">
        <div>
          <h1>Proxy Tokens</h1>
          <p className="sub">Tokens you put into Claude Code to route through this proxy.</p>
        </div>
      </div>

      {me && (
        <div className="panel narrow">
          <h2 style={{ marginTop: 0 }}>Your usage today</h2>
          <p className="hint" style={{ marginTop: -6 }}>{fmtTokens(me.todayInputTokens)} in / {fmtTokens(me.todayOutputTokens)} out</p>
          {me.dailyCostLimit == null ? (
            <p style={{ margin: 0 }}><b>{fmtUsd(me.todayCost)}</b> spent today <span className="hint">· no daily limit</span></p>
          ) : (
            <>
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                <span><b>{fmtUsd(me.todayCost)}</b> / {fmtUsd(me.dailyCostLimit)} spent today</span>
                {/* the limit runs on UTC days regardless of your clock — say when it lifts */}
                <span className="hint">resets in {fmtUntilUtcMidnight()} · 00:00 UTC</span>
              </div>
              <div className="bar"><span style={{ width: `${Math.min(100, Math.round((me.todayCost / me.dailyCostLimit) * 100))}%` }} /></div>
            </>
          )}
          <TotalLimitNote used={me.todayTotalCost} limit={me.dailyTotalCostLimit} />
        </div>
      )}

      {/* Create + connect in one card: the snippets below already carry the token you just made,
          so there is nothing to swap in by hand. Before that they show a placeholder. */}
      <div className="panel narrow">
        <h2 style={{ marginTop: 0 }}>Connect Claude Code</h2>
        <p className="hint" style={{ marginTop: -6 }}>
          Create a token, then paste one of the snippets below — they're filled in with it automatically.
        </p>
        <div className="row">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="token name (e.g. laptop)" onKeyDown={(e) => e.key === 'Enter' && create()} />
          <button onClick={create}>Create token</button>
        </div>
        {err && <div className="err">{err}</div>}
        {tok && (
          <div className="tokenreveal">
            <b>New token — copy it now, it won't be shown again</b>
            <div className="copyfield" style={{ marginTop: 8 }}>
              <span className="mono">{tok}</span>
              <Copy text={tok} label="Copy token" />
            </div>
          </div>
        )}
        <div style={{ marginTop: 14 }}>
          <ConnectScripts base={base} token={tok ?? '<your-proxy-token>'} wrapper />
        </div>
      </div>

      <TokenUsageSection source="proxy" tokens={tokens} onDelete={del} onToggle={toggle}
        onEdit={setEditing} emptyHint="No tokens yet." />

      {editing && (
        <ProxyTokenModal token={tokens.find((t) => t.id === editing.id) ?? editing}
          onClose={() => setEditing(null)} onChanged={load} />
      )}
    </div>
  );
}

// Suggestions only — the field takes any model id, so a new model needs no release.
const MODEL_SUGGESTIONS = [
  'claude-opus-5-5[1m]', 'claude-opus-5-5', 'claude-opus-5[1m]', 'claude-opus-5',
  'claude-fable-5-1', 'claude-sonnet-5[1m]', 'claude-sonnet-5', 'claude-haiku-4-5-20251001',
];

/**
 * One proxy token's settings: the access switches and the default model. The model is written over
 * whatever the client asks for on every request — Claude Code's background Haiku calls included —
 * and takes Claude Code's own "[1m]" suffix to switch on the 1M-context window.
 */
function ProxyTokenModal({ token, onClose, onChanged }: {
  token: ProxyTokenDto; onClose: () => void; onChanged: () => void;
}) {
  return (
    <TokenSettingsModal token={token} onClose={onClose} onChanged={onChanged}
      calls={{ setEnabled: api.setTokenEnabled, setService: api.setTokenService }}
      extra={{
        title: 'Default model',
        hint: <>Replaces the model of every request made with this token, whatever the client picked.
          Add <span className="mono">[1m]</span> for the 1M-token context window. Empty = the client decides.</>,
        initial: token.defaultModel ?? '',
        save: api.updateTokenModel,
        render: (value, set) => (
          <>
            <input className="mono" list="proxy-token-models" value={value} aria-label="Default model"
              onChange={(e) => set(e.target.value)} placeholder="e.g. claude-opus-5-5[1m]" />
            <datalist id="proxy-token-models">
              {MODEL_SUGGESTIONS.map((m) => <option key={m} value={m} />)}
            </datalist>
          </>
        ),
      }} />
  );
}
