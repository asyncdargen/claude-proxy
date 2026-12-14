import { useEffect, useState } from 'react';
import { AccountDto, api, has, PoolStats, UserDto } from '../api';
import { AccountEditModal, AccountsTable, AddAccountModal, PoolCards, personalAccountApi, RefreshAllConfirm, bulkRefreshMs } from '../accounts';
import { Segmented } from '../ui';
import { SkeletonCards, SkeletonTable } from '../Skeleton';
import { useLiveTopic } from '../live';
import { t } from '../i18n';


export function MyAccounts({ user, onUserChange }: { user: UserDto; onUserChange: (u: UserDto) => void }) {
  const [stats, setStats] = useState<PoolStats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const [editing, setEditing] = useState<AccountDto | null>(null);
  const [adding, setAdding] = useState(false);

  const canToggleOrder = has(user, 'ACCOUNTS_ORDER_TOGGLE');
  const canUseGlobal = has(user, 'POOL_GLOBAL_USE');

  // The `my-accounts` topic pushes GET /api/my/accounts on every change (5s polls while the
  // socket is down); writes below show their own answer until the next push.
  const mine = useLiveTopic<PoolStats>('my-accounts', api.myAccounts, 5000);
  useEffect(() => { if (mine.data) setStats(mine.data); }, [mine.data]);
  // a failed first load replaces the page, as before; a later failed refresh keeps what's shown
  useEffect(() => { if (mine.error && !mine.data) setErr(mine.error); }, [mine.error, mine.data]);

  // Live view of the shared pool a user routes through (headroom + nearest reset), same as the
  // Dashboard — the same `pool` topic. Only for users allowed to use it.
  const globalStats = useLiveTopic<PoolStats>('pool', api.globalPool, 5000, canUseGlobal).data ?? null;

  // The server probes in the background, one account at a time; the topic pushes each reading as
  // it lands, so this only times the button's busy state.
  async function refreshAll() {
    const n = stats?.accounts.length ?? 0;
    setRefreshing(true);
    try { setStats(await api.refreshMyAll()); setRefreshUntil(Date.now() + bulkRefreshMs(n)); }
    catch (e: any) { setShareErr(e.message); setRefreshing(false); }
  }
  const [refreshUntil, setRefreshUntil] = useState(0);
  useEffect(() => {
    if (!refreshUntil) return;
    const t = setTimeout(() => { setRefreshUntil(0); setRefreshing(false); }, Math.max(0, refreshUntil - Date.now()));
    return () => clearTimeout(t);
  }, [refreshUntil]);
  async function setOrder(preferGlobal: boolean) {
    try { onUserChange(await api.setAccountOrder(preferGlobal)); } catch (e: any) { setErr(e.message); }
  }
  async function toggle(a: AccountDto, v: boolean) { setStats(await api.updateMyAccount(a.id, { enabled: v })); }
  async function refreshOne(a: AccountDto) { setStats(await api.refreshMyOne(a.id)); }
  const [shareErr, setShareErr] = useState<string | null>(null);
  async function share(a: AccountDto, until: string | null) {
    try { setShareErr(null); setStats(await api.shareMyAccount(a.id, until)); } catch (e: any) { setShareErr(e.message); }
  }

  if (err) return <div className="err">{err}</div>;

  return (
    <div className="main-inner">
      <div className="page-head">
        <div>
          <h1>{t('My Accounts')}</h1>
          <p className="sub">
            {user.preferGlobalPool
              ? t('Your personal accounts. Used after the shared pool, not in global stats.')
              : t('Your personal accounts. Tried before the shared pool, not in global stats.')}
          </p>
        </div>
        <div className="page-actions">
          <label className="order-toggle" title={canToggleOrder ? undefined : t('Routing order is set by your role')}>
            <span className="hint">{t('Try first')}</span>
            <Segmented<'personal' | 'global'>
              disabled={!canToggleOrder}
              value={user.preferGlobalPool ? 'global' : 'personal'}
              onChange={(v) => setOrder(v === 'global')}
              options={[{ value: 'personal', label: t('Personal') }, { value: 'global', label: t('Global pool') }]} />
          </label>
          <button onClick={() => setAdding(true)}>{t('+ Add account')}</button>
          <button className="ghost" disabled={refreshing || !stats} onClick={() => setConfirmRefresh(true)}>{refreshing ? t('Refreshing…') : t('↻ Refresh limits')}</button>
        </div>
      </div>

      {!stats ? (<><SkeletonCards n={3} /><h2>{t('Accounts by priority')}</h2><SkeletonTable rows={3} cols={6} /></>) : (
        <>
          {shareErr && <div className="err" role="alert">{shareErr}</div>}
          <PoolCards stats={stats} scope="personal" shared={canUseGlobal ? globalStats : null} />
          <h2>{t('Accounts by priority')}</h2>
          <AccountsTable accounts={stats.accounts} activeAccountId={stats.activeAccountId} groups={[]} showGroup={false} canManage
            onEdit={setEditing} onToggle={toggle} onRefreshOne={refreshOne} onShare={share} />
        </>
      )}

      {confirmRefresh && stats && (
        <RefreshAllConfirm count={stats.accounts.length} onConfirm={refreshAll} onClose={() => setConfirmRefresh(false)} />
      )}

      {editing && (
        <AccountEditModal a={editing} groups={[]} scope="personal" update={api.updateMyAccount} accountApi={personalAccountApi}
          onClose={() => setEditing(null)} onSaved={(s) => { setStats(s); setEditing(null); }}
          onDelete={async () => { await api.deleteMyAccount(editing.id); setStats(await api.myAccounts()); }} />
      )}
      {adding && (
        <AddAccountModal scope="personal" groups={[]} accountApi={personalAccountApi}
          onClose={() => setAdding(false)} onDone={setStats} />
      )}
    </div>
  );
}
