import { lazy, Suspense, useEffect, useState } from 'react';
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { api, has, UserDto } from './api';
import { Icon, IconButton, Modal, ThemeToggle } from './ui';
import { SkeletonLine } from './Skeleton';
import { Login } from './pages/Login';
import { PageSkeleton } from './Skeleton';
import { forgetSso, SESSION_EXPIRED_EVENT } from './ssoAuto';
import { SidebarClock } from './SidebarClock';
import { LiveIndicator } from './LiveIndicator';
import { isRealAdmin, stopViewAs, ViewAsBanner, ViewAsModal } from './ViewAs';

// Every section is its own chunk: the first paint (login, or the shell around one page) must not
// wait for the chat's markdown renderer and highlighter or the chart-heavy admin pages. Login and
// the shell stay in the entry chunk — they are what a cold load shows first.
const Chat = lazy(() => import('./pages/Chat').then((m) => ({ default: m.Chat })));
const Dashboard = lazy(() => import('./pages/Dashboard').then((m) => ({ default: m.Dashboard })));
const MyAccounts = lazy(() => import('./pages/MyAccounts').then((m) => ({ default: m.MyAccounts })));
const Users = lazy(() => import('./pages/Users').then((m) => ({ default: m.Users })));
const Tokens = lazy(() => import('./pages/Tokens').then((m) => ({ default: m.Tokens })));
const RoutingTokens = lazy(() => import('./pages/RoutingTokens').then((m) => ({ default: m.RoutingTokens })));
const ModelPricing = lazy(() => import('./pages/ModelPricing').then((m) => ({ default: m.ModelPricing })));
const Stats = lazy(() => import('./pages/Stats').then((m) => ({ default: m.Stats })));
const MyStats = lazy(() => import('./pages/MyStats').then((m) => ({ default: m.MyStats })));
const UserStats = lazy(() => import('./pages/UserStats').then((m) => ({ default: m.UserStats })));
const Settings = lazy(() => import('./pages/Settings').then((m) => ({ default: m.Settings })));

interface NavDef {
  path: string;
  label: string;
  icon: string;
  perm?: string;
  anyPerm?: string[];
}

const NAV: NavDef[] = [
  { path: '/chat', label: 'Chat', icon: 'chat', perm: 'CHAT_USE' },
  { path: '/dashboard', label: 'Dashboard', icon: 'dashboard', anyPerm: ['ACCOUNTS_VIEW', 'STATS_VIEW_WINDOW_ATTRIBUTION'] },
  { path: '/my/accounts', label: 'My Accounts', icon: 'accounts', perm: 'ACCOUNTS_OWN_MANAGE' },
  { path: '/my/stats', label: 'My Stats', icon: 'mystats', perm: 'STATS_VIEW_OWN' },
  { path: '/stats', label: 'Statistics', icon: 'stats', anyPerm: ['STATS_VIEW', 'STATS_VIEW_RECENT', 'STATS_VIEW_ACCOUNTS'] },
  { path: '/tokens', label: 'Proxy Tokens', icon: 'tokens', perm: 'PROXY_USE' },
  { path: '/routing', label: 'API Routing', icon: 'routing', perm: 'ROUTING_USE' },
  { path: '/pricing', label: 'Models & Pricing', icon: 'pricing', perm: 'ADMIN' },
  { path: '/users', label: 'Users & Roles', icon: 'users', perm: 'USERS_MANAGE' },
  { path: '/settings', label: 'Settings', icon: 'settings', perm: 'ADMIN' },
];

const navAllowed = (u: UserDto, n: NavDef) =>
  (!n.perm || has(u, n.perm)) && (!n.anyPerm || n.anyPerm.some((p) => has(u, p)));

/** First section the user is allowed to see — the landing target for `/` and unknown paths. */
function firstAllowedPath(u: UserDto): string {
  return NAV.find((n) => navAllowed(u, n))?.path ?? '/tokens';
}

export function App() {
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [autoSso, setAutoSso] = useState(false);

  // An API call found the session gone: show the login screen (which may re-start SSO itself).
  useEffect(() => {
    const onExpired = () => {
      setAutoSso(true);
      setUser(null);
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api.me(controller.signal).then((u) => {
      if (controller.signal.aborted) return;
      // An SSO error from an abandoned attempt is moot once a session exists: drop it from the URL.
      const params = new URLSearchParams(window.location.search);
      if (params.has('sso_error')) {
        params.delete('sso_error');
        const rest = params.toString();
        window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash);
      }
      setUser(u);
    }).catch(() => {
      if (!controller.signal.aborted) setUser(null);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, []);

  function updateUser(next: UserDto | null) {
    setAutoSso(false);
    setUser(next);
  }

  // session probe: neutral card placeholder — we don't yet know whether this lands on the
  // login form or the app shell, so don't pre-draw either one
  if (loading) return (
    <div className="login-wrap">
      <div className="panel login-card" style={{ display: 'grid', gap: 14 }}>
        <SkeletonLine width={132} height={18} />
        <SkeletonLine height={34} />
        <SkeletonLine height={34} />
        <SkeletonLine width={104} height={34} />
      </div>
    </div>
  );
  if (!user) return <Login onLogin={updateUser} autoSso={autoSso} />;

  return (
    <BrowserRouter>
      <Shell user={user} setUser={updateUser} />
    </BrowserRouter>
  );
}

/** The authenticated app shell: sidebar, topbar, and the routed section content. */
function Shell({ user, setUser }: { user: UserDto; setUser: (u: UserDto | null) => void }) {
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('cp-sidebar-collapsed') === '1'; } catch { return false; }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [viewAsOpen, setViewAsOpen] = useState(false);

  // Close the mobile drawer whenever the route changes.
  useEffect(() => { setDrawerOpen(false); }, [location.pathname]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawerOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function toggleCollapsed() {
    setCollapsed((c) => {
      const n = !c;
      try { localStorage.setItem('cp-sidebar-collapsed', n ? '1' : '0'); } catch { /* ignore */ }
      return n;
    });
  }

  async function logout() {
    // Explicit logout: the login screen must not bounce straight back into SSO.
    forgetSso();
    await api.logout().catch(() => {});
    setUser(null);
  }

  const allowed = NAV.filter((n) => navAllowed(user, n));
  // prefix match so nested paths keep their section's label; the per-user stats view
  // (/user-stats/5, opened from the Users list) belongs to the Users section
  const active = NAV.find((n) => location.pathname === n.path || location.pathname.startsWith(n.path + '/'))
    ?? (location.pathname.startsWith('/user-stats') ? NAV.find((n) => n.path === '/users') : undefined);
  const activeLabel = active?.label ?? 'claude-proxy';
  const landing = firstAllowedPath(user);
  // The chat owns its own scrolling and fills the viewport; the shell must not pad or scroll it.
  const isChat = location.pathname.startsWith('/chat');

  return (
    <div className={'app' + (collapsed ? ' collapsed' : '') + (drawerOpen ? ' drawer-open' : '') + (isChat ? ' chat-route' : '')}>
      <div className="scrim" onClick={() => setDrawerOpen(false)} />

      <aside className="sidebar">
        <div className="brand">
          <span className="dot" style={{ color: '#fdf3ea' }}><Icon name="sparkle" size={13} /></span>
          <span className="name">claude-proxy</span>
        </div>
        <nav>
          {allowed.map((n) => (
            <NavLink
              key={n.path}
              to={n.path}
              className={({ isActive }) => 'navitem' + (isActive ? ' active' : '')}
              title={collapsed ? n.label : undefined}
            >
              <Icon name={n.icon} />
              <span className="label">{n.label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="spacer" />
        <div className="sidebar-foot">
          <ThemeToggle />
          {user.impersonating ? (
            <button className="sm viewas-btn returning" onClick={() => stopViewAs()} title="Return to admin">
              <Icon name="users" size={15} /><span className="label">Return to admin</span>
            </button>
          ) : isRealAdmin(user) && (
            <button className="ghost sm viewas-btn" onClick={() => setViewAsOpen(true)} title="View as user…">
              <Icon name="users" size={15} /><span className="label">View as user…</span>
            </button>
          )}
          <div className="userbox">
            {user.impersonating ? <>Viewing as <b>{user.username}</b></> : <>Signed in as <b>{user.username}</b></>}
            <br />
            <span>{user.roles.join(', ') || 'no roles'}</span>
          </div>
          <SidebarClock />
          <LiveIndicator />
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <button className="ghost sm settings-btn" onClick={() => setProfileOpen(true)} title="Settings">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="settings" size={15} /><span className="settings-label">Settings</span>
              </span>
            </button>
            <IconButton className="collapse-btn" icon={collapsed ? 'expand' : 'collapse'}
              onClick={toggleCollapsed} label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} />
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <IconButton icon="menu" onClick={() => setDrawerOpen(true)} label="Open menu" />
          <span className="tb-brand">{activeLabel}</span>
          <div className="right"><ThemeToggle /></div>
        </header>
        <ViewAsBanner user={user} />
        <div className={'main-scroll' + (isChat ? ' full' : '')}>
          {/* a section whose chunk is still on the wire shows its outline, not a blank pane */}
          <Suspense fallback={<PageSkeleton chat={isChat} />}>
          <Routes>
            <Route path="/chat" element={<RequirePerm user={user} perm="CHAT_USE"><Chat onOpenNav={() => setDrawerOpen(true)} /></RequirePerm>} />
            <Route path="/chat/:id" element={<RequirePerm user={user} perm="CHAT_USE"><Chat onOpenNav={() => setDrawerOpen(true)} /></RequirePerm>} />
            <Route path="/dashboard" element={<RequirePerm user={user} anyPerm={['ACCOUNTS_VIEW', 'STATS_VIEW_WINDOW_ATTRIBUTION']}><Dashboard user={user} /></RequirePerm>} />
            <Route path="/my/accounts" element={<RequirePerm user={user} perm="ACCOUNTS_OWN_MANAGE"><MyAccounts user={user} onUserChange={setUser} /></RequirePerm>} />
            <Route path="/my/stats" element={<RequirePerm user={user} perm="STATS_VIEW_OWN"><MyStats canReset={has(user, 'STATS_RESET_OWN')} /></RequirePerm>} />
            <Route path="/stats" element={<RequirePerm user={user} anyPerm={['STATS_VIEW', 'STATS_VIEW_RECENT', 'STATS_VIEW_ACCOUNTS']}><Stats user={user} /></RequirePerm>} />
            <Route path="/tokens" element={<RequirePerm user={user} perm="PROXY_USE"><Tokens /></RequirePerm>} />
            <Route path="/routing" element={<RequirePerm user={user} perm="ROUTING_USE"><RoutingTokens /></RequirePerm>} />
            <Route path="/pricing" element={<RequirePerm user={user} perm="ADMIN"><ModelPricing /></RequirePerm>} />
            <Route path="/user-stats/:id" element={<RequirePerm user={user} perm="USERS_MANAGE"><UserStats /></RequirePerm>} />
            <Route path="/users" element={<RequirePerm user={user} perm="USERS_MANAGE"><Users isAdmin={has(user, 'ADMIN')} meId={user.id} /></RequirePerm>} />
            <Route path="/settings" element={<RequirePerm user={user} perm="ADMIN"><Settings /></RequirePerm>} />
            <Route path="*" element={<Navigate to={landing} replace />} />
          </Routes>
          </Suspense>
        </div>
      </div>

      {viewAsOpen && <ViewAsModal onClose={() => setViewAsOpen(false)} />}
      {profileOpen && <ProfileModal user={user} onClose={() => setProfileOpen(false)} onSaved={setUser} onLogout={logout} />}
    </div>
  );
}

/** Redirects to the user's first allowed section when they lack permission for a route. */
function RequirePerm({ user, perm, anyPerm, children }: { user: UserDto; perm?: string; anyPerm?: string[]; children: JSX.Element }) {
  const ok = (!perm || has(user, perm)) && (!anyPerm || anyPerm.some((p) => has(user, p)));
  return ok ? children : <Navigate to={firstAllowedPath(user)} replace />;
}

/** Self-service settings: change your own username/password, and log out. */
function ProfileModal({ user, onClose, onSaved, onLogout }: { user: UserDto; onClose: () => void; onSaved: (u: UserDto) => void; onLogout: () => void }) {
  const [username, setUsername] = useState(user.username);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [current, setCurrent] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState(false);

  const nameChanged = username.trim() !== '' && username.trim() !== user.username;
  const wantsPassword = password !== '';
  // viewing as someone: the server refuses the change anyway; say so instead of offering it
  const readOnly = !!user.impersonating;
  const canSave = !readOnly && current !== '' && (nameChanged || wantsPassword) && !busy;

  async function save() {
    setErr(null); setOk(false);
    if (wantsPassword && password !== confirm) { setErr('New passwords do not match'); return; }
    setBusy(true);
    try {
      const updated = await api.updateProfile({
        currentPassword: current,
        username: nameChanged ? username.trim() : undefined,
        password: wantsPassword ? password : undefined,
      });
      onSaved(updated);
      setOk(true); setPassword(''); setConfirm(''); setCurrent('');
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }

  return (
    <Modal title="Settings" onClose={onClose}
      footer={<>
        <button className="danger" onClick={onLogout}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}><Icon name="logout" size={15} />Log out</span>
        </button>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 10 }}>
          <button className="ghost" onClick={onClose}>Close</button>
          <button disabled={!canSave} onClick={save}>{busy ? '…' : 'Save changes'}</button>
        </div>
      </>}>
      {readOnly && <div className="hint" style={{ marginBottom: 12 }}>
        Viewing as {user.username}: their username and password cannot be changed from here. Log out ends your own session.
      </div>}
      <label className="field"><span>Username</span>
        <input value={username} onChange={(e) => { setUsername(e.target.value); setOk(false); }} autoComplete="username" />
      </label>
      <label className="field"><span>New password <span className="hint">· leave blank to keep</span></span>
        <input type="password" value={password} onChange={(e) => { setPassword(e.target.value); setOk(false); }} autoComplete="new-password" />
      </label>
      {wantsPassword && (
        <label className="field"><span>Confirm new password</span>
          <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
        </label>
      )}
      <label className="field" style={{ marginBottom: 0 }}><span>Current password <span className="hint">· required to save</span></span>
        <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
      </label>
      {err && <div className="err">{err}</div>}
      {ok && <div className="hint" style={{ color: 'var(--ok)', marginTop: 8 }}>Saved.</div>}
    </Modal>
  );
}
