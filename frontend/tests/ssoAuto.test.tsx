import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { App } from '../src/App';
import { api } from '../src/api';
import { AUTO_SSO_GUARD_MS, claimAutoSso, forgetSso, navigation, rememberSso } from '../src/ssoAuto';
import type { UserDto } from '../src/api';

const viewer = (permissions: string[]): UserDto => ({
  id: 42, username: 'alex', permissions, roles: [], enabled: true,
  allowedGroups: [], allGroups: false, dailyCostLimit: null, dailyRoutingCostLimit: null,
  dailyChatCostLimit: null, preferGlobalPool: false, todayCost: 0, todayRoutingCost: 0,
  todayChatCost: 0, todayInputTokens: 0, todayOutputTokens: 0,
});

const START = 'https://proxy.example.com/api/auth/oidc/start';
const oidc = { enabled: true, passwordLogin: false, buttonLabel: 'Sign in with SSO', startUrl: START };

function reply(status: number, data: unknown) {
  return Promise.resolve(new Response(JSON.stringify(data), { status }));
}

// Node 25 ships its own half-working `localStorage` global; use plain in-memory stores.
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
  };
}
beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('sessionStorage', memoryStorage());
  window.history.replaceState(null, '', '/');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('claimAutoSso', () => {
  it('needs the SSO mark', () => {
    expect(claimAutoSso({ ssoEnabled: true, hasError: false })).toBe(false);
  });
  it('allows one automatic start per minute', () => {
    rememberSso();
    expect(claimAutoSso({ ssoEnabled: true, hasError: false, now: 1_000_000 })).toBe(true);
    expect(claimAutoSso({ ssoEnabled: true, hasError: false, now: 1_000_000 + AUTO_SSO_GUARD_MS - 1 })).toBe(false);
    expect(claimAutoSso({ ssoEnabled: true, hasError: false, now: 1_000_000 + AUTO_SSO_GUARD_MS })).toBe(true);
  });
  it('is blocked by an SSO error, disabled SSO and explicit logout', () => {
    rememberSso();
    expect(claimAutoSso({ ssoEnabled: true, hasError: true })).toBe(false);
    expect(claimAutoSso({ ssoEnabled: false, hasError: false })).toBe(false);
    forgetSso();
    expect(claimAutoSso({ ssoEnabled: true, hasError: false })).toBe(false);
  });
});

describe('login screen', () => {
  function stubNoSession() {
    vi.stubGlobal('fetch', vi.fn((url: string) => url === '/api/auth/me'
      ? reply(401, { message: 'Not authenticated' })
      : url === '/api/auth/oidc/config' ? reply(200, oidc) : reply(200, [])));
  }

  it('re-starts SSO by itself after an SSO session expired', async () => {
    const start = vi.spyOn(navigation, 'start').mockImplementation(() => {});
    rememberSso();
    stubNoSession();
    render(<App />);
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith(START));
  });

  it('shows the SSO error instead of bouncing to the IdP', async () => {
    const start = vi.spyOn(navigation, 'start').mockImplementation(() => {});
    rememberSso();
    window.history.replaceState(null, '', '/?sso_error=forbidden');
    stubNoSession();
    render(<App />);
    expect(await screen.findByText('Your account is not allowed to use this panel.')).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
  });

  it('shows the button when this browser did not sign in via SSO (or logged out)', async () => {
    const start = vi.spyOn(navigation, 'start').mockImplementation(() => {});
    stubNoSession();
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Sign in with SSO' })).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps the session on a wrong-password 401', async () => {
    const onExpired = vi.fn();
    window.addEventListener('cp-session-expired', onExpired);
    vi.stubGlobal('fetch', vi.fn(() => reply(401, { message: 'Invalid credentials' })));
    await api.login('a', 'b').catch(() => {});
    window.removeEventListener('cp-session-expired', onExpired);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('drops to the login screen when an API call finds the session gone', async () => {
    const start = vi.spyOn(navigation, 'start').mockImplementation(() => {});
    let expired = false;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/me') return reply(200, viewer(['PROXY_USE']));
      if (url === '/api/auth/oidc/config') return reply(200, oidc);
      if (expired) return reply(401, { message: 'Not authenticated' });
      return reply(200, []);
    }));
    window.history.replaceState(null, '', '/tokens');
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Proxy Tokens' })).toBeTruthy();
    rememberSso();
    expired = true;
    await act(async () => { await api.modelPrices().catch(() => {}); });
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith(START));
  });
});
