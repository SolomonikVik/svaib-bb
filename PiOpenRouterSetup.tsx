import { useEffect, useState } from 'react';
import { UrlLink, useRpc } from '@get-bb/plugin-sdk/app';
import { autoRouterTiers, minimumAutoRouterPiVersion, piOpenRouterRpc, type AutoRouterTier, type PiOpenRouterCheck, type PiOpenRouterView } from './pi-openrouter-contract';
import './kimi-setup.css';

const tiers: Record<AutoRouterTier, string> = { low: 'Дешевле', medium: 'Сбалансированно', high: 'Мощнее' };
const checkMessages: Record<PiOpenRouterCheck, string> = {
  loaded: 'Pi загрузил выбранный режим Auto Router.',
  configuration: 'Настройки сохранены, но Pi не загрузил выбранный режим Auto Router. Проверь models.json и повтори проверку.',
  failed: 'Настройки сохранены, но не удалось подтвердить, что Pi загрузил режим. Повтори проверку.',
};

export function PiOpenRouterSetup() {
  const rpc = useRpc<typeof piOpenRouterRpc>();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PiOpenRouterView | null>(null);
  const [tier, setTier] = useState<AutoRouterTier>('medium');
  const [makeDefault, setMakeDefault] = useState(false);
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
      const next = await rpc.call('piOpenRouterStatus', { refresh: true });
      setView(next);
      if (next.state === 'ready' || next.state === 'saved') setTier(next.profile.tier ?? 'medium');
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
        if (next.state !== 'working') {
          if (next.state === 'saved') { setTier(next.profile.tier ?? 'medium'); setMakeDefault(false); }
          return;
        }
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
      <button className="svb-text-button" type="button" disabled={pending} onClick={() => { setOpen(false); setKey(''); setReplace(false); setMakeDefault(false); setView(null); }}>Закрыть</button></div>
    {error && <p role="alert">{error}</p>}
    {view?.state === 'blocked' && <p role="alert">{view.message}</p>}
    {working && <p role="status">Настраиваю Pi и проверяю режим Auto Router…</p>}
    {!profile && !working && pending && <p role="status">Проверяю профиль Pi…</p>}
    {!profile && !working && !pending && <button className="svb-primary-button" type="button" onClick={() => { void refresh(); }}>Повторить</button>}
    {view?.state === 'saved' && <>
      <p role={view.check === 'loaded' ? 'status' : 'alert'}>{checkMessages[view.check]}</p>
      {view.catalogReady
        ? view.check === 'loaded' && <p>Чтобы проверить доступ к OpenRouter, выбери Pi → Auto (OpenRouter) в новом чате и отправь сообщение.</p>
        : <p>BB пока не подтвердил модель Auto (OpenRouter) в списке. Если её там нет, повтори проверку.</p>}
    </>}
    {profile && <form onSubmit={event => {
      event.preventDefault();
      setPending(true); setError('');
      const apiKey = needsKey ? key.trim() : undefined;
      const replaceKey = replace;
      void rpc.call('piOpenRouterSave', { tier, makeDefault, ...(apiKey ? { apiKey } : {}), ...(replaceKey ? { replaceKey: true as const } : {}) })
        .then(next => {
          if (next.state === 'busy') { setError('Не сохранил. В другой карточке уже идёт настройка. Дождись её завершения и попробуй ещё раз.'); return; }
          setKey(''); setReplace(false); setView(next);
        }, () => setError('Не удалось подтвердить запуск настройки. Обнови статус и повтори при необходимости.'))
        .finally(() => setPending(false));
    }}>
      <p>Auto Router сам выбирает модель и глубину рассуждения для каждого запроса. Режим задаёт приоритет между стоимостью и возможностями, но не ставит лимит расходов.</p>
      <label>Режим маршрутизации<select value={tier} disabled={pending} onChange={event => setTier(event.target.value as AutoRouterTier)}>
        {autoRouterTiers.map(value => <option key={value} value={value}>{tiers[value]}</option>)}
      </select></label>
      <label className="svaib-setup-panel-toggle"><input type="checkbox" checked={makeDefault} disabled={pending} onChange={event => setMakeDefault(event.target.checked)} /> Сделать Auto Router моделью по умолчанию в Pi</label>
      {profile.pi === 'missing' && <p>BB установит штатный Pi на основном компьютере.</p>}
      {profile.pi === 'update' && <p>Для режима маршрутизации нужен Pi {minimumAutoRouterPiVersion} или новее. BB обновит штатный Pi.</p>}
      {needsKey && <><label>Ключ OpenRouter<input type="password" required pattern="sk-or-v1-[A-Za-z0-9_\x2d]+" autoComplete="off" spellCheck={false}
        value={key} disabled={pending} onChange={event => setKey(event.target.value)} /></label>
        <UrlLink className="svb-kimi-link" href="https://openrouter.ai/settings/keys">Открыть ключи OpenRouter</UrlLink></>}
      <div className="svb-kimi-actions">
        <button className="svb-primary-button" type="submit" disabled={pending || needsKey && !key.trim()}>
          {profile.pi === 'missing' ? 'Установить и проверить' : profile.pi === 'update' ? 'Обновить и проверить' : 'Сохранить и проверить'}
        </button>
        {profile.credential === 'key' && <button type="button" className="svb-text-button" disabled={pending}
          onClick={() => { setReplace(!replace); setKey(''); }}>{replace ? 'Сохранить прежний ключ' : 'Ввести другой ключ'}</button>}
      </div>
    </form>}
  </section>;
}
