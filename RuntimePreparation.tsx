import { useCallback, useEffect, useState } from 'react';
import { useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import type { runtimeSettingsContract } from './runtime-settings-contract';
import { runtimeProgressSchema, type RuntimeRequirement, type RuntimeView } from './runtime-contract';

const windowsComponents: { name: string; requires: RuntimeRequirement[] }[] = [
  { name: 'Python для хуков', requires: ['python'] },
  { name: 'Git for Windows и Git Bash', requires: ['git', 'bash'] },
  { name: 'Node.js 22+ и npm', requires: ['node', 'npm'] },
];

export function RuntimePreparation() {
  const rpc = useRpc<typeof runtimeSettingsContract>();
  const [view, setView] = useState<RuntimeView>();
  const [work, setWork] = useState<'check' | 'prepare' | 'stop' | null>('check');
  const [message, setMessage] = useState('Проверяю компоненты компьютера…');
  const [showRestart, setShowRestart] = useState(false);
  const inspect = useCallback(async () => {
    setWork('check'); setShowRestart(false); setMessage('Проверяю компоненты компьютера…');
    try { setView(await rpc.call('computerStatus', null)); setMessage(''); }
    catch { setView(undefined); setMessage('Не удалось проверить компьютер BB.'); }
    finally { setWork(null); }
  }, [rpc]);
  useEffect(() => { void inspect(); }, [inspect]);
  useRealtime('runtime-preparation-changed', (data: unknown) => {
    if (work !== 'prepare' || !data || typeof data !== 'object' || !('progress' in data)) return;
    const progress = runtimeProgressSchema.safeParse(data.progress);
    if (progress.success && !progress.data.context && progress.data.status === 'preparing') setMessage(progress.data.message);
  });

  async function prepare() {
    setWork('prepare'); setMessage('Проверяю, какие компоненты нужно подготовить…');
    try {
      const result = await rpc.call('computerPrepare', null);
      setView(result); setShowRestart(result.platform === 'win32' && result.status === 'ready'); setMessage('');
    }
    catch { setMessage('Подготовка не завершилась. Проверь компоненты и повтори.'); }
    finally { setWork(null); }
  }

  async function cancel() {
    setWork('stop'); setMessage('Останавливаю подготовку…');
    try { await rpc.call('computerCancel', null); }
    catch {
      setWork(current => current === 'stop' ? 'prepare' : current);
      setMessage('Не удалось остановить подготовку. Ожидаю её результат.');
    }
  }

  const windows = view?.platform === 'win32';
  const ready = view?.status === 'ready';
  return <section aria-label="Подготовка компьютера">
    {windows ? <p>На Windows проверяем Python для хуков, Git for Windows с Git Bash и Node.js с npm.</p>
      : <p>Общий компонент для хуков — Python 3.10 или новее.</p>}
    <p role="status">{message || (ready ? (windows ? 'Компоненты компьютера проверены.' : 'Python для хуков найден.') : view?.message)}</p>
    {work && <progress aria-label={work === 'check' ? 'Проверка компонентов' : 'Подготовка компонентов'} />}
    {windows && !work && view.missing && <ul aria-label="Компоненты компьютера">
      {windowsComponents.map(component => <li key={component.name}>
        {component.name} — {component.requires.some(name => view.missing?.includes(name)) ? 'нужно подготовить' : 'проверено'}
      </li>)}
    </ul>}
    {view && !windows && !ready && !work && <p>Установи Python 3.10 или новее и проверь, что команда python3 доступна из PATH.</p>}
    {showRestart && <p>Перезапусти BB и открытые харнессы, чтобы они получили новый PATH.</p>}
    <div className="svb-kimi-actions">
      <button className="svb-secondary-button" type="button" disabled={!!work} onClick={() => { void inspect(); }}>Проверить компоненты</button>
      {windows && !ready && <button className="svb-secondary-button" type="button" disabled={!!work} onClick={() => { void prepare(); }}>Подготовить компьютер</button>}
      {(work === 'prepare' || work === 'stop') && <button className="svb-secondary-button" type="button" disabled={work === 'stop'} onClick={() => { void cancel(); }}>Остановить</button>}
    </div>
  </section>;
}
