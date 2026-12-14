import { useEffect, useState } from 'react';
import { api, fmtTokens, ProxyTokenDto, UserDto } from '../api';
import { ConnectScripts, Copy, TotalLimitNote } from '../ui';
import { ClaudeDesktopGuide } from './ClaudeDesktopGuide';
import { TokenSettingsModal } from './tokenSettings';
import { SpendToday, TokenUsageSection } from './tokenUsage';
import { UsageEvent as LiveUsageEvent, useLiveRefetch } from '../live';
import { t } from '../i18n';

export function Tokens() {
  const [tokens, setTokens] = useState<ProxyTokenDto[]>([]);
  const [name, setName] = useState('');
  const [revealed, setRevealed] = useState<ProxyTokenDto | null>(null);
  const [editing, setEditing] = useState<ProxyTokenDto | null>(null);
  const [desktop, setDesktop] = useState(false);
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
    fallbackMs: 10_000,
    filter: (e) => e.source === 'proxy' && (!me || e.userId == null || e.userId === me.id),
  });

  async function create() {
    setErr(null);
    try { const created = await api.createToken(name || 'token'); setRevealed(created); setName(''); load(); }
    catch (e: any) { setErr(e.message); }
  }
  async function del(id: number) {
    if (!confirm(t('Delete this token? Clients using it will stop working.'))) return;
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
          <h1>{t('Proxy Tokens')}</h1>
          <p className="sub">{t('Tokens for connecting Claude Code to this proxy.')}</p>
        </div>
      </div>

      <div className="tk-top">
        <section className="panel tk-card" aria-label={t('New token')}>
          <div className="tk-head"><h2>{t('New token')}</h2></div>
          <div className="row tk-create">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Name, e.g. laptop')} onKeyDown={(e) => e.key === 'Enter' && create()} />
            <button onClick={create}>{t('Create token')}</button>
          </div>
          {err && <div className="err">{err}</div>}
          {tok && (
            <div className="tokenreveal">
              <b>{t("Copy the token now. It won't be shown again.")}</b>
              <div className="copyfield" style={{ marginTop: 8 }}>
                <span className="mono">{tok}</span>
                <Copy text={tok} label={t('Copy token')} />
              </div>
            </div>
          )}
          <div className="tk-kv">
            <span className="hint">{t('Base URL')}</span>
            <div className="copyfield"><span className="mono">{base}</span><Copy text={base} /></div>
          </div>
        </section>
        {me && (
          <section className="panel tk-card" aria-label={t('Your usage today')}>
            <div className="tk-head">
              <h2>{t('Today')}</h2>
              <span className="hint">{t('{in} in / {out} out', { in: fmtTokens(me.todayInputTokens), out: fmtTokens(me.todayOutputTokens) })}</span>
            </div>
            <SpendToday spent={me.todayCost} limit={me.dailyCostLimit} none={t('no daily limit')} />
            <TotalLimitNote used={me.todayTotalCost} limit={me.dailyTotalCostLimit} />
          </section>
        )}
      </div>

      {/* The snippets carry the token you just made, so there is nothing to swap in by hand;
          before that they show a placeholder. */}
      <section className="panel tk-card" aria-label={t('Connect')}>
        <div className="tk-head"><h2>{t('Connect Claude Code')}</h2></div>
        <ConnectScripts base={base} token={tok ?? '<your-proxy-token>'} wrapper
          extra={<button type="button" className="ghost sm" onClick={() => setDesktop(true)}>{t('Claude Desktop…')}</button>} />
      </section>

      <TokenUsageSection source="proxy" tokens={tokens} onDelete={del} onToggle={toggle}
        onEdit={setEditing} emptyHint={t('No tokens yet.')} />

      {editing && (
        <ProxyTokenModal token={tokens.find((x) => x.id === editing.id) ?? editing}
          onClose={() => setEditing(null)} onChanged={load} />
      )}
      {desktop && <ClaudeDesktopGuide base={base} token={tok ?? null} onClose={() => setDesktop(false)} />}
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
      calls={{ setEnabled: api.setTokenEnabled, setService: api.setTokenService, rename: api.renameToken }}
      extra={{
        title: t('Default model'),
        hint: t('Overrides the model of every request. Add [1m] for the 1M context window. Empty: the client decides.'),
        initial: token.defaultModel ?? '',
        save: api.updateTokenModel,
        render: (value, set) => (
          <>
            <input className="mono" list="proxy-token-models" value={value} aria-label={t('Default model')}
              onChange={(e) => set(e.target.value)} placeholder={t('e.g. {model}', { model: 'claude-opus-5-5[1m]' })} />
            <datalist id="proxy-token-models">
              {MODEL_SUGGESTIONS.map((m) => <option key={m} value={m} />)}
            </datalist>
          </>
        ),
      }} />
  );
}
