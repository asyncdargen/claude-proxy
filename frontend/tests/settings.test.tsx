import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Settings } from '../src/pages/Settings';
import type { RuntimeSettingDto } from '../src/api';

const row = (over: Partial<RuntimeSettingDto>): RuntimeSettingDto => ({
  key: 'X', section: 'Model catalogue', type: 'bool', description: 'd', default: 'true',
  envValue: null, override: null, effective: 'true', source: 'default', min: null, max: null, choices: null, ...over,
});

const rows: RuntimeSettingDto[] = [
  row({ key: 'ENABLE_LIMIT_PROBE', section: 'Limit probe', envValue: 'true', source: 'env' }),
  row({ key: 'ENABLE_MODELS_REFRESH' }),
  row({ key: 'MODELS_REFRESH_HOURS', type: 'double', default: '6', effective: '2.0', override: '2.0', source: 'override', min: 0.25, max: 720 }),
];

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function stubFetch() {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (method === 'GET') return new Response(JSON.stringify(rows));
    const key = url.split('/').pop()!;
    const base = rows.find((r) => r.key === key)!;
    if (method === 'DELETE') return new Response(JSON.stringify({ ...base, override: null, effective: '6', source: 'default' }));
    const v = String((JSON.parse(init.body as string) as { value: unknown }).value);
    return new Response(JSON.stringify({ ...base, override: v, effective: v, source: 'override' }));
  }));
  return calls;
}

it('shows source badges and saves only changed settings', async () => {
  const calls = stubFetch();
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Configure all at once' }));
  const field = (await screen.findByText('ENABLE_MODELS_REFRESH')).closest('.rs-field') as HTMLElement;
  expect(field.querySelector('.badge')!.textContent).toBe('default');
  expect(screen.getByText('override')).toBeTruthy();
  expect(screen.getByText('env')).toBeTruthy();

  fireEvent.click(field.querySelector('input[type=checkbox]')!);
  fireEvent.click(screen.getByRole('button', { name: 'Save 1 change' }));
  await screen.findByText(/Saved 1 setting/);
  const puts = calls.filter((c) => c.method === 'PUT');
  expect(puts).toEqual([{ method: 'PUT', url: '/api/settings/runtime/ENABLE_MODELS_REFRESH', body: { value: false } }]);
});

it('resets an override and walks the sections in the wizard', async () => {
  const calls = stubFetch();
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Configure all at once' }));
  const hours = (await screen.findByText('MODELS_REFRESH_HOURS')).closest('.rs-field') as HTMLElement;
  fireEvent.click(hours.querySelector('button')!);
  await vi.waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
  await vi.waitFor(() => expect(hours.querySelector('.badge')!.textContent).toBe('default'));

  fireEvent.click(screen.getByRole('button', { name: 'Wizard' }));
  expect(screen.getByText('ENABLE_LIMIT_PROBE')).toBeTruthy();
  expect(screen.queryByText('ENABLE_MODELS_REFRESH')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(screen.getByText('ENABLE_MODELS_REFRESH')).toBeTruthy();
});
