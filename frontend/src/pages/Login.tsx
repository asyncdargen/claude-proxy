import { useEffect, useState } from 'react';
import { claimAutoSso, forgetSso, navigation, rememberSso } from '../ssoAuto';
import { api, OidcPublicConfig, UserDto } from '../api';
import { Icon, LangToggle } from '../ui';
import { t } from '../i18n';

// The callback only ever sends one of these fixed codes; anything else is shown generically.
const SSO_ERRORS: Record<string, string> = {
  idp_error: 'The identity provider cancelled or refused sign-in.',
  invalid_request: 'Sign-in expired or was started elsewhere. Try again.',
  token_error: 'Could not verify the identity provider response.',
  forbidden: 'Your account is not allowed to use this panel.',
  no_account: 'No panel account is linked to this identity. Ask an admin.',
  pending: 'Account created. Waiting for admin approval.',
  unavailable: 'Identity provider unreachable. Try again later.',
};

export function Login({ onLogin, autoSso }: { onLogin: (u: UserDto) => void; autoSso: boolean }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sso, setSso] = useState<OidcPublicConfig | null>(null);

  const [ssoError] = useState(() => new URLSearchParams(window.location.search).get('sso_error'));

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (ssoError !== null) {
      forgetSso();
      setErr(Object.prototype.hasOwnProperty.call(SSO_ERRORS, ssoError)
        ? t(SSO_ERRORS[ssoError]) : t('SSO sign-in failed.'));
      const params = new URLSearchParams(window.location.search);
      params.delete('sso_error');
      const rest = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash);
    }
    api.oidcConfig(signal).then(async (config) => {
      const start = autoSso && config.startUrl && await claimAutoSso({
        ssoEnabled: config.enabled, hasError: ssoError !== null, signal,
      });
      if (signal.aborted) return;
      if (start && config.startUrl) navigation.start(config.startUrl);
      else setSso(config);
    }).catch(() => {
      if (!signal.aborted) setSso({ enabled: false, passwordLogin: true });
    });
    return () => controller.abort();
  }, [autoSso, ssoError]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const u = await api.login(username, password);
      forgetSso();
      onLogin(u);
    } catch (e: any) {
      setErr(e.message || t('Sign-in failed'));
    } finally {
      setBusy(false);
    }
  }

  // Until the SSO config arrives, show neither form nor button — avoids flashing a password form
  // that SSO-only deployments then hide.
  const passwordLogin = sso !== null && sso.passwordLogin;

  return (
    <div className="login-wrap">
      <div className="login-prefs"><LangToggle /></div>
      <form className="panel login-card" onSubmit={submit}>
        <div className="brand login-brand">
          <span className="dot" style={{ color: '#fdf3ea' }}><Icon name="sparkle" size={13} /></span>
          <span className="name">claude-proxy</span>
        </div>
        {sso?.enabled && sso.startUrl && (
          // A full navigation (not fetch): the server redirects to the IdP. startUrl is the
          // callback's origin, so the transaction cookie lands on the host the IdP returns to.
          <button type="button" style={{ width: '100%', marginBottom: passwordLogin ? 14 : 0 }}
            onClick={() => { rememberSso(); navigation.start(sso.startUrl!); }}>{sso.buttonLabel || t('Sign in with SSO')}</button>
        )}
        {passwordLogin && (
          <>
            <label className="field">
              <span>{t('Username')}</span>
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus={!sso?.enabled} />
            </label>
            <label className="field">
              <span>{t('Password')}</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
          </>
        )}
        {err && <div className="err">{err}</div>}
        {passwordLogin && <button className="login-submit" disabled={busy} type="submit">{busy ? '…' : t('Sign in')}</button>}
      </form>
    </div>
  );
}
