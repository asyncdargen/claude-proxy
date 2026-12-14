import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ProxyTokenDto, TokenUsageSeries } from '../src/api';
import { TokenUsageSection } from '../src/pages/tokenUsage';
import { Tokens } from '../src/pages/Tokens';

const respond = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200 }));

const token = (i: number, over: Partial<ProxyTokenDto> = {}): ProxyTokenDto => ({
  id: i, name: `tok-${i}`, userId: 1, createdAt: '2026-12-01T10:00:00Z', lastUsedAt: null, enabled: true, ...over,
});
const series = (tokenId: number | null, name: string | null, perDay: number[], totalCost = 1): TokenUsageSeries => ({
  tokenId, name, cost: perDay, tokens: perDay.map((v) => v * 1000), requests: perDay.map((v) => (v > 0 ? 1 : 0)),
  totalCost, totalTokens: 1000, totalRequests: 3,
});

// node's own localStorage stub (no --localstorage-file) has no methods; give each test a real one
beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: () => null, get length() { return m.size; },
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('usage by token filters', () => {
  const usage = {
    days: ['2026-12-13', '2026-12-14'],
    perToken: [
      series(1, 'tok-1', [1, 2], 5),          // live and used
      series(2, 'tok-2', [0, 0], 3),          // live, used before the range only
      series(9, null, [0.5, 0], 2),           // deleted, used in the range
    ],
  };
  const mount = () => {
    vi.stubGlobal('fetch', vi.fn(() => respond(usage)));
    render(<TokenUsageSection source="proxy" tokens={[token(1), token(2)]} onDelete={() => {}} onToggle={() => {}} emptyHint="none" />);
  };
  const rowsOf = async () => {
    const table = await screen.findByRole('table', { name: 'Usage by token' });
    return within(table).getAllByRole('row').slice(1).map((r) => r.querySelector('.trunc')?.textContent);
  };

  it('hides deleted and unused tokens by default and says how many', async () => {
    mount();
    expect(await rowsOf()).toEqual(['tok-1']);
    expect(screen.getByTestId('usage-hidden').textContent).toBe('2 hidden');
  });

  it('shows deleted tokens when switched off, and remembers it', async () => {
    mount();
    await rowsOf();
    fireEvent.click(screen.getByRole('checkbox', { name: /Hide deleted/ }));
    expect(await rowsOf()).toEqual(['tok-1', 'deleted #9']);
    expect(screen.getByTestId('usage-hidden').textContent).toBe('1 hidden');
    expect(JSON.parse(localStorage.getItem('cp-token-usage-filter')!)).toEqual({ hideDeleted: false, hideUnused: true });
  });

  it('shows tokens unused in the period when switched off', async () => {
    mount();
    await rowsOf();
    fireEvent.click(screen.getByRole('checkbox', { name: /Hide unused/ }));
    expect(await rowsOf()).toEqual(['tok-1', 'tok-2']);
    fireEvent.click(screen.getByRole('checkbox', { name: /Hide deleted/ }));
    expect(await rowsOf()).toEqual(['tok-1', 'tok-2', 'deleted #9']);
    expect(screen.queryByTestId('usage-hidden')).toBeNull();
  });

  it('sorts the usage table by a clicked column', async () => {
    localStorage.setItem('cp-token-usage-filter', JSON.stringify({ hideDeleted: false, hideUnused: false }));
    mount();
    await rowsOf();
    const table = screen.getByRole('table', { name: 'Usage by token' });
    fireEvent.click(within(table).getByRole('button', { name: /All-time/ }));
    expect(await rowsOf()).toEqual(['tok-1', 'tok-2', 'deleted #9']);
    fireEvent.click(within(table).getByRole('button', { name: /All-time/ }));
    expect(await rowsOf()).toEqual(['deleted #9', 'tok-2', 'tok-1']);
  });
});

describe('Proxy Tokens page', () => {
  function mountPage() {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.startsWith('/api/proxy-tokens')) return respond([token(1)]);
      if (url.startsWith('/api/config')) return respond({ publicBaseUrl: 'https://proxy.example.com' });
      if (url.startsWith('/api/stats/mine/token-usage')) return respond({ days: [], perToken: [] });
      return Promise.resolve(new Response('{}', { status: 404 }));
    }));
    render(<Tokens />);
  }

  it('opens the Claude Desktop guide with OS tabs and a base URL without /v1', async () => {
    mountPage();
    await screen.findByText('https://proxy.example.com/gateway');
    fireEvent.click(screen.getByRole('button', { name: /Claude Desktop/ }));
    const dialog = document.querySelector('.modal') as HTMLElement;
    expect(within(dialog).getByText('Connect Claude Desktop')).toBeTruthy();
    for (const os of ['Windows', 'macOS', 'Linux']) expect(within(dialog).getByRole('button', { name: os })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'macOS' }));
    expect(dialog.textContent).toContain('curl -fsSL https://proxy.example.com/api/install-desktop.sh | bash -s -- <your-proxy-token>');
    fireEvent.click(within(dialog).getByRole('button', { name: 'In the app' }));
    expect(within(dialog).getByText('https://proxy.example.com/gateway')).toBeTruthy();
    expect(dialog.textContent).not.toContain('/gateway/v1');

    fireEvent.click(within(dialog).getByRole('button', { name: 'macOS' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Script' }));
    expect(dialog.textContent).toContain('Library/Application Support/Claude-3p/configLibrary');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Windows' }));
    expect(dialog.textContent).toContain('$env:LOCALAPPDATA');
    fireEvent.click(within(dialog).getByRole('button', { name: 'JSON' }));
    expect(dialog.textContent).toContain('"inferenceGatewayBaseUrl": "https://proxy.example.com/gateway"');
    expect(dialog.textContent).toContain('<your-proxy-token>');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(document.querySelector('.modal')).toBeNull();
  });
});
