import { useEffect, useState } from 'react';
import { UrlLink, useRpc } from '@get-bb/plugin-sdk/app';
import { minimumAutoRouterPiVersion, piOpenRouterRpc, type PiOpenRouterCheck, type PiOpenRouterView } from './pi-openrouter-contract';
import './kimi-setup.css';

const checkMessages: Record<PiOpenRouterCheck, string> = {
  loaded: 'Настройки сохранены. Выбери Auto (OpenRouter) и уровень Effort в чате BB.',
  configuration: 'Настройки сохранены, но Pi не загрузил режимы Auto Router. Повтори настройку.',
  failed: 'Настройки сохранены, но не удалось проверить модель Auto в Pi. Повтори настройку.',
};

export function PiOpenRouterSetup() {
  const rpc = useRpc<typeof piOpenRouterRpc>();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PiOpenRouterView | null>(null);
  const [key, setKey] = useState('');
  const [replace, setReplace] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const operationId = view?.state === 'working' ? view.operationId : null;
  const working = operationId !== null;
  const profile = view?.state === 'ready' || view?.state === 'saved' ? view.profile : null;
  const needsKey = profile?.credential === 'missing' || replace;
  async function refresh() {
    setOpen(true); setPending(true); setError(''); setKey(''); setReplace(false);
    try {
      setView(await rpc.call('piOpenRouterStatus', { refresh: true }));
    } catch { setError('Не удалось получить статус Pi. Проверь подключение к BB и повтори.'); }
    finally { setPending(false); }
  }
  useEffect(() => {
    if (!open || !operationId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 1000;
    async function poll() {
      try {
        const next = await rpc.call('piOpenRouterStatus', { operationId: operationId! });
        if (!active) return;
        setView(next); setError('');
        delay = 1000;
        if (next.state !== 'working') return;
      } catch {
        if (!active) return;
        setError('Связь с BB потеряна. Восстанавливаю статус настройки…');
        delay = Math.min(delay * 2, 15_000);
      }
      timer = setTimeout(poll, delay);
    }
    timer = setTimeout(poll, 1000);
    return () => { active = false; clearTimeout(timer); };
  }, [open, operationId, rpc]);
  if (!open) return <div className="svb svb-kimi-settings"><button className="svb-text-button" type="button" onClick={() => { void refresh(); }}>Настроить Pi + OpenRouter Auto</button></div>;
  return <section className="svb svaib-setup-panel svb-kimi" aria-label="Настройка Pi + OpenRouter Auto" aria-busy={pending || working}>
    <div className="svaib-setup-panel-heading"><div><span className="svb-kicker">Доступ к модели</span><h2>Pi + OpenRouter Auto</h2></div>
      <button className="svb-text-button" type="button" disabled={pending} onClick={() => { setOpen(false); setKey(''); setReplace(false); setView(null); }}>Закрыть</button></div>
    {error && <p role="alert">{error}</p>}
    {view?.state === 'blocked' && <p role="alert">{view.message}</p>}
    {working && <p role="status">Подключаю OpenRouter к Pi…</p>}
    {!profile && !working && pending && <p role="status">Проверяю профиль Pi…</p>}
    {!profile && !working && !pending && <button className="svb-primary-button" type="button" onClick={() => { void refresh(); }}>Повторить</button>}
    {view?.state === 'saved' && <>
      <p role={view.check === 'loaded' ? 'status' : 'alert'}>{checkMessages[view.check]}</p>
      {!view.catalogReady && <p>В штатном профиле Pi должен остаться один Auto с уровнями Low, Medium и High. Если BB показывает старый список, перезапусти BB на компьютере с Pi. Настройки отдельных проектов и модели, добавленные вручную в BB, мастер не меняет.</p>}
    </>}
    {profile && <form onSubmit={event => {
      event.preventDefault();
      setPending(true); setError('');
      const apiKey = needsKey ? key.trim() : undefined;
      const replaceKey = replace;
      void rpc.call('piOpenRouterSave', { ...(apiKey ? { apiKey } : {}), ...(replaceKey ? { replaceKey: true as const } : {}) })
        .then(next => {
          if (next.state === 'busy') { setError('Не сохранил. В другой карточке уже идёт настройка. Дождись её завершения и попробуй ещё раз.'); return; }
          setKey(''); setReplace(false); setView(next);
        }, () => setError('Не удалось подтвердить запуск настройки. Обнови статус и повтори при необходимости.'))
        .finally(() => setPending(false));
    }}>
      {profile.pi === 'missing' && <p>BB установит штатный Pi на основном компьютере.</p>}
      {profile.pi === 'update' && <p>BB обновит штатный Pi до версии {minimumAutoRouterPiVersion} или новее.</p>}
      {!needsKey && view?.state !== 'saved' && <p>Доступ к OpenRouter уже есть. Вводить ключ заново не нужно.</p>}
      {needsKey && <><label>Ключ OpenRouter<input type="password" required pattern="sk-or-v1-[A-Za-z0-9_\x2d]+" autoComplete="off" spellCheck={false}
        value={key} disabled={pending} onChange={event => setKey(event.target.value)} /></label>
        <UrlLink className="svb-kimi-link" href="https://openrouter.ai/settings/keys">Открыть ключи OpenRouter</UrlLink></>}
      <div className="svb-kimi-actions">
        <button className="svb-primary-button" type="submit" disabled={pending || needsKey && !key.trim()}>
          {view?.state === 'saved' && !needsKey ? 'Повторить настройку' : 'Подключить'}
        </button>
        {profile.credential === 'key' && <button type="button" className="svb-text-button" disabled={pending}
          onClick={() => { setReplace(!replace); setKey(''); }}>{replace ? 'Сохранить прежний ключ' : 'Ввести другой ключ'}</button>}
      </div>
    </form>}
  </section>;
}
