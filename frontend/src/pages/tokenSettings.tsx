// The Edit dialog of a proxy (cxp_) or routing (cxr_) token. Both kinds share the access
// switches; each adds one datapath-specific setting — the forced default model on a proxy token,
// the static system prompt on a routing token. Laid out as a Wizard: name and access first, then that
// setting. Nothing is written until Save, and only what actually changed is sent.
import { ReactNode, useState } from 'react';
import { ProxyTokenDto } from '../api';
import { Modal, Switch, Wizard, WizardStep } from '../ui';
import { t } from '../i18n';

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

  const nameError = name.trim() ? null : t('Name is required');
  const steps: WizardStep[] = [
    {
      key: 'access', title: t('Access'),
      invalid: nameError,
      content: (
        <div className="token-access">
          <label className="field">
            <span>{t('Name')}</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={128} placeholder={t('e.g. laptop')}
              aria-invalid={!!nameError} />
          </label>
          <div className="setting-list">
            <SwitchRow title={t('Enabled')} checked={enabled} onChange={setEnabled}
              hint={t('Off: requests get 401. The token is kept.')} />
            <SwitchRow title={t('Service token')} checked={service} onChange={setService}
              hint={t('For bots and pipelines. Spend is shown separately.')} />
          </div>
        </div>
      ),
    },
    { key: 'extra', title: extra.title, hint: extra.hint, content: extra.render(value, setValue) },
  ];

  return (
    <Modal title={t('Token · {name}', { name: token.name })} onClose={onClose} width={560}>
      <Wizard steps={steps} finishLabel={t('Save')} busy={busy} onFinish={save} onCancel={onClose} error={err} />
    </Modal>
  );
}
