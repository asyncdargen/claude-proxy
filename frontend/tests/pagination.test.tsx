import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ProxyTokenDto } from '../src/api';
import { PAGE, usePaged } from '../src/ui';
import { TokenUsageSection } from '../src/pages/tokenUsage';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const token = (i: number, over: Partial<ProxyTokenDto> = {}): ProxyTokenDto => ({
  id: i, name: `tok-${String(i).padStart(2, '0')}`, userId: 1, createdAt: '2026-12-01T10:00:00Z',
  lastUsedAt: null, enabled: true, ...over,
});

describe('usePaged', () => {
  it('pages at seven rows and clamps the page when the list shrinks', () => {
    expect(PAGE).toBe(7);
    const { result, rerender } = renderHook(({ items }) => usePaged(items, (n, q) => String(n).includes(q)),
      { initialProps: { items: Array.from({ length: 20 }, (_, i) => i) } });
    expect(result.current.rows).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(result.current.pages).toBe(3);
    act(() => result.current.setPage(2));
    expect(result.current.rows).toEqual([14, 15, 16, 17, 18, 19]);
    // a poll that brings back fewer rows must not leave the view on a page that no longer exists
    rerender({ items: [1, 2, 3] });
    expect(result.current.page).toBe(0);
    expect(result.current.rows).toEqual([1, 2, 3]);
  });
});

describe('token table', () => {
  it('shows seven tokens a page, pages forward and narrows with search', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ days: [], perToken: [] }), { status: 200 }))));
    const tokens = Array.from({ length: 10 }, (_, i) => token(i + 1, i === 9 ? { defaultModel: 'claude-opus-5-5' } : {}));
    render(<TokenUsageSection source="proxy" tokens={tokens} onDelete={() => {}} onToggle={() => {}} emptyHint="none" />);

    expect(screen.getByText('tok-07')).toBeTruthy();
    expect(screen.queryByText('tok-08')).toBeNull();
    expect(screen.getByText('1 / 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('tok-10')).toBeTruthy();
    expect(screen.queryByText('tok-01')).toBeNull();

    // search matches the default model too, and resets to the first page
    fireEvent.change(screen.getByRole('textbox', { name: /Search tokens/ }), { target: { value: 'opus' } });
    expect(screen.getByText('tok-10')).toBeTruthy();
    expect(screen.getByText('1 / 10')).toBeTruthy();
    expect(screen.queryByText('1 / 2')).toBeNull();

    fireEvent.change(screen.getByRole('textbox', { name: /Search tokens/ }), { target: { value: 'zzz' } });
    expect(screen.getByText(/No tokens match/)).toBeTruthy();
  });

  it('hides search and pager for a short list', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ days: [], perToken: [] }), { status: 200 }))));
    render(<TokenUsageSection source="routing" tokens={[token(1), token(2)]} onDelete={() => {}} onToggle={() => {}} emptyHint="none" />);
    expect(screen.queryByRole('textbox', { name: /Search tokens/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();
  });
});
