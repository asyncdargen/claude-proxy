import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountEditModal, globalAccountApi } from '../src/accounts';
import type { AccountDto } from '../src/api';

const account: AccountDto = {
  id: 21, name: 'subscription', type: 'OAUTH', apiKeyMode: 'CLAUDE_CODE',
  groupId: null, ownerId: null, priority: 1, threshold: 0.9, kind: 'PRO', enabled: true,
  overThreshold: false, health: 'REFRESH_FAILED', fiveHour: null, weekly: null, overage: null,
  grace: null, usageFraction: null, rateLimitedUntil: null, effectiveRemaining: null,
  totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
  totalCost: 0, totalRequests: 0, deviceId: null, createdAt: '2026-01-01T00:00:00Z',
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('offers a fresh authorization after a failed exchange', async () => {
  let starts = 0;
  const completedStates: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, request: RequestInit) => {
    if (url.endsWith('/oauth/start')) {
      starts += 1;
      return new Response(JSON.stringify({ state: `state-${starts}`, authorizeUrl: `https://example.test/authorize/${starts}` }));
    }
    completedStates.push(JSON.parse(request.body as string).state);
    if (completedStates.length === 1) return new Response(JSON.stringify({ message: 'OAuth exchange failed' }), { status: 502 });
    return new Response(JSON.stringify({ accounts: [] }));
  }));
  vi.spyOn(window, 'open').mockImplementation(() => null);
  const saved = vi.fn();
  render(<AccountEditModal a={account} groups={[]} scope="global" update={globalAccountApi.update}
    accountApi={globalAccountApi} onClose={() => {}} onSaved={saved} />);

  fireEvent.click(screen.getByRole('button', { name: 'Re-authorize' }));
  fireEvent.change(await screen.findByPlaceholderText(/paste code/), { target: { value: 'old-code' } });
  fireEvent.click(screen.getByRole('button', { name: 'Complete' }));
  await screen.findByText('OAuth exchange failed');
  expect(screen.queryByRole('button', { name: 'Complete' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Re-authorize' }));
  const code = await screen.findByPlaceholderText<HTMLInputElement>(/paste code/);
  expect(code.value).toBe('');
  fireEvent.change(code, { target: { value: 'new-code' } });
  fireEvent.click(screen.getByRole('button', { name: 'Complete' }));
  await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(completedStates).toEqual(['state-1', 'state-2']);
});
