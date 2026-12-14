import { useEffect, useState } from 'react';
import { api, ChatMemoryDto, ChatModelDto, ChatSettingsDto, fmtUntilUtcMidnight, fmtUsd } from '../api';
import { Icon, Modal, Select, Switch, TotalLimitNote } from '../ui';
import { t } from '../i18n';

/**
 * What Claude remembers about you. Facts are learned automatically after a turn, but the list is
 * fully editable — the point of showing it is that memory should never be a black box.
 */
export function MemoryModal({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<ChatMemoryDto[]>([]);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => { api.memories().then(setItems).catch((e) => setErr(e.message)).finally(() => setLoading(false)); }, []);

  async function run(p: Promise<ChatMemoryDto[]>) {
    setErr(null);
    try { setItems(await p); } catch (e: any) { setErr(e.message); }
  }

  return (
    <Modal title={t('Memory')} onClose={onClose} width={620} className="chat-sheet"
      footer={<>
        {items.length > 0 && (
          <button className="danger" onClick={async () => {
            if (!confirm(t('Forget everything Claude knows about you?'))) return;
            await api.clearMemories().catch(() => {});
            setItems([]);
          }}>{t('Forget all')}</button>
        )}
        <button className="ghost" style={{ marginLeft: 'auto' }} onClick={onClose}>{t('Close')}</button>
      </>}>
      <p className="hint" style={{ marginTop: 0 }}>
        {t('These facts go into every chat with memory on. Turn one off to skip it without deleting.')}
      </p>

      <div className="row" style={{ marginBottom: 14 }}>
        <input value={draft} onChange={(e) => setDraft(e.target.value)}
          placeholder={t('e.g. Works in Kotlin and React; prefers short answers')}
          onKeyDown={(e) => { if (e.key === 'Enter' && draft.trim()) { run(api.addMemory(draft.trim())); setDraft(''); } }} />
        <button disabled={!draft.trim()} onClick={() => { run(api.addMemory(draft.trim())); setDraft(''); }}>{t('Add')}</button>
      </div>

      {err && <div className="err">{err}</div>}
      {loading && <p className="hint">{t('Loading…')}</p>}
      {!loading && items.length === 0 && (
        <p className="empty">{t('Nothing remembered yet.')}</p>
      )}

      <div className="memlist">
        {items.map((m) => (
          <div key={m.id} className={'memrow' + (m.enabled ? '' : ' off')}>
            <Switch checked={m.enabled} onChange={(v) => run(api.updateMemory(m.id, { enabled: v }))} />
            <span className="c">{m.content}</span>
            <span className={'badge ' + (m.source === 'manual' ? 'accent' : 'muted')}>{t(m.source)}</span>
            <button className="ghost sm" onClick={() => run(api.deleteMemory(m.id))} aria-label={t('Delete')}>
              <Icon name="trash" size={14} />
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/** Per-user chat preferences: memory switch, default model and the custom-instructions pair. */
export function ChatSettingsModal({ models, onClose, onSaved }: {
  models: ChatModelDto[];
  onClose: () => void;
  onSaved: (s: ChatSettingsDto) => void;
}) {
  const [s, setS] = useState<ChatSettingsDto | null>(null);
  const [about, setAbout] = useState('');
  const [style, setStyle] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api.chatSettings().then((v) => {
      setS(v); setAbout(v.aboutYou ?? ''); setStyle(v.responseStyle ?? '');
    }).catch((e) => setErr(e.message));
  }, []);

  async function patch(body: Partial<ChatSettingsDto>) {
    setErr(null);
    try {
      const next = await api.saveChatSettings(body);
      setS(next); onSaved(next);
      setSaved(true); setDirty(false);
      setTimeout(() => setSaved(false), 1500);
    } catch (e: any) { setErr(e.message); }
  }

  return (
    <Modal title={t('Chat settings')} onClose={onClose} width={600} className="chat-sheet"
      footer={<>
        {saved && <span className="hint" style={{ marginRight: 'auto' }}>{t('Saved')} ✓</span>}
        <button disabled={!dirty} onClick={() => patch({ aboutYou: about, responseStyle: style })}>{t('Save')}</button>
        <button className="ghost" onClick={onClose}>{t('Close')}</button>
      </>}>
      {err && <div className="err">{err}</div>}
      {!s ? <p className="hint">{t('Loading…')}</p> : (
        <>
          <label className="field switch-field">
            <span>{t('Memory')} <span className="hint">· {t('remember facts about you')}</span></span>
            <Switch checked={s.memoryEnabled} onChange={(v) => patch({ memoryEnabled: v })} />
          </label>

          <label className="field">
            <span>{t('Default model for new chats')}</span>
            <Select value={s.defaultModel ?? models[0]?.id ?? ''} minWidth={220}
              onChange={(v) => patch({ defaultModel: v })}
              options={models.map((m) => ({ value: m.id, label: m.label }))} />
          </label>

          <label className="field">
            <span>{t('What should Claude know about you?')}</span>
            <textarea rows={4} value={about}
              onChange={(e) => { setAbout(e.target.value); setDirty(true); }}
              placeholder={t('Your role, stack, current work…')} />
          </label>

          <label className="field">
            <span>{t('How should Claude respond?')}</span>
            <textarea rows={4} value={style}
              onChange={(e) => { setStyle(e.target.value); setDirty(true); }}
              placeholder={t('e.g. Be concise. Show code first. Answer in Russian.')} />
          </label>

          <div className="panel" style={{ margin: 0, background: 'var(--panel-2)' }}>
            {s.dailyChatCostLimit == null ? (
              <p style={{ margin: 0 }}><b>{fmtUsd(s.todayChatCost)}</b> {t('spent on chat today')}
                <span className="hint"> · {t('no daily limit')}</span></p>
            ) : (
              <>
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                  <span><b>{fmtUsd(s.todayChatCost)}</b> / {fmtUsd(s.dailyChatCostLimit)} {t('spent on chat today')}</span>
                  <span className="hint">{t('resets in {time} · 00:00 UTC', { time: fmtUntilUtcMidnight() })}</span>
                </div>
                <div className="bar">
                  <span style={{ width: `${Math.min(100, Math.round((s.todayChatCost / s.dailyChatCostLimit) * 100))}%` }} />
                </div>
              </>
            )}
            <TotalLimitNote used={s.todayTotalCost} limit={s.dailyTotalCostLimit} />
          </div>
        </>
      )}
    </Modal>
  );
}

/** Import a public ChatGPT / Claude share link (or a pasted export) into a new conversation. */
export function ImportModal({ onClose, onImported }: {
  onClose: () => void;
  onImported: (chatId: number) => void;
}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function go() {
    setErr(null); setBusy(true);
    try {
      const detail = await api.importChat(url.trim());
      onImported(detail.chat.id);
      onClose();
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }

  return (
    <Modal title={t('Import chat')} onClose={onClose} width={560} className="chat-sheet"
      footer={<>
        <button className="ghost" onClick={onClose}>{t('Cancel')}</button>
        <button disabled={!url.trim() || busy} onClick={go}>{busy ? t('Importing…') : t('Import')}</button>
      </>}>
      <p className="hint" style={{ marginTop: 0 }}>
        {t('Paste a public share link ({chatgpt} or {claude}) or exported JSON. It opens as a new chat.',
          { chatgpt: 'chatgpt.com/share/…', claude: 'claude.ai/share/…' })}
      </p>
      <textarea rows={3} value={url} onChange={(e) => setUrl(e.target.value)}
        placeholder="https://chatgpt.com/share/…"
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && url.trim()) { e.preventDefault(); go(); } }} />
      {err && <div className="err">{err}</div>}
    </Modal>
  );
}
