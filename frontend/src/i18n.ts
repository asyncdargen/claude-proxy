// UI language. English strings are the keys: t('Save') returns the Russian entry when the
// language is ru, the English text otherwise, so a missing translation degrades to English
// instead of to a blank. Dictionaries live per area in i18n/*.ts.
import { useSyncExternalStore } from 'react';
import { RU } from './i18n/index';

export type Lang = 'en' | 'ru';
const KEY = 'cp-lang';

function initial(): Lang {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'en' || v === 'ru') return v;
  } catch { /* ignore */ }
  return typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('ru') ? 'ru' : 'en';
}

let current: Lang = initial();
const listeners = new Set<() => void>();

export const getLang = (): Lang => current;

export function setLang(l: Lang) {
  if (l === current) return;
  current = l;
  try { localStorage.setItem(KEY, l); } catch { /* ignore */ }
  if (typeof document !== 'undefined') document.documentElement.lang = l;
  listeners.forEach((f) => f());
}

export function useLang(): Lang {
  return useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f); }, getLang, getLang);
}

/** Translate [s]; `{name}` placeholders are filled from [vars] after translation. */
export function t(s: string, vars?: Record<string, string | number>): string {
  let out = current === 'ru' ? RU[s] ?? s : s;
  if (vars) for (const k in vars) out = out.split(`{${k}}`).join(String(vars[k]));
  return out;
}

/** English or Russian plural: plural(n, 'user', 'users', ['пользователь', 'пользователя', 'пользователей']). */
export function plural(n: number, one: string, many: string, ru?: [string, string, string]): string {
  if (current !== 'ru' || !ru) return n === 1 ? one : many;
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? ru[0] : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? ru[1] : ru[2];
}
