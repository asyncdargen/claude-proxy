import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { fmtDuration, fmtReset } from '../src/api';
import type { AccountDto } from '../src/api';
import {
  AccountsTable, AddAccountModal, accountStepSkips, canRefreshNow, fmtAgo, freshnessOf, matchesQuery, NO_FILTERS,
  passesFilters, personalAccountApi,
} from '../src/accounts';
import { Dashboard } from '../src/pages/Dashboard';
import type { UserDto } from '../src/api';

// local copies: importing them from dashboard.test.tsx would register (and run) its suite twice
const viewer = (permissions: string[]): UserDto => ({
  id: 42, username: 'alex', permissions, roles: [], enabled: true,
  allowedGroups: [], allGroups: false, dailyCostLimit: null, dailyRoutingCostLimit: null,
  dailyChatCostLimit: null, preferGlobalPool: false, todayCost: 0, todayRoutingCost: 0,
  todayChatCost: 0, todayInputTokens: 0, todayOutputTokens: 0,
});
const emptyPool = {
  accounts: [] as AccountDto[], totalAccounts: 0, healthyAccounts: 0, activeAccountId: null,
  totalEffectiveRemaining: 0, totalEffectiveCapacity: 0, totalWeeklyRemaining: 0,
  totalWeeklyCapacity: 0, totalInputTokens: 0, totalOutputTokens: 0,
  totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCost: 0, totalRequests: 0,
  nextFiveHourReset: null, nextWeeklyReset: null, activeProxySessions: 0, activeRoutingSessions: 0,
};
const respond = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200 }));

const NOW = Date.parse('2026-12-14T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;

const acct = (over: Partial<AccountDto> = {}): AccountDto => ({
  id: 1, name: 'sub', type: 'OAUTH', apiKeyMode: 'CLAUDE_CODE', groupId: null, ownerId: null, priority: 1,
  threshold: 0.9, kind: 'PRO', enabled: true, overThreshold: false, health: 'OK', fiveHour: null, weekly: null,
  overage: null, grace: null, usageFraction: null, rateLimitedUntil: null, effectiveRemaining: null,
  totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCost: 0,
  totalRequests: 0, deviceId: null, createdAt: '2026-01-01T00:00:00Z', ...over,
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('durations', () => {
  it('spells out days from 24h on', () => {
    expect(fmtReset(new Date(NOW + 119 * 3_600_000 + 49 * MIN).toISOString(), NOW)).toBe('4d 23h 49m');
    expect(fmtDuration((4 * 24 + 21) * 3_600_000 + 35 * MIN)).toBe('4d 21h 35m');
    expect(fmtDuration(24 * 3_600_000)).toBe('1d 0h 0m');
    expect(fmtDuration(23 * 3_600_000 + 59 * MIN)).toBe('23h 59m');
    expect(fmtDuration(5 * MIN)).toBe('5m');
    expect(fmtReset(new Date(NOW - 1000).toISOString(), NOW)).toBe('now');
    expect(fmtReset(null, NOW)).toBe('—');
  });
});

describe('limit freshness', () => {
  it('grades a reading green under 10 minutes, grey under an hour, amber after or never', () => {
    expect(freshnessOf(ago(0), NOW)).toBe('fresh');
    expect(freshnessOf(ago(10 * MIN - 1), NOW)).toBe('fresh');
    expect(freshnessOf(ago(10 * MIN), NOW)).toBe('recent');
    expect(freshnessOf(ago(60 * MIN - 1), NOW)).toBe('recent');
    expect(freshnessOf(ago(60 * MIN), NOW)).toBe('stale');
    expect(freshnessOf(null, NOW)).toBe('never');
    expect(fmtAgo(ago(20_000), NOW)).toBe('updated just now');
    expect(fmtAgo(ago(3 * MIN), NOW)).toBe('updated 3m ago');
    expect(fmtAgo(null, NOW)).toBe('never updated');
  });
  it('allows a manual refresh only a minute after the last reading', () => {
    expect(canRefreshNow({ limitsUpdatedAt: ago(30_000) }, NOW)).toBe(false);
    expect(canRefreshNow({ limitsUpdatedAt: ago(60_000) }, NOW)).toBe(true);
    expect(canRefreshNow({ limitsUpdatedAt: null }, NOW)).toBe(true);
  });
  it('hides the per-account refresh right after a reading and shows the age', () => {
    const fresh = acct({ id: 1, name: 'just-read', limitsUpdatedAt: new Date(Date.now() - 5_000).toISOString() });
    const old = acct({ id: 2, name: 'old', limitsUpdatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });
    const key = acct({ id: 3, name: 'key', type: 'API_KEY', kind: 'NONE' });
    render(<AccountsTable accounts={[fresh, old, key]} groups={[]} showGroup={false} canManage
      onEdit={() => {}} onToggle={() => {}} onRefreshOne={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Refresh limits of just-read' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh limits of old' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh limits of key' })).toBeTruthy();
    // compact: the short age inline, the long one in the tooltip
    expect(screen.getByText('now')).toBeTruthy();
    expect(screen.getByText('2h')).toBeTruthy();
    expect(screen.getByTitle(/updated 2h 0m ago/)).toBeTruthy();
    // API keys have no windows, so no freshness mark at all
    expect(document.querySelectorAll('.freshness')).toHaveLength(2);
  });
});

describe('big account lists', () => {
  it('filters by health, plan and enabled, and searches name, owner and group', () => {
    const limited = acct({ rateLimitedUntil: new Date(NOW + MIN).toISOString() });
    expect(passesFilters(limited, { ...NO_FILTERS, health: 'ok' }, NOW)).toBe(false);
    expect(passesFilters(limited, { ...NO_FILTERS, health: 'problem' }, NOW)).toBe(true);
    expect(passesFilters(acct({ type: 'API_KEY' }), { ...NO_FILTERS, plan: 'API' }, NOW)).toBe(true);
    expect(passesFilters(acct({ kind: 'MAX' }), { ...NO_FILTERS, plan: 'PRO' }, NOW)).toBe(false);
    expect(passesFilters(acct({ enabled: false }), { ...NO_FILTERS, enabled: 'on' }, NOW)).toBe(false);
    expect(matchesQuery(acct({ ownerName: 'Alice' }), 'ali')).toBe(true);
    expect(matchesQuery(acct({ name: 'x' }), 'team', 'Team-A')).toBe(true);
    expect(matchesQuery(acct({ name: 'x' }), 'zzz', 'Team-A')).toBe(false);
  });
  it('pages 50+ accounts and narrows them with the search box', () => {
    const many = Array.from({ length: 60 }, (_, i) => acct({ id: i + 1, name: `acct-${String(i + 1).padStart(2, '0')}`, priority: i }));
    render(<AccountsTable accounts={many} groups={[]} showGroup={false} canManage={false}
      onEdit={() => {}} onToggle={() => {}} onRefreshOne={() => {}} />);
    expect(screen.getByText('acct-07')).toBeTruthy();
    expect(screen.queryByText('acct-08')).toBeNull();
    expect(screen.getByText('1 / 9')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: /Search/ }), { target: { value: 'acct-5' } });
    expect(screen.getByText('acct-55')).toBeTruthy();
    expect(screen.queryByText('acct-01')).toBeNull();
    expect(screen.getByText('10 of 60')).toBeTruthy();
  });
});

describe('add account wizard', () => {
  it('skips the upstream step for everything but API keys', () => {
    expect(accountStepSkips(false).upstream).toBe(true);
    expect(accountStepSkips(true).upstream).toBe(false);
    render(<AddAccountModal scope="personal" groups={[]} accountApi={personalAccountApi} onClose={() => {}} onDone={() => {}} />);
    const steps = () => within(document.querySelector('.wizard-steps') as HTMLElement).getAllByRole('button').map((b) => b.textContent);
    expect(steps()).toEqual(['1Account', '2Routing', '3Outbound proxy', '4Review']);
    fireEvent.click(screen.getByRole('button', { name: 'OAuth tokens' }));
    expect(steps()).not.toContain('3Upstream');
    fireEvent.click(screen.getByRole('button', { name: 'API key' }));
    expect(steps()).toEqual(['1Account', '2Routing', '3Upstream', '4Outbound proxy', '5Review']);
  });
  it('runs the Claude sign-in inside the flow and exchanges the code on the last step', async () => {
    const calls: { url: string; body: any }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : null });
      if (url.endsWith('/oauth/start')) return new Response(JSON.stringify({ state: 'st-1', authorizeUrl: 'https://example.test/auth' }));
      return new Response(JSON.stringify(emptyPool));
    }));
    vi.spyOn(window, 'open').mockImplementation(() => null);
    const done = vi.fn();
    render(<AddAccountModal scope="personal" groups={[]} accountApi={personalAccountApi} onClose={() => {}} onDone={done} />);
    const next = () => screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement;
    fireEvent.change(screen.getByPlaceholderText(/max-account-1/), { target: { value: 'my-max' } });
    expect(next().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Open Claude sign-in' }));
    fireEvent.change(await screen.findByPlaceholderText(/paste code/), { target: { value: 'the-code' } });
    expect(next().disabled).toBe(false);
    fireEvent.click(next()); fireEvent.click(next()); fireEvent.click(next());
    expect(screen.getByText('Login with Claude')).toBeTruthy(); // review
    fireEvent.click(screen.getByRole('button', { name: 'Complete & add' }));
    await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
    const complete = calls.find((c) => c.url === '/api/my/accounts/oauth/complete')!;
    expect(complete.body).toMatchObject({ state: 'st-1', code: 'the-code', name: 'my-max', kind: 'MAX', proxy: { type: 'NONE' } });
  });
});

describe('dashboard', () => {
  it('asks before probing every shared account', async () => {
    const pool = { ...emptyPool, totalAccounts: 2, accounts: [acct({ id: 1, name: 'a' }), acct({ id: 2, name: 'b' })] };
    const fetcher = vi.fn((url: string, _init?: RequestInit) => respond(url.includes('/groups') ? [] : pool));
    vi.stubGlobal('fetch', fetcher);
    render(<Dashboard user={viewer(['ACCOUNTS_VIEW'])} />);
    await screen.findByText('a');
    fireEvent.click(screen.getByRole('button', { name: /Refresh limits/ }));
    expect(screen.getByText(/will be probed/).textContent).toContain('2 accounts will be probed');
    expect(fetcher.mock.calls.some(([u]) => u === '/api/accounts/refresh-limits')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Probe 2 accounts' }));
    await vi.waitFor(() => expect(fetcher.mock.calls.some(([u, i]) => u === '/api/accounts/refresh-limits' && i?.method === 'POST')).toBe(true));
  });
  it('shows admins a separate user-accounts table with owners, keeping the cards global', async () => {
    const pool = { ...emptyPool, totalAccounts: 1, healthyAccounts: 1, accounts: [acct({ id: 1, name: 'shared-one' })] };
    const personal = { accounts: [acct({ id: 9, name: 'alice-sub', ownerId: 5, ownerName: 'alice' })] };
    const fetcher = vi.fn((url: string) => respond(url === '/api/personal-accounts' ? personal
      : url.includes('/groups') ? [] : url.includes('window-attribution') ? { generatedAt: new Date().toISOString(), accounts: [] } : pool));
    vi.stubGlobal('fetch', fetcher);
    render(<Dashboard user={viewer(['ACCOUNTS_VIEW', 'ACCOUNTS_MANAGE', 'USERS_MANAGE'])} />);
    expect(await screen.findByRole('heading', { name: 'User accounts' })).toBeTruthy();
    await screen.findByText('alice-sub');
    expect(screen.getByRole('columnheader', { name: 'Owner' })).toBeTruthy();
    expect(screen.getByText('alice')).toBeTruthy();
    expect(screen.getByText('1/1')).toBeTruthy(); // healthy card counts the shared pool only
  });
  it('does not fetch personal accounts for non-admins', async () => {
    const fetcher = vi.fn((url: string) => respond(url.includes('/groups') ? [] : emptyPool));
    vi.stubGlobal('fetch', fetcher);
    render(<Dashboard user={viewer(['ACCOUNTS_VIEW', 'ACCOUNTS_MANAGE'])} />);
    await screen.findByText('Accounts healthy');
    expect(screen.queryByRole('heading', { name: 'User accounts' })).toBeNull();
    expect(fetcher.mock.calls.map(([u]) => u)).not.toContain('/api/personal-accounts');
  });
});

describe('keys to another claude-proxy', () => {
  const reset = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const win = (f: number) => ({ usageFraction: f, remaining: null, limitTotal: null, resetAt: reset, status: null, updatedAt: new Date().toISOString() });
  const relay = acct({
    id: 9, name: 'friend-proxy', type: 'API_KEY', kind: 'NONE', baseUrl: 'https://other.example.com/gateway',
    upstream: {
      fetchedAt: new Date().toISOString(), checkedAt: new Date().toISOString(), source: 'proxy',
      fiveHour: win(0.42), weekly: win(0.1), availableAccounts: 1, totalAccounts: 2,
      daily: { usedUsd: 2.5, limitUsd: 10, exhausted: false, resetAt: reset },
      accounts: [
        { name: 'big-one', scope: 'shared', available: true, next: true, plan: 'ultra', type: 'subscription', fiveHour: null, weekly: win(0.1) },
        { name: null, scope: 'shared', available: false, next: false, plan: 'pro', type: 'subscription', fiveHour: win(1), weekly: win(0.9) },
      ],
    },
  });
  const table = (accounts: AccountDto[]) => render(<AccountsTable accounts={accounts} groups={[]} showGroup={false} canManage={false}
    onEdit={() => {}} onToggle={() => {}} onRefreshOne={() => {}} />);

  it('shows the relayed windows with the USD limit under the 5-hour one, and expands to sub-accounts', () => {
    table([relay]);
    expect(screen.getByText('42%')).toBeTruthy();
    expect(screen.getByText('$2.50')).toBeTruthy();
    expect(screen.getByText('/ $10.00', { exact: false })).toBeTruthy();
    expect(screen.queryByText(/today/)).toBeNull();
    expect(screen.queryByText('big-one')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /2 accounts/ }));
    expect(screen.getByText('big-one')).toBeTruthy();
    expect(screen.getByLabelText('next')).toBeTruthy();
    expect(screen.getByText('Ultra')).toBeTruthy();
    expect(screen.getByText('no limit')).toBeTruthy();
    expect(screen.getByText('account 2')).toBeTruthy();
  });

  it('shows no dollars at all when the key has no USD limit', () => {
    table([acct({ ...relay, upstream: { ...relay.upstream!, daily: { usedUsd: 2.5, limitUsd: null, exhausted: false, resetAt: reset } } })]);
    expect(screen.queryByText('$2.50')).toBeNull();
    expect(screen.getByText('42%')).toBeTruthy();
  });

  it('flags a reached USD limit and an unreadable endpoint', () => {
    const capped = acct({ ...relay, upstream: { ...relay.upstream!, daily: { usedUsd: 10, limitUsd: 10, exhausted: true, resetAt: reset } } });
    const broken = acct({ ...relay, id: 10, name: 'dead', upstream: { fetchedAt: null, checkedAt: new Date().toISOString(), error: 'upstream has no usage endpoint', availableAccounts: 0, totalAccounts: 0, accounts: [] } });
    table([capped, broken]);
    expect(screen.getByText('$ limit reached')).toBeTruthy();
    expect(screen.getByText('usage n/a')).toBeTruthy();
    expect(screen.getAllByText('upstream has no usage endpoint').length).toBeGreaterThan(0);
  });
});

describe('credits and the active account', () => {
  const onCredits = acct({ id: 3, name: 'spent', overage: { status: 'allowed', inUse: true, utilization: 0.2, monthlyUtilization: null, channelUtilization: null, resetAt: null, disabledReason: null, weeklyWithOverage: null } });
  const noCredits = acct({ id: 4, name: 'plain', overage: { status: 'rejected', inUse: false, utilization: null, monthlyUtilization: null, channelUtilization: null, resetAt: null, disabledReason: 'free', weeklyWithOverage: null } });
  const table = (accounts: AccountDto[], activeAccountId: number | null = null) => render(<AccountsTable accounts={accounts}
    activeAccountId={activeAccountId} groups={[]} showGroup={false} canManage onEdit={() => {}} onToggle={() => {}} onRefreshOne={() => {}} />);

  it('says nothing about credits unless the account may use them', () => {
    table([onCredits, noCredits]);
    expect(screen.queryByText(/on credits/)).toBeNull();
    expect(screen.queryByText('no credits')).toBeNull();
    cleanup();
    table([{ ...onCredits, allowCredits: true }, { ...noCredits, allowCredits: true }]);
    expect(screen.getByText(/on credits/)).toBeTruthy();
    expect(screen.getByText('no credits')).toBeTruthy();
  });

  it('marks the active account with a dot and keeps Delete out of the row', () => {
    table([onCredits, noCredits], 4);
    const row = screen.getByText('plain').closest('tr')!;
    expect(within(row).getByLabelText('active')).toBeTruthy();
    expect(screen.queryByText('active')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});
