// "Claude Desktop" guide on the Proxy Tokens page: Desktop's third-party inference pointed at this
// proxy's gateway, set up either by hand in the app or by one script that writes the config file.
import { useState } from 'react';
import {
  DESKTOP_CONFIG_DIR, DESKTOP_CONFIG_DIR_FALLBACK_WINDOWS, desktopBaseUrl, desktopConfigJson, desktopQuick, desktopScript,
} from '../claudeDesktop';
import { CodeBlock, Copy, Modal, OsTabs, Segmented, useStoredOs } from '../ui';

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
  const menu = os === 'mac' ? 'the menu bar' : 'the app menu (☰ top-left)';

  return (
    <Modal title="Connect Claude Desktop" onClose={onClose} width={760}>
      <div className="desk-guide">
        <div className="connect-tabs">
          <OsTabs value={os} onChange={setOs} />
          <Segmented<Way> value={way} onChange={setWay} options={[
            { value: 'quick', label: 'Quick install' },
            { value: 'app', label: 'In the app' },
            { value: 'script', label: 'Script' },
            { value: 'json', label: 'JSON' },
          ]} />
        </div>
        {!token && (
          <p className="hint desk-note">Create a token first and it is filled in here; otherwise replace <span className="mono">&lt;your-proxy-token&gt;</span>.</p>
        )}
        {os === 'linux' && (
          <p className="hint desk-note">Claude Desktop has no official Linux build; community builds may keep their config elsewhere.</p>
        )}

        {way === 'quick' && (
          <>
            <p className="hint desk-note">
              Quit Claude Desktop, then paste into {os === 'windows' ? 'PowerShell' : 'a terminal'}. It downloads this
              proxy's installer, which writes the profile named by <span className="mono">appliedId</span> under{' '}
              <span className="mono">{DESKTOP_CONFIG_DIR[os]}</span>
              {os !== 'windows' && <> (needs <span className="mono">python3</span>)</>} and keeps a timestamped backup.
              No <span className="mono">_meta.json</span> yet? Do steps 1–2 of “In the app” once.
            </p>
            <CodeBlock text={desktopQuick(os, base, tok)} />
          </>
        )}

        {way === 'app' && (
          <ol className="desk-steps">
            <li><b>Help → Troubleshooting → Enable Developer Mode</b> in {menu}. The app restarts.</li>
            <li><b>Developer → Configure Third-Party Inference</b> (once set up: profile menu → <b>Inference configuration</b>).</li>
            <li>
              Under <b>Connection</b>:
              <table className="desk-fields">
                <tbody>
                  <Field name="Inference provider" value="Gateway" />
                  <Field name="Credential kind" value="Static API key" />
                  <Field name="Gateway base URL" value={url} copy />
                  <Field name="Gateway API key" value={tok} copy={!!token} />
                  <Field name="Gateway auth scheme" value="bearer" />
                </tbody>
              </table>
              <span className="hint">The base URL ends at <span className="mono">/gateway</span> — no <span className="mono">/v1</span>, Desktop adds it.</span>
            </li>
            <li><b>Test connection</b>, then <b>Models → Test model discovery</b> should list the models.</li>
          </ol>
        )}

        {way === 'script' && (
          <>
            <p className="hint desk-note">
              Quit Claude Desktop, then run in {os === 'windows' ? 'PowerShell' : 'a terminal'}. It writes the profile
              named by <span className="mono">appliedId</span> in <span className="mono">_meta.json</span> under{' '}
              <span className="mono">{DESKTOP_CONFIG_DIR[os]}</span>
              {os === 'windows' && <> (or <span className="mono">{DESKTOP_CONFIG_DIR_FALLBACK_WINDOWS}</span>)</>}
              {os !== 'windows' && <> (needs <span className="mono">python3</span>)</>}, keeping a timestamped backup.
              No <span className="mono">_meta.json</span> yet? Do steps 1–2 of “In the app” once.
            </p>
            <CodeBlock text={desktopScript(os, base, tok)} />
          </>
        )}

        {way === 'json' && (
          <>
            <p className="hint desk-note">
              The profile file in <span className="mono">{DESKTOP_CONFIG_DIR[os]}</span> — the one named by{' '}
              <span className="mono">appliedId</span> in <span className="mono">_meta.json</span>.
            </p>
            <CodeBlock text={json} />
            <button type="button" className="ghost sm" onClick={() => download('claude-desktop-gateway.json', json)}>Download .json</button>
          </>
        )}

        <p className="hint desk-foot">This config turns off Desktop's auto-updates and dictation — update Claude Desktop by hand.</p>
      </div>
    </Modal>
  );
}
