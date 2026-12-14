import { useEffect, useState } from 'react';
import { api, ProxyTokenDto, UserDto } from '../api';
import { CodeBlock, Copy, Segmented, TotalLimitNote } from '../ui';
import { TokenSettingsModal } from './tokenSettings';
import { SpendToday, TokenUsageSection } from './tokenUsage';
import { UsageEvent as LiveUsageEvent, useLiveRefetch } from '../live';
import { t } from '../i18n';

// The routing gateways are fronted by nginx: OpenAI at /routing/openai (SDK appends /v1/...),
// Anthropic at /routing/anthropic (SDK appends /v1/messages).
function bases(origin: string) {
  return {
    openai: origin + '/routing/openai/v1',
    anthropic: origin + '/routing/anthropic',
  };
}

const MODEL = 'claude-sonnet-5';

function openaiPython(base: string, token: string) {
  return `from openai import OpenAI\n` +
    `client = OpenAI(base_url="${base}", api_key="${token}")\n` +
    `resp = client.chat.completions.create(\n` +
    `    model="${MODEL}",\n` +
    `    messages=[{"role": "user", "content": "Hello"}],\n` +
    `)\n` +
    `print(resp.choices[0].message.content)`;
}
function openaiCurl(base: string, token: string) {
  return `curl ${base}/chat/completions \\\n` +
    `  -H "Authorization: Bearer ${token}" \\\n` +
    `  -H "Content-Type: application/json" \\\n` +
    `  -d '{"model":"${MODEL}","messages":[{"role":"user","content":"Hello"}]}'`;
}
function anthropicPython(base: string, token: string) {
  return `from anthropic import Anthropic\n` +
    `client = Anthropic(base_url="${base}", api_key="${token}")\n` +
    `msg = client.messages.create(\n` +
    `    model="${MODEL}", max_tokens=256,\n` +
    `    messages=[{"role": "user", "content": "Hello"}],\n` +
    `)\n` +
    `print(msg.content[0].text)`;
}
function anthropicCurl(base: string, token: string) {
  return `curl ${base}/v1/messages \\\n` +
    `  -H "x-api-key: ${token}" \\\n` +
    `  -H "anthropic-version: 2023-06-01" \\\n` +
    `  -H "content-type: application/json" \\\n` +
    `  -d '{"model":"${MODEL}","max_tokens":256,"messages":[{"role":"user","content":"Hello"}]}'`;
}

export function RoutingTokens() {
  const [tokens, setTokens] = useState<ProxyTokenDto[]>([]);
  const [name, setName] = useState('');
  const [revealed, setRevealed] = useState<ProxyTokenDto | null>(null);
  const [editing, setEditing] = useState<ProxyTokenDto | null>(null);
  const [origin, setOrigin] = useState(window.location.origin);
  const [provider, setProvider] = useState<'openai' | 'anthropic'>('openai');
  const [lang, setLang] = useState<'python' | 'curl'>('python');
  const [me, setMe] = useState<UserDto | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // tokens + today's routing spend against the limit: both move with usage
  async function load() {
    try {
      setTokens(await api.routingTokens());
      setMe(await api.me().catch(() => null));
    } catch (e: any) { setErr(e.message); }
  }
  useEffect(() => {
    load();
    api.config().then((c) => { if (c.publicBaseUrl) setOrigin(c.publicBaseUrl); }).catch(() => {});
  }, []);
  // refetched on this user's routing usage; the old 10s poll is the socket-down fallback
  useLiveRefetch<LiveUsageEvent>('usage', load, {
    fallbackMs: 10_000,
    filter: (e) => e.source === 'routing' && (!me || e.userId == null || e.userId === me.id),
  });

  // Creation only takes a name — the static system prompt is set afterwards, in the token's
  // Edit dialog, so the create box stays a one-liner.
  async function create() {
    setErr(null);
    try {
      const created = await api.createRoutingToken(name || 'token');
      setRevealed(created); setName(''); load();
    } catch (e: any) { setErr(e.message); }
  }
  async function del(id: number) {
    if (!confirm(t('Delete this routing token? Clients using it will stop working.'))) return;
    await api.deleteRoutingToken(id); load();
  }
  async function toggle(id: number, enabled: boolean) {
    setErr(null);
    try { setTokens(await api.setRoutingTokenEnabled(id, enabled)); }
    catch (e: any) { setErr(e.message); }
  }

  const b = bases(origin);
  const base = provider === 'openai' ? b.openai : b.anthropic;
  const tok = revealed?.token;
  const snippet = (k: string) =>
    provider === 'openai'
      ? (lang === 'python' ? openaiPython(base, k) : openaiCurl(base, k))
      : (lang === 'python' ? anthropicPython(base, k) : anthropicCurl(base, k));

  return (
    <div className="main-inner">
      <div className="page-head">
        <div>
          <h1>{t('API Routing')}</h1>
          <p className="sub">{t("OpenAI and Anthropic APIs served by this proxy's accounts. Point an SDK at a base URL below and use a routing token.")}</p>
        </div>
      </div>

      <div className="tk-top">
        <section className="panel tk-card" aria-label={t('New token')}>
          <div className="tk-head"><h2>{t('New token')}</h2></div>
          <div className="row tk-create">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Name, e.g. my-app')} onKeyDown={(e) => e.key === 'Enter' && create()} />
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
          {/* both base URLs at once: the provider tabs below only pick the example */}
          <div className="tk-kv">
            <span className="hint">{t('OpenAI base URL')}</span>
            <div className="copyfield"><span className="mono">{b.openai}</span><Copy text={b.openai} /></div>
          </div>
          <div className="tk-kv">
            <span className="hint">{t('Anthropic base URL')}</span>
            <div className="copyfield"><span className="mono">{b.anthropic}</span><Copy text={b.anthropic} /></div>
          </div>
        </section>
        {me && (
          <section className="panel tk-card" aria-label={t('Your routing usage today')}>
            <div className="tk-head"><h2>{t('Today')}</h2></div>
            <SpendToday spent={me.todayRoutingCost} limit={me.dailyRoutingCostLimit} none={t('no daily routing limit')} />
            <TotalLimitNote used={me.todayTotalCost} limit={me.dailyTotalCostLimit} />
          </section>
        )}
      </div>

      {/* The example is filled in with the token you just created — nothing to paste by hand. */}
      <section className="panel tk-card" aria-label={t('Example')}>
        <div className="tk-head">
          <h2>{t('Example')}</h2>
          <span className="hint">{tok ? t('Includes your new token') : t('A new token is filled in here')}</span>
        </div>
        <div className="connect-tabs">
          <Segmented<'openai' | 'anthropic'> value={provider} onChange={setProvider} options={[
            { value: 'openai', label: 'OpenAI' },
            { value: 'anthropic', label: 'Anthropic' },
          ]} />
          <Segmented<'python' | 'curl'> value={lang} onChange={setLang} options={[
            { value: 'python', label: 'Python' },
            { value: 'curl', label: 'curl' },
          ]} />
        </div>
        <CodeBlock text={snippet(tok ?? '<your-routing-token>')} />
      </section>

      <TokenUsageSection source="routing" tokens={tokens} onDelete={del} onToggle={toggle}
        onEdit={setEditing} emptyHint={t('No routing tokens yet.')} />

      {editing && (
        <RoutingTokenModal token={tokens.find((x) => x.id === editing.id) ?? editing}
          onClose={() => setEditing(null)} onChanged={load} />
      )}
    </div>
  );
}

/**
 * Everything configurable about one routing token: the access switches and the static system
 * prompt, which the routing gateways inject right after the mandatory Claude Code block — ahead
 * of (higher priority than) any system prompt the API request itself carries.
 */
function RoutingTokenModal({ token, onClose, onChanged }: {
  token: ProxyTokenDto; onClose: () => void; onChanged: () => void;
}) {
  return (
    <TokenSettingsModal token={token} onClose={onClose} onChanged={onChanged}
      calls={{ setEnabled: api.setRoutingTokenEnabled, setService: api.setRoutingTokenService, rename: api.renameRoutingToken }}
      extra={{
        title: t('Static system prompt'),
        hint: t("Added to every request, before the request's own system prompt. Empty: none."),
        initial: token.systemPrompt ?? '',
        save: api.updateRoutingTokenPrompt,
        render: (value, set) => (
          <textarea value={value} rows={6} aria-label={t('Static system prompt')}
            onChange={(e) => set(e.target.value)}
            placeholder={t('e.g. Always answer in Russian.')} />
        ),
      }} />
  );
}
