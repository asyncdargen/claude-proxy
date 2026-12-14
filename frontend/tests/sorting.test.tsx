import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AccountDto, RoleDto, UserDto } from '../src/api';
import { AccountsTable } from '../src/accounts';
import { RoleList, UserList } from '../src/pages/Users';

afterEach(cleanup);

const acct = (over: Partial<AccountDto> = {}): AccountDto => ({
  id: 1, name: 'sub', type: 'OAUTH', apiKeyMode: 'CLAUDE_CODE', groupId: null, ownerId: null, priority: 1,
  threshold: 0.9, kind: 'PRO', enabled: true, overThreshold: false, health: 'OK', fiveHour: null, weekly: null,
  overage: null, grace: null, usageFraction: null, rateLimitedUntil: null, effectiveRemaining: null,
  totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCost: 0,
  totalRequests: 0, deviceId: null, createdAt: '2026-01-01T00:00:00Z', ...over,
});

const table = (accounts: AccountDto[]) => render(
  <AccountsTable accounts={accounts} groups={[]} showGroup={false} canManage={false}
    onEdit={() => {}} onToggle={() => {}} onDelete={() => {}} onRefreshOne={() => {}} />);

const names = () => Array.from(document.querySelectorAll('tbody .acct-title')).map((e) => e.textContent);
const header = (name: RegExp) => screen.getByRole('columnheader', { name });

describe('sortable account table', () => {
  it('sorts by a header desc, then asc, then back to the priority order', () => {
    // incoming order is priority; totals deliberately disagree with it
    table([
      acct({ id: 1, name: 'a', priority: 1, totalInputTokens: 500 }),
      acct({ id: 2, name: 'b', priority: 2, totalInputTokens: 9_000 }),
      acct({ id: 3, name: 'c', priority: 3, totalInputTokens: 40 }),
    ]);
    expect(names()).toEqual(['a', 'b', 'c']);
    expect(header(/Total/).getAttribute('aria-sort')).toBe('none');

    const click = () => fireEvent.click(screen.getByRole('button', { name: /Total/ }));
    click();
    expect(names()).toEqual(['b', 'a', 'c']);
    expect(header(/Total/).getAttribute('aria-sort')).toBe('descending');
    click();
    expect(names()).toEqual(['c', 'a', 'b']);
    expect(header(/Total/).getAttribute('aria-sort')).toBe('ascending');
    click();
    expect(names()).toEqual(['a', 'b', 'c']);
    expect(header(/Total/).getAttribute('aria-sort')).toBe('none');
  });

  it('sorts the whole list before paging, so the top row lands on page 1', () => {
    // 10 accounts, 7 a page: the busiest one sits on page 2 in priority order
    const many = Array.from({ length: 10 }, (_, i) =>
      acct({ id: i + 1, name: `acct-${String(i + 1).padStart(2, '0')}`, priority: i, totalOutputTokens: i === 8 ? 1e9 : i }));
    table(many);
    expect(screen.queryByText('acct-09')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Total/ }));
    expect(names()[0]).toBe('acct-09');
    expect(names()).toHaveLength(7);
  });

  it('sinks accounts without a reading, whichever the direction', () => {
    const w = (f: number) => ({ usageFraction: f, remaining: null, limitTotal: null, resetAt: null, status: null, updatedAt: null });
    table([
      acct({ id: 1, name: 'none', weekly: null }),
      acct({ id: 2, name: 'low', weekly: w(0.1) }),
      acct({ id: 3, name: 'high', weekly: w(0.8) }),
    ]);
    const click = () => fireEvent.click(screen.getByRole('button', { name: /Weekly/ }));
    click();
    expect(names()).toEqual(['high', 'low', 'none']);
    click();
    expect(names()).toEqual(['low', 'high', 'none']);
  });
});

const user = (id: number, username: string, todayCost: number): UserDto => ({
  id, username, permissions: [], roles: [], enabled: true, allowedGroups: [], allGroups: false,
  dailyCostLimit: null, dailyRoutingCostLimit: null, dailyChatCostLimit: null, preferGlobalPool: false,
  todayCost, todayRoutingCost: 0, todayChatCost: 0, todayInputTokens: 0, todayOutputTokens: 0,
});

describe('sortable grid lists', () => {
  it('sorts the users grid from its header cells', () => {
    render(<UserList users={[user(1, 'bob', 1), user(2, 'amy', 7), user(3, 'cid', 3)]} groups={[]} onOpen={() => {}} onChange={() => {}} />);
    const rows = () => Array.from(document.querySelectorAll('.ulist-row .col-user b')).map((e) => e.textContent);
    fireEvent.click(screen.getByRole('button', { name: /Today/ }));
    expect(rows()).toEqual(['amy', 'cid', 'bob']);
    expect(screen.getByRole('columnheader', { name: /Today/ }).getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(screen.getByRole('button', { name: /User/ }));
    expect(rows()).toEqual(['cid', 'bob', 'amy']);
    fireEvent.click(screen.getByRole('button', { name: /User/ }));
    expect(rows()).toEqual(['amy', 'bob', 'cid']);
  });

  it('sorts roles from the toolbar', () => {
    const role = (id: number, name: string, rank: number) => ({ id, name, rank, permissions: [], userCount: 0 }) as unknown as RoleDto;
    render(<RoleList roles={[role(1, 'user', 10), role(2, 'admin', 100), role(3, 'viewer', 20)]} groups={[]} onOpen={() => {}} />);
    const rows = () => Array.from(document.querySelectorAll('.rlist-name b')).map((e) => e.textContent);
    const rank = screen.getByRole('button', { name: /Rank/ });
    fireEvent.click(rank);
    expect(rows()).toEqual(['admin', 'viewer', 'user']);
    expect(rank.getAttribute('aria-pressed')).toBe('true');
  });
});
