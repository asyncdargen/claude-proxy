import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { api, AccountDto, registerSocketGet, UserDto } from '../src/api';
import { live, LiveClient, socketGetVia, socketPath, splitQuery } from '../src/live';
import { useLiveRefresh } from '../src/liveRange';
import { Dashboard } from '../src/pages/Dashboard';
import { Tokens } from '../src/pages/Tokens';

const viewer = (permissions: string[]): UserDto => ({
  id: 42, username: 'alex', permissions, roles: [], enabled: true,
  allowedGroups: [], allGroups: false, dailyCostLimit: null, dailyRoutingCostLimit: null,
  dailyChatCostLimit: null, preferGlobalPool: false, todayCost: 0, todayRoutingCost: 0,
  todayChatCost: 0, todayInputTokens: 0, todayOutputTokens: 0,
});
const acct = (over: Partial<AccountDto> = {}): AccountDto => ({
  id: 1, name: 'sub', type: 'OAUTH', apiKeyMode: 'CLAUDE_CODE', groupId: null, ownerId: null, priority: 1,
  threshold: 0.9, kind: 'PRO', enabled: true, overThreshold: false, health: 'OK', fiveHour: null, weekly: null,
  overage: null, grace: null, usageFraction: null, rateLimitedUntil: null, effectiveRemaining: null,
  totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCost: 0,
  totalRequests: 0, deviceId: null, createdAt: '2026-01-01T00:00:00Z', ...over,
});
const pool = (accounts: AccountDto[]) => ({
  accounts, totalAccounts: accounts.length, healthyAccounts: accounts.length, activeAccountId: null,
  totalEffectiveRemaining: 0, totalEffectiveCapacity: 0, totalWeeklyRemaining: 0,
  totalWeeklyCapacity: 0, totalInputTokens: 0, totalOutputTokens: 0,
  totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCost: 0, totalRequests: 0,
  nextFiveHourReset: null, nextWeeklyReset: null, activeProxySessions: 0, activeRoutingSessions: 0,
});
const respond = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200 }));

class MockSocket {
  static instances: MockSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { MockSocket.instances.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; }
  accept() { this.readyState = 1; this.onopen?.(); }
  push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

type Sink = { onData: (d: unknown) => void; onError: (m: string) => void; poll: () => Promise<unknown>; pollMs: number };

afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  registerSocketGet(socketGetVia(live));
});

describe('Dashboard on the live socket', () => {
  it('follows the pool topic instead of polling /api/accounts', async () => {
    const sinks = new Map<string, Sink>();
    vi.spyOn(live, 'subscribe').mockImplementation((topic: string, sink: Sink) => { sinks.set(topic, sink); return () => {}; });
    const fetcher = vi.fn((url: string) => respond(url.includes('/groups') ? [] : pool([])));
    vi.stubGlobal('fetch', fetcher);
    render(<Dashboard user={viewer(['ACCOUNTS_VIEW'])} />);
    expect([...sinks.keys()]).toEqual(['pool']);
    expect(sinks.get('pool')!.pollMs).toBe(5000);
    await act(async () => { sinks.get('pool')!.onData(pool([acct({ name: 'pushed-account' })])); });
    expect(await screen.findByText('pushed-account')).toBeTruthy();
    // the socket delivered the pool: nothing fetched it, only the one-off groups read
    expect(fetcher.mock.calls.map(([u]) => u)).toEqual(['/api/groups']);
    // its fallback is the page's old fetch, same payload
    await sinks.get('pool')!.poll();
    expect(fetcher.mock.calls.map(([u]) => u)).toContain('/api/accounts');
  });

  it('does not follow the pool without ACCOUNTS_VIEW', () => {
    const subscribe = vi.spyOn(live, 'subscribe').mockImplementation(() => () => {});
    vi.stubGlobal('fetch', vi.fn(() => respond({ generatedAt: new Date().toISOString(), accounts: [] })));
    render(<Dashboard user={viewer(['STATS_VIEW_WINDOW_ATTRIBUTION'])} />);
    expect(subscribe.mock.calls.map(([t]) => t)).not.toContain('pool');
  });
});

describe('usage events', () => {
  it('coalesce into one refetch about a second later', () => {
    vi.useFakeTimers();
    const handlers: Array<(d: unknown) => void> = [];
    vi.spyOn(live, 'onEvent').mockImplementation((topic: string, h: (d: unknown) => void) => {
      if (topic === 'usage') handlers.push(h);
      return () => {};
    });
    const fn = vi.fn();
    renderHook(() => useLiveRefresh(true, 5000, fn));
    expect(handlers).toHaveLength(1);
    // the page's own load at mount counts against the gap between refetches
    act(() => { vi.advanceTimersByTime(5_000); });
    act(() => {
      handlers[0]({ source: 'proxy', userId: 42 });
      vi.advanceTimersByTime(400);
      handlers[0]({ source: 'proxy', userId: 42 });
      handlers[0]({ source: 'routing', userId: 42 });
      vi.advanceTimersByTime(599);
    });
    expect(fn).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(fn).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('refetch the token list for this page’s own source only', async () => {
    vi.useFakeTimers();
    const handlers: Array<(d: unknown) => void> = [];
    vi.spyOn(live, 'onEvent').mockImplementation((topic: string, h: (d: unknown) => void) => {
      if (topic === 'usage') handlers.push(h);
      return () => {};
    });
    const fetcher = vi.fn((url: string) => respond(url === '/api/auth/me' ? viewer(['PROXY_USE'])
      : url === '/api/config' ? { publicBaseUrl: '' } : url.includes('token-usage') ? { days: [], perToken: [] } : []));
    vi.stubGlobal('fetch', fetcher);
    await act(async () => { render(<Tokens />); });
    const tokenReads = () => fetcher.mock.calls.filter(([u]) => u === '/api/proxy-tokens').length;
    expect(tokenReads()).toBe(1);
    await act(async () => { handlers.forEach((h) => h({ source: 'routing', userId: 42 })); await vi.advanceTimersByTimeAsync(5_000); });
    expect(tokenReads()).toBe(1);
    await act(async () => { handlers.forEach((h) => h({ source: 'proxy', userId: 42 })); await vi.advanceTimersByTimeAsync(999); });
    expect(tokenReads()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(tokenReads()).toBe(2);
  });
});

describe('api GETs over the socket', () => {
  function connectedClient() {
    MockSocket.instances = [];
    const client = new LiveClient({
      url: () => 'ws://test/api/ws',
      WebSocketImpl: MockSocket as unknown as new (url: string) => WebSocket,
      backoff: () => 60_000,
    });
    registerSocketGet(socketGetVia(client));
    return client;
  }

  it('go over the socket when it is open', async () => {
    const fetcher = vi.fn(() => respond([]));
    vi.stubGlobal('fetch', fetcher);
    const client = connectedClient();
    const off = client.onEvent('usage', () => {}); // something to keep the socket wanted
    const ws = MockSocket.instances[0];
    ws.accept();
    const prices = api.modelPrices();
    const daily = api.statsDaily(7, '2026-12-14');
    const [first, second] = ws.sent.filter((m) => m.op === 'get');
    expect(first).toMatchObject({ op: 'get', path: '/api/model-prices' });
    expect(second).toMatchObject({ path: '/api/stats/daily', query: { days: '7', end: '2026-12-14' } });
    ws.push({ op: 'res', id: first.id, status: 200, body: [{ pattern: 'opus' }] });
    ws.push({ op: 'res', id: second.id, status: 200, body: { days: [] } });
    expect(await prices).toEqual([{ pattern: 'opus' }]);
    expect(await daily).toEqual({ days: [] });
    expect(fetcher).not.toHaveBeenCalled();
    // writes, cancellable reads and refused paths stay on HTTP
    await api.syncPrices();
    await api.me(new AbortController().signal);
    expect(fetcher.mock.calls.map(([u]) => u)).toEqual(['/api/model-prices/sync', '/api/auth/me']);
    expect(ws.sent.filter((m) => m.op === 'get')).toHaveLength(2);
    off(); client.close();
  });

  it('use fetch when the socket is not open', async () => {
    const fetcher = vi.fn(() => respond([{ pattern: 'http' }]));
    vi.stubGlobal('fetch', fetcher);
    const client = connectedClient();
    const off = client.onEvent('usage', () => {});
    // still connecting
    expect(await api.modelPrices()).toEqual([{ pattern: 'http' }]);
    expect(fetcher.mock.calls.map(([u]) => u)).toEqual(['/api/model-prices']);
    expect(MockSocket.instances[0].sent).toEqual([]);
    off(); client.close();
  });

  it('mirror the server’s path rules and split the query', () => {
    expect(socketPath('/api/accounts')).toBe(true);
    expect(socketPath('/api/auth/me')).toBe(true);
    expect(socketPath('/api/auth/login')).toBe(false);
    expect(socketPath('/api/ws')).toBe(false);
    expect(socketPath('/api/a/../b')).toBe(false);
    expect(socketPath('/api/model-prices/a%2Fb')).toBe(false);
    expect(socketPath('/healthz')).toBe(false);
    expect(splitQuery('/api/x?a=1&b=2&b=3')).toEqual(['/api/x', { a: '1', b: ['2', '3'] }]);
    expect(splitQuery('/api/x')).toEqual(['/api/x', undefined]);
  });
});
