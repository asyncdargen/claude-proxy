import { useEffect, useState } from 'react';
import { AccountDto, api, GroupDto, has, PoolStats, UserDto } from '../api';
import { AccountEditModal, AccountsTable, AddAccountModal, globalAccountApi, GroupsModal, PoolCards, RefreshAllConfirm, bulkRefreshMs } from '../accounts';
import { SkeletonCards, SkeletonTable } from '../Skeleton';
import { WindowAttributionBlock } from './WindowAttribution';
import { LimitEvent, UsageEvent as LiveUsageEvent, useLiveRefetch, useLiveTopic } from '../live';

export function Dashboard({ user }: { user: UserDto }) {
  const [stats, setStats] = useState<PoolStats | null>(null);
  const [groups, setGroups] = useState<GroupDto[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [refreshingUntil, setRefreshingUntil] = useState(0);
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const [editing, setEditing] = useState<AccountDto | null>(null);
  const [adding, setAdding] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const canViewAccounts = has(user, 'ACCOUNTS_VIEW');
  const canManage = canViewAccounts && has(user, 'ACCOUNTS_MANAGE');
  const refreshing = refreshingUntil > Date.now();

  // The `pool` topic pushes this very payload (GET /api/accounts) on every change; polled every 5s
  // while the socket is down. Writes below set the answer they get back until the next push.
  const pool = useLiveTopic<PoolStats>('pool', api.accounts, 5000, canViewAccounts);
  useEffect(() => { if (pool.data) { setStats(pool.data); setErr(null); } }, [pool.data]);
  useEffect(() => { if (pool.error) setErr(pool.error); }, [pool.error]);
  // Groups change only through the groups dialog, which hands its result back.
  useEffect(() => {
    if (canViewAccounts) api.groups().then(setGroups).catch(() => {});
  }, [canViewAccounts]);

  // The server probes in the background, one account at a time; pool pushes show readings landing.
  async function refreshAll() {
    const n = stats?.accounts.length ?? 0;
    setRefreshingUntil(Date.now() + bulkRefreshMs(n));
    try { setStats(await api.refreshAll()); } catch (e: any) { setErr(e.message); setRefreshingUntil(0); }
  }
  useEffect(() => {
    if (!refreshing) return;
    const t = setTimeout(() => setRefreshingUntil(0), refreshingUntil - Date.now());
    return () => clearTimeout(t);
  }, [refreshingUntil]);
  async function toggle(a: AccountDto, v: boolean) { setStats(await api.updateAccount(a.id, { enabled: v })); }
  async function del(a: AccountDto) { if (confirm(`Delete account "${a.name}"?`)) { await api.deleteAccount(a.id); setStats(await api.accounts()); } }
  async function refreshOne(a: AccountDto) { setStats(await api.refreshOne(a.id)); }

  return (
    <div className="main-inner">
      <div className="page-head">
        <div>
          <h1>Dashboard</h1>
          <p className="sub">Live account pool.</p>
        </div>
        <div className="page-actions">
          {canManage && <button onClick={() => setAdding(true)}>+ Add account</button>}
          {canManage && <button className="ghost" onClick={() => setGroupsOpen(true)}>Edit groups</button>}
          {canViewAccounts && <button className="ghost" disabled={refreshing || !stats} onClick={() => setConfirmRefresh(true)}>{refreshing ? 'Refreshing…' : '↻ Refresh limits'}</button>}
        </div>
      </div>

      {canViewAccounts && err && <div className="err" role="alert">Account pool: {err}</div>}
      {/* the cards are the shared pool only — personal accounts never count toward global figures */}
      {canViewAccounts && (!stats ? (!err && <SkeletonCards n={4} />) : <PoolCards stats={stats} scope="global" />)}
      {has(user, 'STATS_VIEW_WINDOW_ATTRIBUTION') && <WindowAttributionBlock user={user} />}
      {canViewAccounts && (!stats ? (!err && <><h2>Shared accounts</h2><SkeletonTable rows={5} cols={6} /></>) : (
        <>
          <h2>Shared accounts</h2>
          <AccountsTable accounts={stats.accounts} activeAccountId={stats.activeAccountId} groups={groups} showGroup canManage={canManage}
            onEdit={setEditing} onToggle={toggle} onDelete={del} onRefreshOne={refreshOne} />
        </>
      ))}
      {(has(user, 'USERS_MANAGE') || has(user, 'ADMIN')) && <UserAccountsSection activeAccountId={stats?.activeAccountId ?? null} />}

      {confirmRefresh && stats && (
        <RefreshAllConfirm count={stats.accounts.length} onConfirm={refreshAll} onClose={() => setConfirmRefresh(false)} />
      )}
      {canManage && editing && (
        <AccountEditModal a={editing} groups={groups} scope="global" update={api.updateAccount} accountApi={globalAccountApi}
          onClose={() => setEditing(null)} onSaved={(s) => { setStats(s); setEditing(null); }} />
      )}
      {canManage && adding && (
        <AddAccountModal scope="global" groups={groups} accountApi={globalAccountApi}
          onClose={() => setAdding(false)} onDone={setStats} />
      )}
      {canManage && groupsOpen && (
        <GroupsModal groups={groups} onChange={setGroups} onAccountsChange={setStats} onClose={() => setGroupsOpen(false)} />
      )}
    </div>
  );
}

/**
 * Every user's personal accounts, for admins. A table only: these accounts stay out of the pool
 * cards above. Writes go through the per-user oversight endpoints (`/api/users/{id}/accounts/…`),
 * the same ones the Users page uses, so ownership is enforced in one place.
 */
function UserAccountsSection({ activeAccountId }: { activeAccountId: number | null }) {
  const [accounts, setAccounts] = useState<AccountDto[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState<AccountDto | null>(null);

  async function load() {
    try { setAccounts((await api.personalAccounts()).accounts); setErr(null); } catch (e: any) { setErr(e.message); }
  }
  useEffect(() => { load(); }, []);
  // Readings change on limit updates of these accounts, spend on new usage; 15s polls while the
  // socket is down. A limits event for a shared account can't change this table.
  useLiveRefetch<LimitEvent | LiveUsageEvent>(['limits', 'usage'], load, {
    fallbackMs: 15_000, minGapMs: 5_000,
    filter: (e) => !('accountId' in e) || !accounts || accounts.some((a) => a.id === e.accountId),
  });

  const owner = (a: AccountDto) => a.ownerId!;
  async function act(fn: () => Promise<unknown>) {
    try { await fn(); setErr(null); } catch (e: any) { setErr(e.message); }
    await load();
  }

  return (
    <>
      <h2>User accounts</h2>
      <p className="hint" style={{ marginTop: -6 }}>Personal accounts of every user. Not counted in the pool figures above — lent ones included, they serve shared traffic but stay on their owner’s books.</p>
      {err && <div className="err" role="alert">User accounts: {err}</div>}
      {!accounts ? (!err && <SkeletonTable rows={3} cols={7} />) : (
        <AccountsTable accounts={accounts} activeAccountId={activeAccountId} groups={[]} showGroup={false} showOwner canManage
          emptyText="No user has a personal account."
          onEdit={setEditing}
          onToggle={(a, v) => act(() => api.updateUserAccount(owner(a), a.id, { enabled: v }))}
          onDelete={(a) => { if (confirm(`Delete ${a.ownerName ?? 'the user'}'s account "${a.name}"?`)) act(() => api.deleteUserAccount(owner(a), a.id)); }}
          onRefreshOne={(a) => act(() => api.refreshUserAccount(owner(a), a.id))}
          onShare={(a, until) => act(() => api.shareUserAccount(owner(a), a.id, until))} />
      )}
      {editing && (
        <AccountEditModal a={editing} groups={[]} scope="personal"
          update={(id, b) => api.updateUserAccount(owner(editing), id, b)}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
      )}
    </>
  );
}
