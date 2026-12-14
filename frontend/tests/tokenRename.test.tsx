import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProxyTokenDto } from '../src/api';
import { TokenSettingsModal } from '../src/pages/tokenSettings';

afterEach(cleanup);

const token = { id: 7, name: 'old', userId: 1, createdAt: '2026-12-01T00:00:00Z', lastUsedAt: null, enabled: true } as ProxyTokenDto;
const extra = { title: 'Default model', hint: '', initial: '', render: () => null, save: vi.fn() };

function open() {
  const calls = { setEnabled: vi.fn(), setService: vi.fn(), rename: vi.fn(async () => []) };
  const onChanged = vi.fn();
  render(<TokenSettingsModal token={token} calls={calls} extra={extra} onClose={() => {}} onChanged={onChanged} />);
  return { calls, onChanged };
}

it('renames on Save, trimmed, and sends nothing else that did not change', async () => {
  const { calls, onChanged } = open();
  fireEvent.change(screen.getByPlaceholderText('e.g. laptop'), { target: { value: '  laptop  ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Configure all at once' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(calls.rename).toHaveBeenCalledWith(7, 'laptop');
  expect(calls.setEnabled).not.toHaveBeenCalled();
  expect(calls.setService).not.toHaveBeenCalled();
  expect(extra.save).not.toHaveBeenCalled();
});

it('an unchanged name is not sent, and a blank one blocks the wizard', () => {
  const { calls } = open();
  fireEvent.change(screen.getByPlaceholderText('e.g. laptop'), { target: { value: '   ' } });
  expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByPlaceholderText('e.g. laptop'), { target: { value: 'old' } });
  expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(false);
  expect(calls.rename).not.toHaveBeenCalled();
});
