import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { runtimeSettingsContract, type SetupResetResult } from './runtime-settings-contract';
import type { RuntimeContext } from './runtime-contract';
import { RuntimePreparation } from './RuntimePreparation';
import { KimiSetup } from './KimiSetup';
import { PiOpenRouterSetup } from './PiOpenRouterSetup';
import './kimi-setup.css';

function HarnessSetup() {
  const rpc = useRpc<typeof runtimeSettingsContract>();
  const [provider, setProvider] = useState<RuntimeContext['provider']>('pi');
  const [message, setMessage] = useState('');
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  async function run(install: boolean) {
    setBusy(true); setMessage(install ? 'Устанавливаю недостающие компоненты…' : 'Проверяю установку…');
    try {
      const result = await rpc.call('setupHarness', { provider, install });
      setMessage(result.message); setMissing(result.state === 'missing');
    } catch { setMessage('Не удалось проверить установку. Проверь подключение к компьютеру BB.'); }
    finally { setBusy(false); }
  }
  return <>
    <p>Проверяем харнесс и пакет в его штатном пользовательском профиле. Рабочие папки не меняются.</p>
    <label>Харнесс <select value={provider} disabled={busy} onChange={e => {
      setProvider(e.target.value as RuntimeContext['provider']); setMessage(''); setMissing(false);
    }}>
      <option value="pi">Pi</option>
      <option value="claude-code">Claude Code</option>
      <option value="acp-claude-kimi">Claude Code + Kimi</option>
      <option value="codex">Codex</option>
    </select></label>
    <div className="svb-kimi-actions">
      <button className="svb-secondary-button" type="button" disabled={busy} onClick={() => { void run(false); }}>Проверить установку</button>
      {missing && <button className="svb-secondary-button" type="button" disabled={busy} onClick={() => { void run(true); }}>Установить недостающее</button>}
    </div>
    {message && <p role="status">{message}</p>}
    {busy && <progress aria-label="Подготовка пакета svaib" />}
  </>;
}

function Part({ title, children, expanded = false }: { title: string; children: ReactNode; expanded?: boolean }) {
  const [visited, setVisited] = useState(expanded);
  return <details className="svb-setup-part" open={expanded || undefined} onToggle={e => { if (e.currentTarget.open) setVisited(true); }}>
    <summary>{title}</summary>
    {visited && <div className="svb-setup-body">{children}</div>}
  </details>;
}

export function AgentSetup({ settings = false }: { settings?: boolean }) {
  const rpc = useRpc<typeof runtimeSettingsContract>();
  const [state, setState] = useState<'open' | 'closed' | null>(null);
  const [reset, setReset] = useState<'idle' | 'confirm' | 'running'>('idle');
  const [resetResults, setResetResults] = useState<SetupResetResult[]>([]);
  const [revision, setRevision] = useState(0);
  const entry = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (state === 'open') heading.current?.focus();
    if (state === 'closed') entry.current?.focus();
  }, [state]);
  async function resetSetup() {
    setReset('running');
    setResetResults([]);
    try { setResetResults(await rpc.call('resetAgentSetup', 'confirmed')); }
    catch { setResetResults([{ state: 'skipped', message: 'BB не подтвердил сброс. Проверь настройки и повтори при необходимости.' }]); }
    finally { setRevision(value => value + 1); setReset('idle'); }
  }
  const entryButton = <button ref={entry} className={settings ? 'svb-plugin-settings-action' : 'svb-primary-button'} type="button" onClick={() => setState('open')}>Настроить агента</button>;
  return <>
    {state !== 'open' && (settings ? <div className="svb svb-plugin-settings-card">
      <div className="svb-plugin-settings-row">
        <p>Начни с подготовки компьютера. Затем подключи модель и установи пакет svaib.</p>
        {entryButton}
      </div>
    </div> : entryButton)}
    {state && <section hidden={state === 'closed'} aria-label="Техническая настройка агента" className="svb svaib-setup-panel svb-kimi">
      <h2 ref={heading} tabIndex={-1}>Настроить агента</h2>
      <p>Сначала проверь компьютер, затем подключи модель и установи пакет svaib.</p>
      <div className="svb-setup-parts" key={revision} inert={reset === 'running'}>
        <Part title="Компьютер" expanded><RuntimePreparation /></Part>
        <div className="svb-setup-models">
          <h3>Доступ к моделям</h3>
          <p>Подключи нужный доступ. Ответ можно проверить в обычном разговоре BB.</p>
        </div>
        <Part title="Claude Code + Kimi"><KimiSetup harness="claude-code" /></Part>
        <Part title="Pi + Kimi"><KimiSetup harness="pi" /></Part>
        <Part title="Pi + OpenRouter Auto"><PiOpenRouterSetup /></Part>
        <Part title="Пакет svaib"><HarnessSetup /></Part>
      </div>
      {reset === 'confirm' && <div role="group" aria-label="Подтверждение сброса">
        <p>Закрой работающие разговоры с этими агентами. Сброс снимет распознанные установки пакета svaib и регистрацию Claude Code + Kimi. Сохранённые ключи можно использовать снова.</p>
        <p>Повреждённые файлы настроек Pi (`auth.json`, `models.json`, `settings.json`) уйдут в резервную копию. Если повреждён файл ключей, их придётся ввести заново. Другие входы и настройки из повреждённых файлов могут пропасть до восстановления. История и рабочие папки останутся на месте.</p>
        <div className="svb-kimi-actions">
          <button className="svb-secondary-button" type="button" onClick={() => { void resetSetup(); }}>Подтвердить сброс</button>
          <button className="svb-text-button" type="button" onClick={() => setReset('idle')}>Отмена</button>
        </div>
      </div>}
      {reset === 'running' && <><p role="status">Сбрасываю настройки агента…</p><progress aria-label="Сброс настройки" /></>}
      {!!resetResults.length && <div role="status">
        <p>{resetResults.some(item => item.state === 'skipped') ? 'Проверь, что не удалось сбросить.' : 'Настройки сброшены. Можешь снова настроить доступ и пакет.'}</p>
        <ul>{resetResults.map((item, index) => <li key={index}>{item.message}</li>)}</ul>
      </div>}
      <footer className="svb-kimi-footer">
        {reset === 'idle' && <button className="svb-text-button" type="button" onClick={() => setReset('confirm')}>Сбросить всё</button>}
        <button className="svb-secondary-button" type="button" onClick={() => setState('closed')}>Закрыть</button>
      </footer>
    </section>}
  </>;
}
