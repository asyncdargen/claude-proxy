import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PermissionInfo, RoleDto, UserDto } from '../src/api';
import { EditorCtx, RoleModal, UserModal } from '../src/pages/Users';
import { NO_LIMITS, resolveUser } from '../src/roles';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const catalog: PermissionInfo[] = [
  { name: 'PROXY_USE', label: 'Claude Code proxy', description: 'Send requests.', category: 'Datapaths' },
  { name: 'ADMIN', label: 'Administrator', description: 'Everything.', category: 'Administration' },
];
const role = (id: number, over: Partial<RoleDto> = {}): RoleDto => ({ id, name: `role${id}`, permissions: [], rank: 0, parents: [], ...over });
const ctx = (roles: RoleDto[]): EditorCtx => ({ roles, groups: [], catalog, categories: ['Datapaths', 'Administration'] });
const user: UserDto = {
  id: 5, username: 'u5', enabled: true, roles: ['team'], permissions: [], allowedGroups: [], allGroups: false,
  dailyCostLimit: null, dailyRoutingCostLimit: null, dailyChatCostLimit: null, preferGlobalPool: false,
  individualLimits: NO_LIMITS, todayCost: 0, todayRoutingCost: 0, todayChatCost: 0, todayInputTokens: 0, todayOutputTokens: 0,
};

/** Every request the dialog sends, answered with an empty JSON object. */
function captureFetch() {
  const calls: { url: string; method: string; body: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method!, body: init.body ? JSON.parse(init.body as string) : null });
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  return calls;
}

/** The labels of the spend-limit fields, in the order the dialog shows them. */
const limitLabels = () => Array.from(document.querySelectorAll('.limit-field .limit-head b')).map((b) => b.textContent)
  .filter((t) => t !== 'All account groups' && t !== 'Enabled');

const switchOf = (label: string) => Array.from(document.querySelectorAll('.limit-field .limit-head b'))
  .find((b) => b.textContent === label)!.closest('.limit-field')!.querySelector('input[role="switch"]') as HTMLInputElement;

describe('total daily limit', () => {
  it('role dialog shows the total first and saves it', async () => {
    const calls = captureFetch();
    const onSaved = vi.fn();
    render(<RoleModal role={role(3, { name: 'team' })} ctx={ctx([role(3, { name: 'team' })])} onClose={() => {}} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Configure all at once' }));
    expect(limitLabels()).toEqual(['Total (all sources)', 'Claude Code proxy', 'API routing', 'Built-in chat']);
    expect(screen.getByText(/caps proxy \+ routing \+ chat together/)).toBeTruthy();
    fireEvent.click(switchOf('Total (all sources)'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toBe('/api/roles/3');
    expect(patch.body.limits).toEqual({ dailyCostLimit: null, dailyRoutingCostLimit: null, dailyChatCostLimit: null, dailyTotalCostLimit: 5 });
  });

  it('user dialog shows the total first among individual limits and saves it', async () => {
    const calls = captureFetch();
    const onSaved = vi.fn();
    const team = role(3, { name: 'team', limits: { ...NO_LIMITS, dailyTotalCostLimit: 20 } });
    render(<MemoryRouter><UserModal user={user} ctx={ctx([team])} onClose={() => {}} onSaved={onSaved} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Configure all at once' }));
    expect(limitLabels()[0]).toBe('Total (all sources)');
    fireEvent.click(switchOf('Total (all sources)'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body.dailyTotalCostLimit).toBe(5);
    expect(patch.body.clearDailyLimit).toBe(true);
    expect(patch.body.clearTotalLimit).toBeUndefined();
  });

  it('resolves like the other kinds: individual > highest-ranked role > parent', () => {
    const roles = [
      role(1, { name: 'base', limits: { ...NO_LIMITS, dailyTotalCostLimit: 30 } }),
      role(2, { name: 'senior', rank: 50, parents: [1] }),
      role(3, { name: 'junior', rank: 10, limits: { ...NO_LIMITS, dailyTotalCostLimit: 5 } }),
    ];
    expect(resolveUser(roles, ['junior', 'senior'], [], [], NO_LIMITS).limits.total)
      .toEqual({ value: 30, source: 'role', role: 'base', via: 'senior' });
    expect(resolveUser(roles, ['junior'], [], [], NO_LIMITS).limits.total.value).toBe(5);
    expect(resolveUser(roles, ['junior'], [], [], { ...NO_LIMITS, dailyTotalCostLimit: 2 }).limits.total)
      .toEqual({ value: 2, source: 'user' });
  });
});

describe('system role', () => {
  it('locks the name, the ADMIN permission and hides Delete', async () => {
    const calls = captureFetch();
    const onSaved = vi.fn();
    const admin = role(1, { name: 'admin', permissions: ['ADMIN'], rank: 100, system: true });
    render(<RoleModal role={admin} ctx={ctx([admin])} onClose={() => {}} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Configure all at once' }));
    expect((screen.getByDisplayValue('admin') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Delete role' })).toBeNull();
    expect(screen.getByText("System role — can't be deleted.")).toBeTruthy();
    const adminBox = document.querySelector('[data-perm="ADMIN"] input') as HTMLInputElement;
    expect(adminBox.checked).toBe(true);
    expect(adminBox.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body.name).toBe('admin');
    expect(patch.body.permissions).toContain('ADMIN');
  });
});
