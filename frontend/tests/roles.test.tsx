import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PermissionInfo, RoleDto, UserDto } from '../src/api';
import { PermissionEditor } from '../src/PermissionEditor';
import { PAGE_SIZE, RoleList, UserList } from '../src/pages/Users';
import { resolveUser, wouldCycle, toNode } from '../src/roles';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const catalog: PermissionInfo[] = [
  { name: 'PROXY_USE', label: 'Claude Code proxy', description: 'Send requests.', category: 'Datapaths' },
  { name: 'CHAT_USE', label: 'Built-in chat', description: 'Use the chat.', category: 'Datapaths' },
  { name: 'STATS_VIEW_OWN', label: 'Own statistics', description: 'See own spend.', category: 'Statistics' },
  { name: 'ADMIN', label: 'Administrator', description: 'Everything.', category: 'Administration' },
];
const categories = ['Datapaths', 'Statistics', 'Accounts', 'Administration'];

const row = (name: string) => document.querySelector(`[data-perm="${name}"]`) as HTMLElement;
const box = (name: string) => row(name).querySelector('input') as HTMLInputElement;

describe('PermissionEditor', () => {
  it('shows human labels by category and locks inherited rows checked with their source', () => {
    const onChange = vi.fn();
    render(<PermissionEditor catalog={catalog} categories={categories} value={['STATS_VIEW_OWN']} onChange={onChange}
      locked={new Map([['PROXY_USE', ['base via manager']]])} />);
    expect(screen.getByText('Claude Code proxy')).toBeTruthy();
    expect(screen.queryByText('PROXY_USE')).toBeNull();
    expect(screen.getByText('Datapaths')).toBeTruthy();
    expect(screen.queryByText('Accounts')).toBeNull(); // empty category hidden

    expect(box('PROXY_USE').checked).toBe(true);
    expect(box('PROXY_USE').disabled).toBe(true);
    expect(within(row('PROXY_USE')).getByText('from base via manager')).toBeTruthy();
    fireEvent.click(box('PROXY_USE'));
    expect(onChange).not.toHaveBeenCalled();

    expect(box('CHAT_USE').disabled).toBe(false);
    fireEvent.click(box('CHAT_USE'));
    expect(onChange).toHaveBeenCalledWith(['STATS_VIEW_OWN', 'CHAT_USE']);
    fireEvent.click(box('STATS_VIEW_OWN'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('reads every other permission as included once ADMIN is on', () => {
    render(<PermissionEditor catalog={catalog} value={[]} onChange={() => {}} locked={new Map([['ADMIN', ['admin']]])} />);
    expect(box('CHAT_USE').checked).toBe(true);
    expect(box('CHAT_USE').disabled).toBe(true);
    expect(within(row('CHAT_USE')).getByText('via Administrator')).toBeTruthy();
  });
});

const user = (i: number): UserDto => ({
  id: i, username: `user${String(i).padStart(2, '0')}`, enabled: true, roles: ['user'], permissions: [],
  allowedGroups: [], allGroups: false, dailyCostLimit: null, dailyRoutingCostLimit: null, dailyChatCostLimit: null,
  preferGlobalPool: false, todayCost: 0, todayRoutingCost: 0, todayChatCost: 0, todayInputTokens: 0, todayOutputTokens: 0,
});
const role = (id: number, over: Partial<RoleDto> = {}): RoleDto => ({ id, name: `role${id}`, permissions: [], rank: 0, parents: [], ...over });

describe('lists', () => {
  it(`page users ${PAGE_SIZE} at a time and search across pages`, () => {
    expect(PAGE_SIZE).toBe(7);
    render(<MemoryRouter><UserList users={Array.from({ length: 10 }, (_, i) => user(i + 1))} groups={[]} onOpen={() => {}} onChange={() => {}} /></MemoryRouter>);
    expect(document.querySelectorAll('.ulist-row')).toHaveLength(7);
    expect(screen.getByText('1 / 2')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Next page'));
    expect(document.querySelectorAll('.ulist-row')).toHaveLength(3);
    fireEvent.change(screen.getByPlaceholderText('Search users, emails, roles…'), { target: { value: 'user09' } });
    expect(document.querySelectorAll('.ulist-row')).toHaveLength(1);
  });

  it(`pages roles ${PAGE_SIZE} at a time and opens one on click`, () => {
    const onOpen = vi.fn();
    render(<RoleList roles={Array.from({ length: 9 }, (_, i) => role(i + 1))} groups={[]} onOpen={onOpen} />);
    const rows = document.querySelectorAll('.rlist-row');
    expect(rows).toHaveLength(7);
    fireEvent.click(rows[0]);
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
    fireEvent.click(screen.getByLabelText('Next page'));
    expect(document.querySelectorAll('.rlist-row')).toHaveLength(2);
  });
});

describe('client-side role rules', () => {
  const roles = [
    role(1, { name: 'base', permissions: ['PROXY_USE'], limits: { dailyCostLimit: 3, dailyRoutingCostLimit: null, dailyChatCostLimit: null } }),
    role(2, { name: 'senior', rank: 50, parents: [1] }),
    role(3, { name: 'junior', rank: 10, limits: { dailyCostLimit: 1, dailyRoutingCostLimit: null, dailyChatCostLimit: null } }),
  ];

  it('mirrors the backend: union of permissions, individual > highest rank > parent', () => {
    const a = resolveUser(roles, ['junior', 'senior'], ['CHAT_USE'], [], { dailyCostLimit: null, dailyRoutingCostLimit: null, dailyChatCostLimit: null });
    expect(a.fromRoles.get('PROXY_USE')).toEqual(['base via senior']);
    expect(a.permissions.get('CHAT_USE')).toEqual(['individual']);
    expect(a.limits.proxy).toEqual({ value: 3, source: 'role', role: 'base', via: 'senior' });
    expect(a.limits.chat.source).toBe('none');
    const own = resolveUser(roles, ['junior', 'senior'], [], [], { dailyCostLimit: 9, dailyRoutingCostLimit: null, dailyChatCostLimit: null });
    expect(own.limits.proxy).toEqual({ value: 9, source: 'user' });
  });

  it('flags parents that would form a cycle', () => {
    const byId = new Map(roles.map((r) => [r.id, toNode(r)]));
    expect(wouldCycle(1, 2, byId)).toBe(true);
    expect(wouldCycle(1, 1, byId)).toBe(true);
    expect(wouldCycle(3, 2, byId)).toBe(false);
  });
});
