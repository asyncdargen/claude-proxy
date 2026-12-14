import { useEffect, useRef, useState } from 'react';
import { ChatDto } from '../api';
import { AnchoredMenu, Icon, MenuItem, MenuSep } from '../ui';
import { getLang, t } from '../i18n';

/** Buckets the list the way a person reads it: pinned first, then by recency. */
function group(chats: ChatDto[]): { label: string; items: ChatDto[] }[] {
  const now = Date.now();
  const day = 86_400_000;
  const buckets: Record<string, ChatDto[]> = { Pinned: [], Today: [], 'Previous 7 days': [], Older: [] };
  chats.forEach((c) => {
    if (c.pinned) return void buckets.Pinned.push(c);
    const age = now - new Date(c.updatedAt).getTime();
    if (age < day) buckets.Today.push(c);
    else if (age < 7 * day) buckets['Previous 7 days'].push(c);
    else buckets.Older.push(c);
  });
  return Object.entries(buckets)
    .filter(([, items]) => items.length > 0)
    .map(([label, items]) => ({ label, items }));
}

/** A row's timestamp, as short as it can be and still be unambiguous: a time today, a date before. */
function stamp(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const locale = getLang() === 'ru' ? 'ru-RU' : 'en-US';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString(locale, d.getFullYear() === now.getFullYear()
    ? { day: 'numeric', month: 'short' }
    : { day: 'numeric', month: 'short', year: 'numeric' });
}

export function ChatSidebar({
  chats, activeId, temporary, query, onQuery, onSelect, onNew, onTemporary, onRename, onPin,
  onArchive, onCopy, onDelete, onOpenMemory, onOpenSettings, onOpenImport, onClose,
}: {
  chats: ChatDto[];
  activeId: number | null;
  temporary: boolean;
  query: string;
  onQuery: (q: string) => void;
  onSelect: (id: number) => void;
  onNew: () => void;
  onTemporary: () => void;
  onRename: (chat: ChatDto, title: string) => void;
  onPin: (chat: ChatDto) => void;
  onArchive: (chat: ChatDto) => void;
  onCopy: (chat: ChatDto) => void;
  onDelete: (chat: ChatDto) => void;
  onOpenMemory: () => void;
  onOpenSettings: () => void;
  onOpenImport: () => void;
  onClose: () => void;
  /** Phones only: the chat page hides the app topbar, so the way back to the rest of the admin
   *  lives here, above the conversation list. */
}) {
  // The open menu keeps a handle on the button that opened it: the list scrolls, so the menu is
  // positioned against the live element rather than laid out inside the (clipping) list.
  const [menu, setMenu] = useState<{ id: number; anchor: HTMLElement } | null>(null);
  const [renaming, setRenaming] = useState<number | null>(null);
  const [draft, setDraft] = useState('');

  const groups = group(chats);

  return (
    <aside className="chat-side">
      <div className="chat-side-top">
        <button className="new-chat" onClick={onNew}>
          <Icon name="new-chat" size={17} /><span>{t('New chat')}</span>
        </button>
        <button className="ghost icon close-side" onClick={onClose} aria-label={t('Hide chats')} title={t('Hide chats')}>
          {/* the same control: folds the rail away on a desktop, shuts the drawer on a phone */}
          <span className="ico-rail"><Icon name="sidebar" size={18} /></span>
          <span className="ico-drawer"><Icon name="close" size={18} /></span>
        </button>
      </div>

      <div className="chat-search">
        <Icon name="search" size={15} />
        <input value={query} onChange={(e) => onQuery(e.target.value)} placeholder={t('Search chats')}
          aria-label={t('Search chats')} type="search" enterKeyHint="search" />
        {query && (
          <button className="x" onClick={() => onQuery('')} aria-label={t('Clear search')}>
            <Icon name="close" size={14} />
          </button>
        )}
      </div>

      <div className="chat-list">
        {temporary && (
          <div className="chat-row-wrap temp active">
            <button className="chat-row" onClick={onTemporary}>
              <span className="t"><Icon name="ghost" size={14} /><span className="tt">{t('Temporary chat')}</span></span>
              <span className="p"><span className="pp">{t('Not saved')}</span></span>
            </button>
          </div>
        )}
        {groups.length === 0 && !temporary && (
          <p className="empty">{query ? t('No matches.') : t('No chats yet.')}</p>
        )}
        {groups.map((g) => (
          <div key={g.label} className="chat-group">
            <div className="chat-group-label">{t(g.label)}</div>
            {g.items.map((c) => (
              <div key={c.id} className={'chat-row-wrap' + (c.id === activeId && !temporary ? ' active' : '')
                + (menu?.id === c.id ? ' menu-open' : '')}>
                {renaming === c.id ? (
                  <input
                    className="rename" autoFocus value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => { onRename(c, draft); setRenaming(null); }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { onRename(c, draft); setRenaming(null); }
                      if (e.key === 'Escape') setRenaming(null);
                    }}
                  />
                ) : (
                  <button className="chat-row" onClick={() => onSelect(c.id)} title={c.title}
                    aria-current={c.id === activeId && !temporary ? 'page' : undefined}>
                    <span className="t">
                      {c.pinned && <Icon name="pin" size={13} />}
                      <span className="tt">{c.title}</span>
                    </span>
                    <span className="p">
                      <span className="pp">{c.snippet ?? c.preview ?? '—'}</span>
                      <span className="d">{stamp(c.updatedAt)}</span>
                    </span>
                  </button>
                )}
                <button
                  className="row-menu-btn" aria-label={t('Chat actions')} title={t('Chat actions')}
                  aria-haspopup="menu" aria-expanded={menu?.id === c.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    const anchor = e.currentTarget;
                    setMenu((cur) => (cur?.id === c.id ? null : { id: c.id, anchor }));
                  }}
                ><Icon name="dots" size={16} /></button>
                {menu?.id === c.id && (
                  <AnchoredMenu anchor={menu.anchor} onClose={() => setMenu(null)} title={c.title}>
                    <MenuItem icon="edit" onClick={() => { setDraft(c.title); setRenaming(c.id); setMenu(null); }}>{t('Rename')}</MenuItem>
                    <MenuItem icon="pin" onClick={() => { onPin(c); setMenu(null); }}>{c.pinned ? t('Unpin') : t('Pin')}</MenuItem>
                    <MenuItem icon="copy" onClick={() => { onCopy(c); setMenu(null); }}>{t('Duplicate')}</MenuItem>
                    <MenuItem icon="archive" onClick={() => { onArchive(c); setMenu(null); }}>{c.archived ? t('Unarchive') : t('Archive')}</MenuItem>
                    <MenuSep />
                    <MenuItem icon="trash" danger onClick={() => { onDelete(c); setMenu(null); }}>{t('Delete')}</MenuItem>
                  </AnchoredMenu>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>

      <div className="chat-side-foot">
        <button className="side-foot-btn" onClick={onOpenMemory}><Icon name="memory" size={17} /><span>{t('Memory')}</span></button>
        <button className="side-foot-btn" onClick={onOpenImport}><Icon name="import" size={17} /><span>{t('Import')}</span></button>
        <button className="side-foot-btn" onClick={onOpenSettings}><Icon name="settings" size={17} /><span>{t('Settings')}</span></button>
      </div>
    </aside>
  );
}

/** Auto-growing textarea used by the composer and the inline message editor. */
export function useAutoGrow(value: string, max = 260) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  }, [value, max]);
  return ref;
}
