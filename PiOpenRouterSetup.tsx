import { useEffect, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { minimumAutoRouterPiVersion, type piOpenRouterRpc, type PiOpenRouterView } from './pi-openrouter-contract';
import { ModelKeyForm } from './ModelKeyForm';
import { PiInstall } from './PiInstall';

export function PiOpenRouterSetup() {
  const rpc = useRpc<typeof piOpenRouterRpc>();
  const [view, setView] = useState<PiOpenRouterView>();
  const [replace, setReplace] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  async function load() {
    setPending(true); setNotice('');
    try { setView(await rpc.call('piOpenRouterStatus', null)); }
    catch { setNotice('Не удалось прочитать профиль Pi.'); }
    finally { setPending(false); }
  }
  useEffect(() => { void load(); }, [rpc]);
  const profile = view?.state === 'profile' ? view.profile : undefined;
  const saved = profile?.configured && profile.credential !== 'missing';
  async function save(apiKey?: string) {
    setPending(true); setNotice('');
    try {
      const next = await rpc.call('piOpenRouterSave', { ...(apiKey ? { apiKey } : {}), ...(replace ? { replaceKey: true } : {}) });
      setView(next);
      if (replace && next.state === 'profile') setNotice('Ключ обновлён.');
      setReplace(false);
    } catch { setNotice('Не удалось подтвердить сохранение. Проверь профиль Pi и повтори.'); }
    finally { setPending(false); }
  }
  return <section aria-label="Доступ к OpenRouter" aria-busy={pending}>
    {notice && <p role="status">{notice}</p>}
    {view?.state === 'blocked' && <p role="alert">{view.message}</p>}
    {profile?.pi === 'missing' && <><p>Для OpenRouter Auto здесь нужен Pi.</p><PiInstall onInstalled={load} /></>}
    {profile?.pi === 'update' && <p>Обнови штатный Pi до версии {minimumAutoRouterPiVersion} или новее в настройках агентов BB.</p>}
    {profile?.customRouting && <p>В профиле Pi заданы свои параметры Auto.</p>}
    {profile?.credential === 'external' && <p>Доступ задан вне мастера. Обнови его в источнике подключения OpenRouter и нажми «Обновить статус».</p>}
    {saved && <p>Доступ сохранён. В разговоре BB выбери Pi и Auto (OpenRouter).</p>}
    {profile?.pi === 'ready' && (profile.credential === 'missing' || replace) &&
      <ModelKeyForm provider="openrouter" pending={pending} onSave={key => { void save(key); }}
        onCancel={replace ? () => setReplace(false) : undefined} />}
    {!replace && <div className="svb-kimi-actions">
      {profile?.pi === 'ready' && !saved && !profile.customRouting && profile.credential !== 'missing' &&
        <button className="svb-primary-button" type="button" disabled={pending} onClick={() => { void save(); }}>Завершить настройку</button>}
      {profile?.pi === 'ready' && profile.credential === 'key' &&
        <button className="svb-secondary-button" type="button" disabled={pending} onClick={() => { setNotice(''); setReplace(true); }}>Заменить ключ</button>}
      <button className="svb-text-button" type="button" disabled={pending} onClick={() => { void load(); }}>Обновить статус</button>
    </div>}
  </section>;
}
