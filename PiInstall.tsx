import { useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { runtimeSettingsContract } from './runtime-settings-contract';

export function PiInstall({ onInstalled }: { onInstalled: () => Promise<void> }) {
  const rpc = useRpc<typeof runtimeSettingsContract>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function install() {
    setBusy(true); setMessage('Устанавливаю Pi через BB…');
    try {
      const result = await rpc.call('installSetupPi', null);
      setMessage(result.message);
      if (result.state === 'installed') await onInstalled();
    } catch { setMessage('Не удалось установить Pi. Проверь подготовку компьютера и повтори.'); }
    finally { setBusy(false); }
  }
  return <>
    {message && <p role="status">{message}</p>}
    {busy && <progress aria-label="Установка Pi" />}
    <button className="svb-secondary-button" type="button" disabled={busy} onClick={() => { void install(); }}>Установить Pi</button>
  </>;
}
