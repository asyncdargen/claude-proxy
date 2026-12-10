// Record only whether this browser chose SSO and when it last retried automatically.
// Tabs share the same OIDC transaction cookie, so they also share the retry cooldown.
const MARK_KEY = 'cp-sso-auto';
const GUARD_KEY = 'cp-sso-auto-at';
export const AUTO_SSO_GUARD_MS = 60_000;

export function rememberSso(): void {
  try { localStorage.setItem(MARK_KEY, '1'); } catch { /* storage disabled */ }
}

export function forgetSso(): void {
  try {
    localStorage.removeItem(MARK_KEY);
    localStorage.removeItem(GUARD_KEY);
  } catch { /* storage disabled */ }
}

/** Claim one attempt across tabs where the browser supports Web Locks. */
export async function claimAutoSso(opts: {
  ssoEnabled: boolean;
  hasError: boolean;
  now?: number;
  signal?: AbortSignal;
}): Promise<boolean> {
  if (!opts.ssoEnabled || opts.hasError) return false;

  function claim(): boolean {
    if (opts.signal?.aborted || localStorage.getItem(MARK_KEY) !== '1') return false;
    const now = opts.now ?? Date.now();
    const last = Number(localStorage.getItem(GUARD_KEY) || 0);
    if (now - last < AUTO_SSO_GUARD_MS) return false;
    localStorage.setItem(GUARD_KEY, String(now));
    return true;
  }

  try {
    if (navigator.locks) return await navigator.locks.request(GUARD_KEY, { signal: opts.signal }, claim);
    return claim();
  } catch {
    return false;
  }
}

export const navigation = {
  start(url: string): void { window.location.assign(url); },
};

/** Fired by the API client when an authenticated call gets 401 (session expired or revoked). */
export const SESSION_EXPIRED_EVENT = 'cp-session-expired';
