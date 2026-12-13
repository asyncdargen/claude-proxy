import { useEffect, useState } from 'react';
import { api, UserDto, UserRef } from './api';
import { Icon, ListSearch, Modal, Pager, usePaged } from './ui';

/*
 * Admin "view as user". The server keeps the impersonation inside the signed session cookie and
 * answers every request as the target, read-only; the UI only has to switch and show it. Both
 * switches reload the page: every section caches what it fetched, and none of that may leak from
 * one identity into the other.
 */

const reloadHome = () => window.location.assign('/');

/** True when the person really signed in holds ADMIN — regardless of whom they are viewing as. */
export const isRealAdmin = (u: UserDto) => !!u.realUser || u.permissions.includes('ADMIN');

export function ViewAsModal({ onClose }: { onClose: () => void }) {
  const [users, setUsers] = useState<UserRef[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const list = usePaged(users ?? [], (u, q) => u.username.toLowerCase().includes(q) || String(u.id) === q, 10);

  useEffect(() => {
    api.viewAsCandidates().then(setUsers).catch((e) => setErr(e.message));
  }, []);

  async function pick(u: UserRef) {
    setBusy(u.id); setErr(null);
    try { await api.startViewAs(u.id); reloadHome(); } catch (e: any) { setErr(e.message); setBusy(null); }
  }

  return (
    <Modal title="View as user" onClose={onClose} footer={<button className="ghost" onClick={onClose}>Cancel</button>}>
      <p className="hint" style={{ marginTop: 0 }}>
        See the panel with this user's permissions and data. Read-only: nothing can be changed on their behalf.
        Other admins are not listed.
      </p>
      <ListSearch value={list.q} onChange={list.setQ} placeholder="Search users…"
        count={users ? `${list.matched} / ${list.total}` : undefined} />
      <div className="viewas-list">
        {users == null && !err && <div className="hint">Loading…</div>}
        {users != null && list.rows.length === 0 && <div className="hint">No users match.</div>}
        {list.rows.map((u) => (
          <button key={u.id} type="button" className="viewas-item" disabled={busy != null} onClick={() => pick(u)}>
            <span className="viewas-name">{u.username}</span>
            <span className="hint">#{u.id}</span>
            {busy === u.id && <span className="hint">…</span>}
          </button>
        ))}
      </div>
      <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
      {err && <div className="err">{err}</div>}
    </Modal>
  );
}

export async function stopViewAs() {
  await api.stopViewAs().catch(() => {});
  reloadHome();
}

/** Pinned above the routed content for as long as the session is viewing as someone. */
export function ViewAsBanner({ user }: { user: UserDto }) {
  const [busy, setBusy] = useState(false);
  if (!user.impersonating) return null;
  return (
    <div className="viewas-banner" role="status">
      <Icon name="users" size={15} />
      <span>
        Viewing as <b>{user.impersonating.username}</b>
        <span className="viewas-ro"> · read-only</span>
        {user.realUser && <span className="viewas-ro"> · signed in as {user.realUser.username}</span>}
      </span>
      <button className="sm" disabled={busy} onClick={() => { setBusy(true); stopViewAs(); }}>Return to admin</button>
    </div>
  );
}
