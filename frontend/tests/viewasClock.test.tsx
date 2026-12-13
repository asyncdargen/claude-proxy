import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { UserDto } from '../src/api';
import { clockParts, SidebarClock } from '../src/SidebarClock';
import { isRealAdmin, ViewAsBanner } from '../src/ViewAs';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it('clockParts shows the zone time next to UTC', () => {
  const at = new Date('2026-12-14T12:34:56Z');
  const tokyo = clockParts(at, 'Asia/Tokyo');
  expect(tokyo.local).toBe('21:34:56');
  expect(tokyo.localShort).toBe('21:34');
  expect(tokyo.utc).toBe('12:34:56');
  expect(tokyo.iana).toBe('Asia/Tokyo');
  expect(tokyo.isUtc).toBe(false);
  expect(clockParts(at, 'UTC').isUtc).toBe(true);
});

it('SidebarClock ticks every second', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
  render(<SidebarClock />);
  const utc = () => screen.getAllByText(/^\d\d:\d\d:\d\d$/).map((n) => n.textContent);
  expect(utc()).toContain('12:00:00');
  act(() => { vi.advanceTimersByTime(1010); });
  expect(utc()).toContain('12:00:01');
  act(() => { vi.advanceTimersByTime(3000); });
  expect(utc()).toContain('12:00:04');
});

const bob = { id: 7, username: 'bob', roles: ['user'], permissions: ['PROXY_USE'] } as unknown as UserDto;

it('banner only renders while impersonating', () => {
  const { container, rerender } = render(<ViewAsBanner user={bob} />);
  expect(container.textContent).toBe('');
  rerender(<ViewAsBanner user={{ ...bob, impersonating: { id: 7, username: 'bob' }, realUser: { id: 1, username: 'admin' } }} />);
  expect(screen.getByRole('status').textContent).toContain('Viewing as bob');
  expect(screen.getByRole('button', { name: 'Return to admin' })).toBeTruthy();
});

it('isRealAdmin looks at the real account, not the viewed one', () => {
  expect(isRealAdmin(bob)).toBe(false);
  expect(isRealAdmin({ ...bob, permissions: ['ADMIN'] })).toBe(true);
  expect(isRealAdmin({ ...bob, impersonating: { id: 7, username: 'bob' }, realUser: { id: 1, username: 'admin' } })).toBe(true);
});
