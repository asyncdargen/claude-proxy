import { ReactNode, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AccountDto, api, fmtTokens, fmtUsd, GroupDto, PermissionInfo, PoolStats, RoleDto, RoleLimits, UserDto } from '../api';
import { AccountEditModal, ShareControl } from '../accounts';
import { Check, Icon, ListSearch, Modal, NumberInput, Pager, SortButton, SortCell, SortTh, Switch, usePaged, useSort, Wizard, WizardStep } from '../ui';
import { SkeletonLine, SkeletonTable } from '../Skeleton';
import { PermissionEditor } from '../PermissionEditor';
import { useLiveRefetch } from '../live';
import {
  byRank, describeLimit, inheritedByRole, LIMIT_KINDS, NO_LIMITS, resolveUser, RoleNode, toNode, wouldCycle,
} from '../roles';
import { plural, t } from '../i18n';
import './users.css';

/** Rows per page in both lists: a screenful without scrolling on a laptop. */
export const PAGE_SIZE = 7;

const matchUser = (u: UserDto, q: string) =>
  u.username.toLowerCase().includes(q) || (u.email ?? '').toLowerCase().includes(q) || u.roles.some((r) => r.toLowerCase().includes(q));
const matchRole = (r: RoleDto, q: string) =>
  r.name.toLowerCase().includes(q) || (r.description ?? '').toLowerCase().includes(q);

export function Users({ isAdmin, meId }: { isAdmin: boolean; meId?: number }) {
  const [users, setUsers] = useState<UserDto[] | null>(null);
  const [roles, setRoles] = useState<RoleDto[]>([]);
  const [groups, setGroups] = useState<GroupDto[]>([]);
  const [catalog, setCatalog] = useState<PermissionInfo[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [editing, setEditing] = useState<UserDto | 'new' | null>(null);
  const [editingRole, setEditingRole] = useState<RoleDto | 'new' | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    try {
      const [u, r, g, c] = await Promise.all([
        api.users(), api.roles(), api.groups().catch(() => [] as GroupDto[]),
        api.permissionCatalog().catch(() => null),
      ]);
      setUsers(u); setRoles([...r.roles].sort(byRank)); setGroups(g);
      if (c) { setCatalog(c.permissions); setCategories(c.categories); }
      else setCatalog(r.catalog ?? r.allPermissions.map((p) => ({ name: p, label: p, description: '', category: 'Other' })));
    } catch (e: any) { setErr(e.message); }
  }
  useEffect(() => { load(); }, []);
  // "Spent today" follows the socket: only the user list moves with traffic.
  useLiveRefetch('usage', () => { api.users().then(setUsers).catch(() => {}); }, { fallbackMs: 15_000 });

  if (err) return <div className="err">{err}</div>;
  const ctx: EditorCtx = { roles, groups, catalog, categories };

  return (
    <div className="main-inner">
      <div className="section-head" style={{ marginTop: 0 }}>
        <div><h1>{t('Users & roles')}</h1><p className="sub" style={{ margin: 0 }}>{t('Roles, permissions, pools and daily spend limits.')}</p></div>
        <div className="row wrap">
          {isAdmin && <button className="ghost" onClick={async () => { if (confirm(t("Reset statistics for all users? This can't be undone."))) { const r = await api.resetAllStats(); alert(r.message); load(); } }}>{t('Reset all stats')}</button>}
          <button className="ghost" onClick={() => setEditingRole('new')}>{t('+ New role')}</button>
          <button onClick={() => setEditing('new')}>{t('+ New user')}</button>
        </div>
      </div>

      <h2>{t('Users')}</h2>
      {!users ? <SkeletonTable rows={4} cols={4} /> : <UserList users={users} groups={groups} onOpen={setEditing} onChange={load} canViewAs={isAdmin} meId={meId} />}

      <h2>{t('Roles')}</h2>
      {!users ? (
        <div className="panel" style={{ display: 'grid', gap: 10 }}>
          <SkeletonLine width={140} height={13} />
          <SkeletonLine width="60%" height={11} />
        </div>
      ) : <RoleList roles={roles} groups={groups} onOpen={setEditingRole} />}

      {editing && (
        <UserModal user={editing === 'new' ? null : editing} ctx={ctx} meId={meId}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
      )}
      {editingRole && (
        <RoleModal role={editingRole === 'new' ? null : editingRole} ctx={ctx}
          onClose={() => setEditingRole(null)} onSaved={() => { setEditingRole(null); load(); }} />
      )}
    </div>
  );
}

export interface EditorCtx { roles: RoleDto[]; groups: GroupDto[]; catalog: PermissionInfo[]; categories: string[] }

/* ------------------------------------------------------------------ lists */

export function UserList({ users, groups, onOpen, onChange, canViewAs = false, meId }: {
  users: UserDto[]; groups: GroupDto[]; onOpen: (u: UserDto) => void; onChange: () => void;
  /** Real admin: each row gets an eye that opens the panel as that user (read-only). */
  canViewAs?: boolean; meId?: number;
}) {
  const [viewErr, setViewErr] = useState<string | null>(null);
  async function viewAs(u: UserDto) {
    setViewErr(null);
    try { await api.startViewAs(u.id); window.location.assign('/'); } catch (e: any) { setViewErr(e.message); }
  }
  // the server refuses admins, yourself and disabled users; don't offer what would only fail
  const viewable = (u: UserDto) => canViewAs && u.id !== meId && u.enabled && !u.permissions.includes('ADMIN');
  const groupName = (id: number) => groups.find((g) => g.id === id)?.name ?? `#${id}`;
  const sort = useSort(users, {
    user: (u) => u.username,
    roles: (u) => u.roles.join(', '),
    pools: (u) => (u.allGroups ? 'all groups' : (u.effectiveGroups ?? u.allowedGroups).map(groupName).join(', ')),
    spend: (u) => u.todayCost,
  });
  const list = usePaged(sort.rows, matchUser, PAGE_SIZE);
  return (
    <>
      <div className="list-tools">
        <ListSearch value={list.q} onChange={list.setQ} placeholder={t('Search users, emails, roles…')}
          count={list.q ? t('{n} of {total}', { n: list.matched, total: list.total }) : `${list.total} ${plural(list.total, 'user', 'users', ['пользователь', 'пользователя', 'пользователей'])}`} />
      </div>
      {viewErr && <div className="err" role="alert">{viewErr}</div>}
      {list.rows.length === 0 ? <p className="hint">{t('No users match.')}</p> : (
        // a grid, so the table semantics are spelled out: that's what lets the headers carry aria-sort
        <div className="ulist" role="table" aria-label={t('Users')}>
          <div className="ulist-head" role="row">
            <SortCell k="user" sort={sort}>{t('User')}</SortCell><SortCell k="roles" sort={sort}>{t('Roles')}</SortCell>
            <SortCell k="pools" sort={sort} className="col-groups">{t('Pools')}</SortCell>
            <SortCell k="spend" sort={sort}>{t('Today')} <span className="hint">UTC</span></SortCell>
            <span role="columnheader" className="col-on">{t('On')}</span>
          </div>
          {list.rows.map((u) => {
            const pools = u.allGroups ? <span className="badge accent">{t('all groups')}</span>
              : (u.effectiveGroups ?? u.allowedGroups).length
                ? <div className="pillrow">{(u.effectiveGroups ?? u.allowedGroups).map((g) => <span key={g} className="grouptag">{groupName(g)}</span>)}</div>
                : <span className="hint">{t('ungrouped only')}</span>;
            return (
              <div key={u.id} className="ulist-row" role="row" tabIndex={0}
                onClick={() => onOpen(u)} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(u); }}>
                <span className="col-user" role="cell">
                  <b>{u.username}</b>
                  {u.ssoLinked && <span className="badge accent" title={t('Linked to SSO')}>SSO</span>}
                  {!u.enabled && <span className="badge muted">{t('disabled')}</span>}
                  {u.email && <span className="hint ellipsis">{u.email}</span>}
                </span>
                <span className="col-roles" role="cell">
                  {u.roles.length ? <div className="pillrow">{u.roles.map((r) => <span key={r} className="grouptag">{r}</span>)}</div> : <span className="hint">{t('no roles')}</span>}
                </span>
                <span className="col-groups" role="cell">{pools}</span>
                <span className="col-spend" role="cell">
                  {u.dailyCostLimit == null
                    ? <><b>{fmtUsd(u.todayCost)}</b> <span className="hint">{t('{n} tok', { n: fmtTokens(u.todayInputTokens + u.todayOutputTokens) })}</span></>
                    : <BudgetCell used={u.todayCost} limit={u.dailyCostLimit} />}
                </span>
                <span className="col-on" role="cell" onClick={(e) => e.stopPropagation()}>
                  {viewable(u) && (
                    <button type="button" className="ghost icon viewas-eye" onClick={() => viewAs(u)}
                      title={t('View as {name} (read-only)', { name: u.username })} aria-label={t('View as {name}', { name: u.username })}>
                      <Icon name="eye" size={16} />
                    </button>
                  )}
                  <Switch checked={u.enabled} onChange={async (v) => { await api.updateUser(u.id, { enabled: v }); onChange(); }} />
                </span>
              </div>
            );
          })}
        </div>
      )}
      <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
    </>
  );
}

function poolSummary(r: RoleDto, groups: GroupDto[]): string {
  const eff = r.effective;
  if (r.allGroups || eff?.allGroupsFrom) return t('all groups');
  const ids = eff ? eff.groups.map((g) => g.groupId) : (r.groups ?? []);
  if (!ids.length) return t('ungrouped only');
  return ids.map((id) => groups.find((g) => g.id === id)?.name ?? `#${id}`).join(', ');
}

function limitSummary(r: RoleDto): string {
  const eff = r.effective?.limits ?? [];
  if (!eff.length) return t('no limits');
  return eff.map((l) => `${fmtUsd(l.value)} ${t(l.kind)}`).join(' · ');
}

export function RoleList({ roles, groups, onOpen }: { roles: RoleDto[]; groups: GroupDto[]; onOpen: (r: RoleDto) => void }) {
  // cards, not columns: the sort keys sit in the toolbar instead of a header row
  const sort = useSort(roles, { name: (r) => r.name, rank: (r) => r.rank ?? 0, users: (r) => r.userCount ?? 0 });
  const list = usePaged(sort.rows, matchRole, PAGE_SIZE);
  return (
    <>
      <div className="list-tools">
        <ListSearch value={list.q} onChange={list.setQ} placeholder={t('Search roles…')}
          count={list.q ? t('{n} of {total}', { n: list.matched, total: list.total }) : `${list.total} ${plural(list.total, 'role', 'roles', ['роль', 'роли', 'ролей'])}`} />
        {roles.length > 1 && (
          <div className="sort-bar" role="group" aria-label={t('Sort roles')}>
            <span className="hint">{t('Sort')}</span>
            <SortButton k="name" sort={sort} pressed>{t('Name')}</SortButton>
            <SortButton k="rank" sort={sort} pressed>{t('Rank')}</SortButton>
            <SortButton k="users" sort={sort} pressed>{t('Users')}</SortButton>
          </div>
        )}
      </div>
      {list.rows.length === 0 ? <p className="hint">{t('No roles match.')}</p> : (
        <div className="rlist" role="list">
          {list.rows.map((r) => {
            const n = r.effective?.permissions.length ?? r.permissions.length;
            const admin = (r.effective?.permissions ?? []).some((p) => p.permission === 'ADMIN') || r.permissions.includes('ADMIN');
            return (
              <button key={r.id} type="button" className="rlist-row" role="listitem" onClick={() => onOpen(r)}>
                <span className="rlist-main">
                  <span className="rlist-name"><b>{r.name}</b><span className="badge muted" title={t('Higher rank wins on limits')}>{t('rank {n}', { n: r.rank ?? 0 })}</span>
                    {admin && <span className="badge accent">{t('admin')}</span>}
                    {r.system && <span className="badge muted" title={t("System role, can't be deleted.")}>{t('system')}</span>}</span>
                  {r.description && <span className="hint ellipsis">{r.description}</span>}
                </span>
                <span className="rlist-meta">
                  <span>{admin ? t('all permissions') : `${n} ${plural(n, 'permission', 'permissions', ['право', 'права', 'прав'])}`}</span>
                  <span>{poolSummary(r, groups)}</span>
                  <span>{limitSummary(r)}</span>
                  <span className="hint">{r.userCount ?? 0} {plural(r.userCount ?? 0, 'user', 'users', ['пользователь', 'пользователя', 'пользователей'])}</span>
                </span>
                <Icon name="chevron-down" size={16} />
              </button>
            );
          })}
        </div>
      )}
      <Pager page={list.page} pages={list.pages} onPage={list.setPage} />
    </>
  );
}

function BudgetCell({ used, limit }: { used: number; limit: number }) {
  const frac = limit > 0 ? Math.min(1, used / limit) : 1;
  return (
    <div className="win">
      <div className="win-top"><span><b>{fmtUsd(used)}</b> / {fmtUsd(limit)}</span><span>{Math.round(frac * 100)}%</span></div>
      <div className="bar"><span style={{ width: `${Math.round(frac * 100)}%` }} /></div>
    </div>
  );
}

/* ------------------------------------------------------------------ shared editors */

/** One spend limit: a switch to set it here, the amount, and what applies when it is off. */
function LimitField({ label, hint, on, value, onToggle, onValue, fallback }: {
  label: string; hint: string; on: boolean; value: number; onToggle: (v: boolean) => void; onValue: (v: number) => void; fallback: ReactNode;
}) {
  return (
    <div className="limit-field">
      <div className="limit-head">
        <span><b>{t(label)}</b> <span className="hint">· {t(hint)}</span></span>
        <Switch checked={on} onChange={onToggle} />
      </div>
      {on ? (
        <div className="row">
          <span className="hint">$</span>
          <NumberInput value={value} onChange={onValue} min={0} step={0.5} />
          <span className="hint">{t('per day (UTC)')}</span>
        </div>
      ) : <span className="hint">{fallback}</span>}
    </div>
  );
}

function GroupPicker({ groups, value, onChange, locked }: {
  groups: GroupDto[]; value: number[]; onChange: (v: number[]) => void; locked: Map<number, string[]>;
}) {
  if (!groups.length) return <p className="hint">{t('No account groups. Ungrouped accounts are open to anyone with pool access.')}</p>;
  return (
    <div className="pick-list">
      {groups.map((g) => {
        const from = locked.get(g.id);
        return (
          <div key={g.id} className={`pick-row${from ? ' locked' : ''}`}>
            {from
              ? <span className="check-locked"><Check checked onChange={() => {}} label={`${g.name} (${g.accountCount})`} /></span>
              : <Check checked={value.includes(g.id)} onChange={(on) => onChange(on ? [...value, g.id] : value.filter((x) => x !== g.id))} label={`${g.name} (${g.accountCount})`} />}
            {from && <span className="perm-src">{t('from {source}', { source: from.join(', ') })}</span>}
          </div>
        );
      })}
    </div>
  );
}

const limitOrDefault = (v: number | null | undefined) => v ?? 5;

/* ------------------------------------------------------------------ role dialog */

export function RoleModal({ role, ctx, onClose, onSaved }: { role: RoleDto | null; ctx: EditorCtx; onClose: () => void; onSaved: () => void }) {
  const isNew = role == null;
  // the system administrator role: the server refuses deleting, renaming it or dropping ADMIN
  const isSystem = !!role?.system;
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [rank, setRank] = useState(role?.rank ?? 0);
  const [parents, setParents] = useState<number[]>(role?.parents ?? []);
  const [perms, setPerms] = useState<string[]>(role?.permissions ?? []);
  const [allGroups, setAllGroups] = useState(!!role?.allGroups);
  const [groups, setGroups] = useState<number[]>(role?.groups ?? []);
  const lim = role?.limits ?? NO_LIMITS;
  const [limOn, setLimOn] = useState(() => Object.fromEntries(LIMIT_KINDS.map(({ key, field }) => [key, lim[field] != null])) as Record<string, boolean>);
  const [limVal, setLimVal] = useState(() => Object.fromEntries(LIMIT_KINDS.map(({ key, field }) => [key, limitOrDefault(lim[field])])) as Record<string, number>);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const selfId = role?.id ?? -1;
  const byId = useMemo(() => new Map(ctx.roles.map((r) => [r.id, toNode(r)])), [ctx.roles]);
  const others = ctx.roles.filter((r) => r.id !== selfId);
  const draft: RoleNode = { id: selfId, name: name || t('(this role)'), rank, permissions: perms, parents, allGroups, groups, limits: NO_LIMITS };
  const inherited = inheritedByRole(draft, ctx.roles);
  const lockedPerms = new Map([...inherited.permissions].map(([p, from]) => [p, [from]]));
  const shownLocked = isSystem ? new Map([...lockedPerms, ['ADMIN', [t('system role')]]]) : lockedPerms;
  const lockedGroups = new Map([...inherited.groups].map(([g, from]) => [g, [from]]));

  async function save() {
    setErr(null); setBusy(true);
    const limits: RoleLimits = { ...NO_LIMITS };
    LIMIT_KINDS.forEach(({ key, field }) => { limits[field] = limOn[key] ? limVal[key] : null; });
    const body = {
      name: name.trim(), description, rank, parents,
      permissions: [...new Set([...perms.filter((p) => !lockedPerms.has(p)), ...(isSystem ? ['ADMIN'] : [])])],
      allGroups, groups: groups.filter((g) => !lockedGroups.has(g)), limits,
    };
    try {
      if (isNew) await api.createRole(body); else await api.updateRole(role!.id, body);
      onSaved();
    } catch (e: any) { setErr(e.message); setBusy(false); }
  }
  async function del() {
    if (!role || !confirm(t('Delete role {name}? Its users lose what it grants.', { name: role.name }))) return;
    try { await api.deleteRole(role.id); onSaved(); } catch (e: any) { setErr(e.message); }
  }

  const steps: WizardStep[] = [
    {
      key: 'general', title: t('General'), invalid: name.trim() ? null : t('Name is required'),
      content: (
        <>
          <label className="field"><span>{t('Name')}{isSystem && <span className="hint"> · {t("system role, can't be renamed")}</span>}</span>
            <input value={name} onChange={(e) => setName(e.target.value)} autoFocus={isNew} disabled={isSystem} /></label>
          <label className="field"><span>{t('Description')}</span><input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('What this role is for')} /></label>
          <div className="field">
            <span>{t('Rank')}</span>
            <div className="row"><NumberInput value={rank} onChange={setRank} min={-1000} max={1000} allowNegative /><span className="hint">{t('With several roles, the highest-ranked one that sets a limit wins.')}</span></div>
          </div>
          <div className="field">
            <span>{t('Inherits from')}</span>
            {others.length === 0 ? <p className="hint">{t('No other roles yet.')}</p> : (
              <div className="pick-list">
                {[...others].sort(byRank).map((r) => {
                  const cyc = wouldCycle(selfId, r.id, byId);
                  return (
                    <div key={r.id} className={`pick-row${cyc ? ' locked' : ''}`} title={cyc ? t('{name} already inherits from this role', { name: r.name }) : undefined}>
                      {cyc ? <span className="check-locked"><Check checked={false} onChange={() => {}} label={r.name} /></span>
                        : <Check checked={parents.includes(r.id)} onChange={(on) => setParents(on ? [...parents, r.id] : parents.filter((x) => x !== r.id))} label={r.name} />}
                      <span className="hint">{cyc ? t('rank {n} · would loop', { n: r.rank ?? 0 }) : t('rank {n}', { n: r.rank ?? 0 })}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {isSystem ? <p className="hint">{t("System role, can't be deleted.")}</p>
            : !isNew && <div className="danger-zone"><button type="button" className="sm danger" onClick={del}>{t('Delete role')}</button></div>}
        </>
      ),
    },
    {
      key: 'perms', title: t('Permissions'), hint: t('Inherited ones are locked; change them on the parent role.'),
      content: <PermissionEditor catalog={ctx.catalog} categories={ctx.categories} value={perms} onChange={setPerms} locked={shownLocked} />,
    },
    {
      key: 'pools', title: t('Pools'), hint: t('Account groups this role can use. Ungrouped accounts are always available; the shared pool needs the Shared pool permission.'),
      content: (
        <>
          <div className="limit-field">
            <div className="limit-head"><span><b>{t('All account groups')}</b> <span className="hint">· {t('including future ones')}</span></span>
              {inherited.allGroupsFrom ? <span className="perm-src">{t('from {source}', { source: inherited.allGroupsFrom })}</span> : <Switch checked={allGroups} onChange={setAllGroups} />}
            </div>
          </div>
          {!(allGroups || inherited.allGroupsFrom) && <GroupPicker groups={ctx.groups} value={groups} onChange={setGroups} locked={lockedGroups} />}
        </>
      ),
    },
    {
      key: 'limits', title: t('Spending limits'), hint: t("Daily USD on the shared pool. Off: this role sets none, so a parent's applies."),
      content: (
        <>
          {LIMIT_KINDS.map(({ key, label, hint }) => {
            const inh = inherited.limits[key];
            return (
              <LimitField key={key} label={label} hint={hint} on={limOn[key]} value={limVal[key]}
                onToggle={(v) => setLimOn({ ...limOn, [key]: v })} onValue={(v) => setLimVal({ ...limVal, [key]: v })}
                fallback={inh ? t('Inherits {amount}/day from {role}', { amount: fmtUsd(inh.value), role: inh.from }) : t('No limit from this role')} />
            );
          })}
        </>
      ),
    },
  ];

  return (
    <Modal title={isNew ? t('New role') : t('Role · {name}', { name: role!.name })} onClose={onClose} width={640}>
      <Wizard steps={steps} finishLabel={isNew ? t('Create role') : t('Save')} busy={busy} onFinish={save} onCancel={onClose} error={err} />
    </Modal>
  );
}

/* ------------------------------------------------------------------ user dialog */

export function UserModal({ user, ctx, meId, onClose, onSaved }: {
  user: UserDto | null; ctx: EditorCtx; meId?: number; onClose: () => void; onSaved: () => void;
}) {
  const navigate = useNavigate();
  const isNew = user == null;
  const [username, setUsername] = useState(user?.username ?? '');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState(user?.email ?? '');
  const [enabled, setEnabled] = useState(user?.enabled ?? true);
  const [selRoles, setSelRoles] = useState<string[]>(user?.roles ?? (ctx.roles.some((r) => r.name === 'user') ? ['user'] : []));
  const [extra, setExtra] = useState<string[]>(user?.extraPermissions ?? []);
  const [selGroups, setSelGroups] = useState<number[]>(user?.allowedGroups ?? []);
  const own = user?.individualLimits ?? NO_LIMITS;
  const [limOn, setLimOn] = useState(() => Object.fromEntries(LIMIT_KINDS.map(({ key, field }) => [key, own[field] != null])) as Record<string, boolean>);
  const [limVal, setLimVal] = useState(() => Object.fromEntries(LIMIT_KINDS.map(({ key, field }) => [key, limitOrDefault(own[field])])) as Record<string, number>);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const individual: RoleLimits = { ...NO_LIMITS };
  LIMIT_KINDS.forEach(({ key, field }) => { individual[field] = limOn[key] ? limVal[key] : null; });
  const access = resolveUser(ctx.roles, selRoles, extra, selGroups, individual);
  const rolesOnly = resolveUser(ctx.roles, selRoles, [], [], NO_LIMITS);

  async function save() {
    setErr(null); setBusy(true);
    const extraPermissions = extra.filter((p) => !rolesOnly.fromRoles.has(p));
    const allowedGroups = selGroups.filter((g) => !rolesOnly.groupsFromRoles.has(g));
    try {
      if (isNew) {
        await api.createUser({
          username: username.trim(), password, email: email.trim() || null, roles: selRoles, extraPermissions, allowedGroups,
          dailyCostLimit: individual.dailyCostLimit, dailyRoutingCostLimit: individual.dailyRoutingCostLimit, dailyChatCostLimit: individual.dailyChatCostLimit,
          dailyTotalCostLimit: individual.dailyTotalCostLimit,
        });
      } else {
        const body: any = { roles: selRoles, extraPermissions, allowedGroups, enabled };
        if (username.trim() !== user!.username) body.username = username.trim();
        if (password) body.password = password;
        if (email.trim()) body.email = email.trim(); else body.clearEmail = true;
        if (limOn.proxy) body.dailyCostLimit = limVal.proxy; else body.clearDailyLimit = true;
        if (limOn.routing) body.dailyRoutingCostLimit = limVal.routing; else body.clearRoutingLimit = true;
        if (limOn.chat) body.dailyChatCostLimit = limVal.chat; else body.clearChatLimit = true;
        if (limOn.total) body.dailyTotalCostLimit = limVal.total; else body.clearTotalLimit = true;
        await api.updateUser(user!.id, body);
      }
      onSaved();
    } catch (e: any) { setErr(e.message); setBusy(false); }
  }

  async function act(fn: () => Promise<unknown>, closeAfter = false) {
    setErr(null);
    try { await fn(); if (closeAfter) onSaved(); } catch (e: any) { setErr(e.message); }
  }

  const sortedRoles = [...ctx.roles].sort(byRank);
  const steps: WizardStep[] = [
    {
      key: 'general', title: t('General'),
      invalid: !username.trim() ? t('Username is required') : isNew && !password ? t('Password is required') : null,
      content: (
        <>
          <label className="field"><span>{t('Username')}</span><input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus={isNew} autoComplete="off" /></label>
          <label className="field"><span>{isNew ? t('Password') : t('New password')} {!isNew && <span className="hint">· {t('blank keeps it; a new one signs the user out everywhere')}</span>}</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></label>
          <label className="field"><span>{t('Email')} <span className="hint">· {t('optional; links the first SSO sign-in by verified email, if enabled')}</span></span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          {!isNew && (
            <div className="limit-field">
              <div className="limit-head"><span><b>{t('Enabled')}</b> <span className="hint">· {t('off blocks sign-in and all tokens')}</span></span>
                <Switch checked={enabled} onChange={setEnabled} /></div>
            </div>
          )}
        </>
      ),
    },
    {
      key: 'roles', title: t('Roles'), hint: t('By rank. Permissions and pools add up; each limit comes from the highest-ranked role that sets it.'),
      content: (
        <>
          {sortedRoles.length === 0 ? <p className="hint">{t('No roles yet.')}</p> : (
            <div className="pick-list">
              {sortedRoles.map((r) => (
                <div key={r.id} className="pick-row">
                  <Check checked={selRoles.includes(r.name)} onChange={(on) => setSelRoles(on ? [...selRoles, r.name] : selRoles.filter((x) => x !== r.name))}
                    label={<><b>{r.name}</b>{r.description && <span className="hint"> · {r.description}</span>}</>} />
                  <span className="hint">{t('rank {n}', { n: r.rank ?? 0 })}</span>
                </div>
              ))}
            </div>
          )}
          <div className="limit-summary">
            {LIMIT_KINDS.map(({ key, label }) => (
              <div key={key}><span className="hint">{t(label)}</span><span>{describeLimit(rolesOnly.limits[key], fmtUsd)}</span></div>
            ))}
          </div>
        </>
      ),
    },
    {
      key: 'perms', title: t('Extra permissions'), hint: t('Added to the roles. Role permissions are locked.'),
      content: <PermissionEditor catalog={ctx.catalog} categories={ctx.categories} value={extra} onChange={setExtra} locked={rolesOnly.fromRoles} />,
    },
    {
      key: 'pools', title: t('Pools'),
      hint: t('Extra account groups on top of the roles. Ungrouped accounts are always available.'),
      content: access.allGroupsSource
        ? <p className="hint"><span className="badge accent">{t('all groups')}</span> {t('from {source}: every account group is available.', { source: access.allGroupsSource === 'individual' ? t('individual') : access.allGroupsSource })}</p>
        : <GroupPicker groups={ctx.groups} value={selGroups} onChange={setSelGroups} locked={rolesOnly.groupsFromRoles} />,
    },
    {
      key: 'limits', title: t('Individual limits'), hint: t('Overrides the roles. Off: the roles decide.'),
      content: (
        <>
          {LIMIT_KINDS.map(({ key, label, hint }) => (
            <LimitField key={key} label={label} hint={hint} on={limOn[key]} value={limVal[key]}
              onToggle={(v) => setLimOn({ ...limOn, [key]: v })} onValue={(v) => setLimVal({ ...limVal, [key]: v })}
              fallback={t('Effective: {limit}', { limit: describeLimit(rolesOnly.limits[key], fmtUsd) })} />
          ))}
        </>
      ),
    },
  ];
  if (!isNew) {
    const u = user!;
    steps.push({
      key: 'actions', title: t('Actions'),
      content: (
        <div className="action-list">
          <div><span><b>{t('Statistics')}</b><span className="hint">{t('Spend, tokens and requests.')}</span></span>
            <button type="button" className="sm ghost" onClick={() => navigate(`/user-stats/${u.id}`)}>{t('Open stats')}</button></div>
          <div><span><b>{t('Personal accounts')}</b><span className="hint">{t('Accounts this user added.')}</span></span>
            <button type="button" className="sm ghost" onClick={() => setAccountsOpen(true)}>{t('Manage')}</button></div>
          <div><span><b>{t('Reset statistics')}</b><span className="hint">{t("Clears their history, including today's spend.")}</span></span>
            <button type="button" className="sm ghost" onClick={() => { if (confirm(t("Reset {name}'s statistics?", { name: u.username }))) act(async () => alert((await api.resetUserStats(u.id)).message)); }}>{t('Reset')}</button></div>
          {u.ssoLinked && <div><span><b>{t('Unlink SSO')}</b><span className="hint">{t('The next SSO sign-in goes through linking again.')}</span></span>
            <button type="button" className="sm ghost" onClick={() => { if (confirm(t("Unlink {name}'s SSO identity?", { name: u.username }))) act(() => api.unlinkUserSso(u.id), true); }}>{t('Unlink')}</button></div>}
          {u.id !== meId && u.enabled && <div><span><b>{t('Offboard')}</b><span className="hint">{t('Disable, sign out and delete all tokens.')}</span></span>
            <button type="button" className="sm danger" onClick={() => {
              if (confirm(t('Offboard {name}? This disables them, signs them out and deletes all their tokens.', { name: u.username })))
                act(async () => { const r = await api.offboardUser(u.id); alert(t('Offboarded: {proxy} proxy and {routing} routing tokens revoked.', { proxy: r.proxyTokensRevoked, routing: r.routingTokensRevoked })); }, true);
            }}>{t('Offboard')}</button></div>}
          {u.id !== meId && <div><span><b>{t('Delete user')}</b><span className="hint">{t('Removes the user, their tokens and personal accounts.')}</span></span>
            <button type="button" className="sm danger" onClick={() => { if (confirm(t('Delete {name}?', { name: u.username }))) act(() => api.deleteUser(u.id), true); }}>{t('Delete')}</button></div>}
        </div>
      ),
    });
  }

  return (
    <Modal title={isNew ? t('New user') : t('User · {name}', { name: user!.username })} onClose={onClose} width={680}>
      <Wizard steps={steps} finishLabel={isNew ? t('Create user') : t('Save')} busy={busy} onFinish={save} onCancel={onClose} error={err} />
      {accountsOpen && user && <UserAccountsModal user={user} onClose={() => setAccountsOpen(false)} />}
    </Modal>
  );
}

/** Admin oversight of one user's personal accounts (view + edit + enable/disable + delete). */
function UserAccountsModal({ user, onClose }: { user: UserDto; onClose: () => void }) {
  const [stats, setStats] = useState<PoolStats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState<AccountDto | null>(null);

  async function load() { try { setStats(await api.userAccounts(user.id)); } catch (e: any) { setErr(e.message); } }
  useEffect(() => { load(); }, []);

  async function toggle(a: AccountDto, v: boolean) { setStats(await api.updateUserAccount(user.id, a.id, { enabled: v })); }
  async function share(a: AccountDto, until: string | null) { try { setErr(null); setStats(await api.shareUserAccount(user.id, a.id, until)); } catch (e: any) { setErr(e.message); } }
  const pct = (f: number | null | undefined) => (f != null ? `${Math.round(f * 100)}%` : '—');
  const sort = useSort(stats?.accounts ?? [], {
    prio: (a) => a.priority, name: (a) => a.name, type: (a) => a.type,
    five: (a) => (a.type === 'API_KEY' ? null : a.fiveHour?.usageFraction),
    weekly: (a) => (a.type === 'API_KEY' ? null : a.weekly?.usageFraction), cost: (a) => a.totalCost,
  });

  return (
    <Modal title={t('{name} · personal accounts', { name: user.username })} onClose={onClose} width={640}
      footer={<button className="ghost" onClick={onClose}>{t('Close')}</button>}>
      {err && <div className="err">{err}</div>}
      {!stats ? <SkeletonTable rows={3} cols={5} />
        : stats.accounts.length === 0 ? <p className="hint">{t('This user has no personal accounts.')}</p> : (
          <div className="tablewrap">
            <table>
              <thead><tr><SortTh k="prio" sort={sort} className="num">{t('Prio')}</SortTh><SortTh k="name" sort={sort}>{t('Name')}</SortTh>
                <SortTh k="type" sort={sort}>{t('Type')}</SortTh><SortTh k="five" sort={sort} className="num">5h</SortTh>
                <SortTh k="weekly" sort={sort} className="num">{t('Weekly')}</SortTh><SortTh k="cost" sort={sort} className="num">{t('Cost')}</SortTh>
                <th>{t('On')}</th><th><span className="sr-only">{t('Actions')}</span></th></tr></thead>
              <tbody>
                {sort.rows.map((a) => (
                  <tr key={a.id}>
                    <td className="num">{a.priority}</td>
                    <td><b>{a.name}</b></td>
                    <td><span className="badge muted">{a.type.toLowerCase()}</span></td>
                    <td className="num">{a.type === 'API_KEY' ? <span className="hint">{t('n/a')}</span> : pct(a.fiveHour?.usageFraction)}</td>
                    <td className="num">{a.type === 'API_KEY' ? <span className="hint">{t('n/a')}</span> : pct(a.weekly?.usageFraction)}</td>
                    <td className="num">{fmtUsd(a.totalCost)}</td>
                    <td><Switch checked={a.enabled} onChange={(v) => toggle(a, v)} /></td>
                    <td>
                      <div className="row">
                        <ShareControl a={a} onShare={(u) => share(a, u)} />
                        <button className="sm" onClick={() => setEditing(a)}>{t('Edit')}</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      {editing && (
        <AccountEditModal a={editing} groups={[]} scope="personal"
          update={(id, b) => api.updateUserAccount(user.id, id, b)}
          onClose={() => setEditing(null)} onSaved={(s) => { setStats(s); setEditing(null); }}
          onDelete={async () => setStats(await api.deleteUserAccount(user.id, editing.id))} />
      )}
    </Modal>
  );
}
