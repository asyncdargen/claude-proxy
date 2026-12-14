import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { UserDto } from '../src/api';
import { isRealAdmin, ViewAsBanner } from '../src/ViewAs';

afterEach(() => { cleanup(); vi.useRealTimers(); });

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
