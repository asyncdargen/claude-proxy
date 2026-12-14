import { useState } from 'react';
import { api, UserDto } from './api';
import { Icon, tNode } from './ui';
import { t } from './i18n';

/*
 * Admin "view as user". The server keeps the impersonation inside the signed session cookie and
 * answers every request as the target, read-only; the UI only has to switch and show it. Both
 * switches reload the page: every section caches what it fetched, and none of that may leak from
 * one identity into the other.
 */

const reloadHome = () => window.location.assign('/');

/** True when the person really signed in holds ADMIN — regardless of whom they are viewing as. */
export const isRealAdmin = (u: UserDto) => !!u.realUser || u.permissions.includes('ADMIN');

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
        {tNode('Viewing as {name}', { name: <b>{user.impersonating.username}</b> })}
        <span className="viewas-ro"> · {t('read-only')}</span>
        {user.realUser && <span className="viewas-ro"> · {t('signed in as {name}', { name: user.realUser.username })}</span>}
      </span>
      <button className="sm" disabled={busy} onClick={() => { setBusy(true); stopViewAs(); }}>{t('Return to admin')}</button>
    </div>
  );
}
