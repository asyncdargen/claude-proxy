// Automatic SSO re-login.
//
// An SSO panel session lasts OIDC_SESSION_TTL_HOURS (12 h by default) and is never extended.
// When it ends the IdP session is usually still alive, so the SSO round-trip completes without
// a password — the user only had to click the button. To skip that click, the login screen starts SSO by
// itself when this browser last signed in via SSO.
//
// - The mark is set when the SSO button is clicked and cleared on explicit logout and on password
//   login: after "Log out" the user sees the login screen instead of an instant re-login.
// - No auto-start while an `sso_error` is in the URL: the error has to be shown.
// - Loop guard: at most one automatic start per minute per tab (sessionStorage). If the IdP
//   cannot finish silently, the ordinary button is still there.
// Session lifetime and server-side checks are unchanged.

const MARK_KEY = 'cp-sso-auto';
const GUARD_KEY = 'cp-sso-auto-at';
export const AUTO_SSO_GUARD_MS = 60_000;

export function rememberSso(): void {
  try { localStorage.setItem(MARK_KEY, '1'); } catch { /* no storage: just no auto-login */ }
}

export function forgetSso(): void {
  try { localStorage.removeItem(MARK_KEY); } catch { /* see above */ }
}

/** True when the login screen may start SSO automatically; records the attempt time. */
export function claimAutoSso(opts: { ssoEnabled: boolean; hasError: boolean; now?: number }): boolean {
  if (!opts.ssoEnabled || opts.hasError) return false;
  const now = opts.now ?? Date.now();
  try {
    if (localStorage.getItem(MARK_KEY) !== '1') return false;
    const last = Number(sessionStorage.getItem(GUARD_KEY) || 0);
    if (now - last < AUTO_SSO_GUARD_MS) return false;
    sessionStorage.setItem(GUARD_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

export const navigation = {
  start(url: string): void { window.location.assign(url); },
};

/** Fired by the API client when an authenticated call gets 401 (session expired or revoked). */
export const SESSION_EXPIRED_EVENT = 'cp-session-expired';
