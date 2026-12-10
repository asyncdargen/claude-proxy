import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App';
import { api, continueChatStream, streamChat } from '../src/api';
import { AUTO_SSO_GUARD_MS, claimAutoSso, forgetSso, navigation, rememberSso } from '../src/ssoAuto';
import type { UserDto } from '../src/api';

const viewer = (permissions: string[]): UserDto => ({
  id: 1, username: 'test-user', permissions, roles: [], enabled: true,
  allowedGroups: [], allGroups: false, dailyCostLimit: null, dailyRoutingCostLimit: null,
  dailyChatCostLimit: null, preferGlobalPool: false, todayCost: 0, todayRoutingCost: 0,
  todayChatCost: 0, todayInputTokens: 0, todayOutputTokens: 0,
});

const START = 'https://proxy.example.com/api/auth/oidc/start';
const oidc = { enabled: true, passwordLogin: false, buttonLabel: 'Sign in with SSO', startUrl: START };

function tokenPageReply(url: string) {
  if (url.startsWith('/api/stats/mine/token-usage?')) return reply(200, { days: [], perToken: [] });
  if (url === '/api/config') return reply(200, { publicBaseUrl: '' });
  return reply(200, []);
}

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
  it('needs the SSO mark', async () => {
    expect(await claimAutoSso({ ssoEnabled: true, hasError: false })).toBe(false);
  });
  it('allows one automatic start per minute', async () => {
    rememberSso();
    expect(await claimAutoSso({ ssoEnabled: true, hasError: false, now: 1_000_000 })).toBe(true);
    expect(await claimAutoSso({ ssoEnabled: true, hasError: false, now: 1_000_000 + AUTO_SSO_GUARD_MS - 1 })).toBe(false);
    expect(await claimAutoSso({ ssoEnabled: true, hasError: false, now: 1_000_000 + AUTO_SSO_GUARD_MS })).toBe(true);
  });
  it('shares the automatic retry cooldown between tabs', async () => {
    rememberSso();
    const opts = { ssoEnabled: true, hasError: false };
    expect(await claimAutoSso(opts)).toBe(true);
    vi.stubGlobal('sessionStorage', memoryStorage());
    expect(await claimAutoSso(opts)).toBe(false);
  });
  it('is blocked by an SSO error, disabled SSO and explicit logout', async () => {
    rememberSso();
    expect(await claimAutoSso({ ssoEnabled: true, hasError: true })).toBe(false);
    expect(await claimAutoSso({ ssoEnabled: false, hasError: false })).toBe(false);
    forgetSso();
    expect(await claimAutoSso({ ssoEnabled: true, hasError: false })).toBe(false);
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
    window.history.replaceState(null, '', '/?sso_error=forbidden#details');
    stubNoSession();
    render(<StrictMode><App /></StrictMode>);
    expect(await screen.findByText('Your account is not allowed to use this panel.')).toBeTruthy();
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#details');
    expect(await screen.findByRole('button', { name: 'Sign in with SSO' })).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps auto-start off when the initial session check fails without a session 401', async () => {
    const start = vi.spyOn(navigation, 'start').mockImplementation(() => {});
    rememberSso();
    vi.stubGlobal('fetch', vi.fn((url: string) => url === '/api/auth/me'
      ? reply(503, { message: 'Unavailable' }) : reply(200, oidc)));
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Sign in with SSO' })).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps auto-start off after explicit logout', async () => {
    const start = vi.spyOn(navigation, 'start').mockImplementation(() => {});
    rememberSso();
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/me') return reply(200, viewer(['PROXY_USE']));
      if (url === '/api/auth/oidc/config') return reply(200, oidc);
      if (url === '/api/auth/logout') return reply(200, {});
      return tokenPageReply(url);
    }));
    window.history.replaceState(null, '', '/tokens');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByRole('button', { name: 'Sign in with SSO' })).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
  });

  it('clears the SSO preference after a successful password sign-in', async () => {
    const start = vi.spyOn(navigation, 'start').mockImplementation(() => {});
    rememberSso();
    let signedIn = false;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/me') return signedIn
        ? reply(200, viewer(['PROXY_USE'])) : reply(401, { message: 'Not authenticated' });
      if (url === '/api/auth/oidc/config') return reply(200, { enabled: false, passwordLogin: true });
      if (url === '/api/auth/login') {
        signedIn = true;
        return reply(200, viewer(['PROXY_USE']));
      }
      return tokenPageReply(url);
    }));
    window.history.replaceState(null, '', '/tokens');
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'test-user' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'test-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('link', { name: 'Proxy Tokens' })).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
    expect(await claimAutoSso({ ssoEnabled: true, hasError: false })).toBe(false);
  });

  it.each([
    ['chat', () => streamChat({ message: 'test' }, () => {})],
    ['chat continuation', () => continueChatStream(1)],
  ])('signals an expired session when %s streaming returns 401', async (_label, request) => {
    const onExpired = vi.fn();
    window.addEventListener('cp-session-expired', onExpired, { once: true });
    try {
      vi.stubGlobal('fetch', vi.fn(() => reply(401, { message: 'Not authenticated' })));
      await expect(request()).rejects.toThrow('Not authenticated');
      expect(onExpired).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener('cp-session-expired', onExpired);
    }
  });

  it('ignores a stale 401 response from before a successful password sign-in', async () => {
    let resolveOldRequest!: (response: Response) => void;
    const oldRequest = new Promise<Response>((resolve) => { resolveOldRequest = resolve; });
    vi.stubGlobal('fetch', vi.fn((url: string) => url === '/api/auth/login'
      ? reply(200, viewer(['PROXY_USE'])) : oldRequest));
    const onExpired = vi.fn();
    window.addEventListener('cp-session-expired', onExpired, { once: true });
    try {
      const prices = api.modelPrices();
      await api.login('test-user', 'test-password');
      resolveOldRequest(new Response('{"message":"Not authenticated"}', { status: 401 }));
      await expect(prices).rejects.toThrow('Not authenticated');
      expect(onExpired).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('cp-session-expired', onExpired);
    }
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
      return tokenPageReply(url);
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
