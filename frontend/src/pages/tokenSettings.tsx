// The Edit dialog of a proxy (cxp_) or routing (cxr_) token. Both kinds share the access
// switches; each adds one datapath-specific setting — the forced default model on a proxy token,
// the static system prompt on a routing token. Laid out as a Wizard: name and access first, then that
// setting. Nothing is written until Save, and only what actually changed is sent.
import { ReactNode, useState } from 'react';
import { ProxyTokenDto } from '../api';
import { Modal, Switch, Wizard, WizardStep } from '../ui';

export interface TokenSettingsApi {
  setEnabled: (id: number, v: boolean) => Promise<unknown>;
  setService: (id: number, v: boolean) => Promise<unknown>;
  rename: (id: number, name: string) => Promise<unknown>;
}

function SwitchRow({ title, hint, checked, onChange }: {
  title: string; hint: ReactNode; checked: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <div className="setting-row">
      <span className="setting-text">
        <b>{title}</b>
        <span className="hint">{hint}</span>
      </span>
      <Switch checked={checked} onChange={onChange} label={title} />
    </div>
  );
}

/**
 * `extra` is the datapath-specific step: its current value, how to render it, and how to save it.
 * The value is a string either way (model id / prompt text); blank means "unset".
 */
export function TokenSettingsModal({ token, calls, extra, onClose, onChanged }: {
  token: ProxyTokenDto;
  calls: TokenSettingsApi;
  extra: {
    title: string;
    hint: ReactNode;
    initial: string;
    render: (value: string, set: (v: string) => void) => ReactNode;
    save: (id: number, value: string | null) => Promise<unknown>;
  };
  onClose: () => void;
  onChanged: () => void;
}) {
  const [name, setName] = useState(token.name ?? '');
  const [enabled, setEnabled] = useState(token.enabled);
  const [service, setService] = useState(!!token.service);
  const [value, setValue] = useState(extra.initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setErr(null); setBusy(true);
    try {
      if (name.trim() !== (token.name ?? '')) await calls.rename(token.id, name.trim());
      if (enabled !== token.enabled) await calls.setEnabled(token.id, enabled);
      if (service !== !!token.service) await calls.setService(token.id, service);
      if (value.trim() !== extra.initial.trim()) await extra.save(token.id, value.trim() || null);
      onChanged();
      onClose();
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }

  const nameError = name.trim() ? null : 'Give the token a name';
  const steps: WizardStep[] = [
    {
      key: 'access', title: 'Access',
      hint: 'Both switches are reversible — use them instead of deleting a token you may need again.',
      invalid: nameError,
      content: (
        <div className="setting-list">
          <label className="field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={128} placeholder="e.g. laptop"
              aria-invalid={!!nameError} />
            <span className="hint">A label for you only — renaming doesn't change the token itself.</span>
          </label>
          <SwitchRow title="Enabled" checked={enabled} onChange={setEnabled}
            hint="Off = clients using this token get 401 immediately, without revoking it." />
          <SwitchRow title="Service token" checked={service} onChange={setService}
            hint="For a bot or pipeline, not your own work: window attribution shows its spend apart from yours." />
        </div>
      ),
    },
    { key: 'extra', title: extra.title, hint: extra.hint, content: extra.render(value, setValue) },
  ];

  return (
    <Modal title={`Token · ${token.name}`} onClose={onClose} width={560}>
      <Wizard steps={steps} finishLabel="Save" busy={busy} onFinish={save} onCancel={onClose} error={err} />
    </Modal>
  );
}
