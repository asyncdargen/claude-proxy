import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ModelPicker, splitModels, takesEffort } from '../src/chat/ModelPicker';
import { getChatEffort } from '../src/api';

const m = (id: string, label = id) => ({ id, label });
const models = [
  m('claude-haiku-4-5-20251001', 'Haiku 4.5'), m('claude-sonnet-5', 'Sonnet 5'), m('claude-sonnet-5-5', 'Sonnet 5.5'),
  m('claude-opus-5', 'Opus 5'), m('claude-opus-5-5', 'Opus 5.5'), m('claude-fable-5-1', 'Fable 5.1'), m('claude-opus-4-8', 'Opus 4.8'),
];

// a plain in-memory storage: the runtime's own localStorage is not usable under this jsdom setup
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, String(v)); },
    removeItem: (k: string) => { data.delete(k); }, clear: () => data.clear(),
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('model picker', () => {
  it('leads with the newest Opus, Fable, Sonnet and Haiku in that order', () => {
    const { top, rest } = splitModels(models);
    expect(top.map((x) => x.id)).toEqual(['claude-opus-5-5', 'claude-fable-5-1', 'claude-sonnet-5-5', 'claude-haiku-4-5-20251001']);
    expect(rest.map((x) => x.id).sort()).toEqual(['claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5']);
  });

  it('offers effort everywhere but Haiku', () => {
    expect(takesEffort('claude-opus-5-5')).toBe(true);
    expect(takesEffort('claude-haiku-4-5-20251001')).toBe(false);
  });

  it('hides the rest behind More models and stores the effort', () => {
    render(<ModelPicker models={models} value="claude-opus-5-5" onChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Model: Opus 5.5/ }));
    expect(screen.queryByText('Opus 4.8')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /More models/ }));
    expect(screen.getByText('Opus 4.8')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'High' }));
    expect(getChatEffort()).toBe('high');
  });
});
