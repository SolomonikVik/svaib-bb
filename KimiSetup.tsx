import { useCallback, useEffect, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { kimiRpcContract, KimiView } from './kimi-contract';
import { ModelKeyForm } from './ModelKeyForm';
import { PiInstall } from './PiInstall';

type Harness = 'claude-code' | 'pi';
export function KimiSetup({ harness }: { harness: Harness }) {
  const rpc = useRpc<typeof kimiRpcContract>();
  const [view, setView] = useState<KimiView>();
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const call = useCallback(async (action: 'open' | 'status' | 'apply' | 'replace', apiKey?: string) => {
    const next = await rpc.call('kimiSetupProfile', { harness, action, ...(apiKey ? { apiKey } : {}) });
    setView(previous => previous && previous.revision > next.revision ? previous : next);
  }, [rpc, harness]);
  useEffect(() => { void call('open').catch(() => setError('Не удалось прочитать профиль.')); }, [call]);
  useEffect(() => {
    if (view?.stage !== 'installing') return;
    const timer = setInterval(() => { void call('status').catch(() => {}); }, 900);
    return () => clearInterval(timer);
  }, [call, view?.stage]);
  async function act(action: 'open' | 'apply' | 'replace', apiKey?: string) {
    setBusy(true); setError('');
    try { await call(action, apiKey); setReplace(false); }
    catch { setError('Не удалось выполнить действие. Проверь настройки и повтори.'); }
    finally { setBusy(false); }
  }
  const pending = busy || view?.stage === 'installing';
  const installing = view?.stage === 'installing';
  return <section aria-label="Доступ к Kimi">
    {error && <p role="alert">{error}</p>}
    {view?.message && <p role="status">{view.message}</p>}
    {!view && !error && <p role="status">Читаю настройки Kimi…</p>}
    {installing && <p role="status">{view.phase === 'access' ? 'Подключаю Kimi к BB…' : 'Подготавливаю профиль и компоненты Kimi…'}</p>}
    {pending && <progress aria-label="Подготовка Kimi" />}
    {view?.stage === 'harness' && <PiInstall onInstalled={() => act('open')} />}
    {view?.stage === 'complete' && <p>Настройки доступа сохранены. Выбери {harness === 'pi' ? 'Kimi Code в Pi' : 'Kimi (CC)'} в обычном разговоре BB.</p>}
    {view?.stage === 'complete' && !view.canReplaceKey && <p>{harness === 'pi'
      ? 'Доступ задан вне мастера. Обнови его в источнике подключения Pi и нажми «Обновить статус».'
      : 'Обнови ключ в настройках подключённого ACP-провайдера и нажми «Обновить статус».'}</p>}
    {view?.stage === 'restart' && <p>Перезапусти BB на компьютере исполнения, затем открой карточку снова.</p>}
    {(view?.stage === 'key' || replace) && <ModelKeyForm provider="kimi" pending={pending}
      onSave={key => { void act(replace ? 'replace' : 'apply', key); }}
      onCancel={replace ? () => setReplace(false) : undefined} />}
    {harness === 'claude-code' && view?.stage === 'registration' && (view.manualRegistration ? <>
      <p>Добавь эту запись в ACP providers → Custom agents, сохранив остальные настройки.</p>
      <details><summary>Запись без ключа</summary><textarea readOnly aria-label="Регистрация Kimi без ключа" value={view.manualRegistration} rows={6} /></details>
    </> : <button className="svb-secondary-button" type="button" disabled={pending} onClick={() => { void act('apply'); }}>Продолжить настройку</button>)}
    {!replace && <div className="svb-kimi-actions">
      {view?.canReplaceKey && (view.stage === 'complete' || view.stage === 'blocked') &&
        <button className="svb-secondary-button" type="button" disabled={pending} onClick={() => setReplace(true)}>Заменить ключ</button>}
      <button className="svb-text-button" type="button" disabled={pending} onClick={() => { void act('open'); }}>Обновить статус</button>
    </div>}
  </section>;
}
