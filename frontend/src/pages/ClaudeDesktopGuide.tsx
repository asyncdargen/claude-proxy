// "Claude Desktop" guide on the Proxy Tokens page: Desktop's third-party inference pointed at this
// proxy's gateway, set up either by hand in the app or by one script that writes the config file.
import { useState } from 'react';
import {
  DESKTOP_CONFIG_DIR, DESKTOP_CONFIG_DIR_FALLBACK_WINDOWS, desktopBaseUrl, desktopConfigJson, desktopQuick, desktopScript,
} from '../claudeDesktop';
import { CodeBlock, Copy, Modal, OsTabs, Segmented, tNode, useStoredOs } from '../ui';
import { t } from '../i18n';

type Way = 'quick' | 'app' | 'script' | 'json';

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Field({ name, value, copy }: { name: string; value: string; copy?: boolean }) {
  return (
    <tr>
      <th scope="row">{name}</th>
      <td>
        {copy
          ? <div className="copyfield"><span className="mono">{value}</span><Copy text={value} /></div>
          : <span className="mono">{value}</span>}
      </td>
    </tr>
  );
}

export function ClaudeDesktopGuide({ base, token, onClose }: {
  /** The gateway base URL (`<origin>/gateway`). */
  base: string;
  /** A token created on the page just now, or null — then a placeholder the user swaps in. */
  token: string | null;
  onClose: () => void;
}) {
  const [os, setOs] = useStoredOs();
  const [way, setWay] = useState<Way>('quick');
  const tok = token ?? '<your-proxy-token>';
  const url = desktopBaseUrl(base);
  const json = desktopConfigJson(base, tok);
  const menu = os === 'mac' ? t('the menu bar') : t('the app menu (☰ top-left)');
  const shell = os === 'windows' ? 'PowerShell' : t('a terminal');
  const mono = (x: string) => <span className="mono">{x}</span>;
  const dir = mono(DESKTOP_CONFIG_DIR[os]);
  const python = os !== 'windows' ? tNode(' (needs {python3})', { python3: mono('python3') }) : null;
  const noMeta = tNode('No {meta} yet? Do steps 1–2 of “In the app” once.', { meta: mono('_meta.json') });

  return (
    <Modal title={t('Connect Claude Desktop')} onClose={onClose} width={760}>
      <div className="desk-guide">
        <div className="connect-tabs">
          <OsTabs value={os} onChange={setOs} />
          <Segmented<Way> value={way} onChange={setWay} options={[
            { value: 'quick', label: t('Quick install') },
            { value: 'app', label: t('In the app') },
            { value: 'script', label: t('Script') },
            { value: 'json', label: 'JSON' },
          ]} />
        </div>
        {!token && (
          <p className="hint desk-note">{tNode('Create a token to fill it in here, or replace {placeholder}.', { placeholder: mono('<your-proxy-token>') })}</p>
        )}
        {os === 'linux' && (
          <p className="hint desk-note">{t('Claude Desktop has no official Linux build. Community builds may keep their config elsewhere.')}</p>
        )}

        {way === 'quick' && (
          <>
            <p className="hint desk-note">
              {tNode('Quit Claude Desktop and paste this into {shell}. The installer writes the profile named by {appliedId} under {dir}{python} and keeps a timestamped backup.',
                { shell, appliedId: mono('appliedId'), dir, python })}{' '}
              {noMeta}
            </p>
            <CodeBlock text={desktopQuick(os, base, tok)} />
          </>
        )}

        {way === 'app' && (
          <ol className="desk-steps">
            <li>{tNode('{path} in {menu}. The app restarts.', { path: <b>Help → Troubleshooting → Enable Developer Mode</b>, menu })}</li>
            <li>{tNode('{path} (later: profile menu → {item}).', { path: <b>Developer → Configure Third-Party Inference</b>, item: <b>Inference configuration</b> })}</li>
            <li>
              {tNode('Under {section}:', { section: <b>Connection</b> })}
              <table className="desk-fields">
                <tbody>
                  <Field name="Inference provider" value="Gateway" />
                  <Field name="Credential kind" value="Static API key" />
                  <Field name="Gateway base URL" value={url} copy />
                  <Field name="Gateway API key" value={tok} copy={!!token} />
                  <Field name="Gateway auth scheme" value="bearer" />
                </tbody>
              </table>
              <span className="hint">{tNode('The base URL ends at {gateway}, without {v1}: Desktop adds it.', { gateway: mono('/gateway'), v1: mono('/v1') })}</span>
            </li>
            <li>{tNode('{test}, then {discovery} should list the models.', { test: <b>Test connection</b>, discovery: <b>Models → Test model discovery</b> })}</li>
          </ol>
        )}

        {way === 'script' && (
          <>
            <p className="hint desk-note">
              {tNode('Quit Claude Desktop and run this in {shell}. It writes the profile named by {appliedId} in {meta} under {dir}{alt}{python} and keeps a timestamped backup.',
                {
                  shell, appliedId: mono('appliedId'), meta: mono('_meta.json'), dir, python,
                  alt: os === 'windows' ? tNode(' (or {dir})', { dir: mono(DESKTOP_CONFIG_DIR_FALLBACK_WINDOWS) }) : null,
                })}{' '}
              {noMeta}
            </p>
            <CodeBlock text={desktopScript(os, base, tok)} />
          </>
        )}

        {way === 'json' && (
          <>
            <p className="hint desk-note">
              {tNode('The profile file in {dir}, named by {appliedId} in {meta}.', { dir, appliedId: mono('appliedId'), meta: mono('_meta.json') })}
            </p>
            <CodeBlock text={json} />
            <button type="button" className="ghost sm" onClick={() => download('claude-desktop-gateway.json', json)}>{t('Download .json')}</button>
          </>
        )}

        <p className="hint desk-foot">{t('This config turns off auto-updates and dictation. Update Claude Desktop by hand.')}</p>
      </div>
    </Modal>
  );
}
