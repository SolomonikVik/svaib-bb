import { useEffect, useMemo, useRef, useState } from 'react';
import { experimental_useAppPanel, useBbNavigate, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import { ViewSurface } from 'bb-plugin-svaib-view-pilot/renderer';
import type { View } from 'bb-plugin-svaib-view-pilot/model';
import type { viewRpcContract } from './view-module';
import { WorkspaceConstructorView } from './WorkspaceConstructorView';

export const workspaceViewTab = { id: 'svaib-workplace-view', context: { kind:'nav-panel', panelId:'workplace' }, availability:'action' } as const;
type Selector = { workspaceId: string; accountId: string };
type State = { view: View; taskSource: {environmentId:string; workspaceKey:string}; browserUrl:string|null };

export function WorkspaceViewButton({ workspaceId, accountId, constructorView = false }: Selector & { constructorView?:boolean }) {
  const panel = experimental_useAppPanel();
  const [failed, setFailed] = useState(false);
  return <><button type="button" className={constructorView ? 'svb-text-button' : 'svb-primary-button'} onClick={() => {
    try { setFailed(!panel.openTab({ tab: workspaceViewTab, params:{ workspaceId, accountId, ...(constructorView ? {kind:'constructor'} : {}) } })); }
    catch { setFailed(true); }
  }}>{constructorView ? 'Конструктор пространства' : 'Мои задачи'}</button>{failed && <span role="alert">BB не открыл вкладку View. Попробуй ещё раз.</span>}</>;
}

export function WorkspaceTasksView({ params, subPath }: { params: unknown; subPath: string }) {
  const value = params as Partial<Selector> & { kind?:string } | null;
  let route = '';
  try { route = decodeURIComponent(subPath.split('/')[0]); } catch { return null; }
  if (!value || typeof value.workspaceId !== 'string' || typeof value.accountId !== 'string' || (route && route !== value.workspaceId))
    return <div className="sv-view"><p>Открой нужный View из рабочего места компании.</p></div>;
  if (value.kind === 'constructor') return <WorkspaceConstructorView key={JSON.stringify([value.workspaceId,value.accountId])} workspaceId={value.workspaceId} accountId={value.accountId} />;
  return <WorkspaceTasks key={JSON.stringify([value.workspaceId,value.accountId])} workspaceId={value.workspaceId} accountId={value.accountId} />;
}

function WorkspaceTasks({ workspaceId, accountId }: Selector) {
  const rpc = useRpc<typeof viewRpcContract>(), navigate = useBbNavigate();
  const [current, setCurrent] = useState<State | null>(null), [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const invalidate = () => {
    ++generation.current; setCurrent(null); setPending(false);
    setError('Рабочее место изменилось. Открой «Мои задачи» заново в разделе «Проекты».');
  };
  useRealtime('account-changed', invalidate);
  useRealtime('workplaces-changed', invalidate);
  async function load(refresh = false) {
    const seq = ++generation.current;
    setPending(true); setError('');
    try {
      const reply = await rpc.call('view.workspaceTasks', {workspaceId, accountId, ...(refresh ? {refresh} : {})});
      if (seq !== generation.current) return;
      if (!reply.ok) {
        if (['context_changed','permission_denied','authentication_required','not_found'].includes(reply.error.code)) setCurrent(null);
        setError(reply.error.message);
      } else setCurrent(reply.value);
    } catch {
      if (seq === generation.current) { setCurrent(null); setError('Не удалось открыть список задач. Попробуй ещё раз.'); }
    } finally { if (seq === generation.current) setPending(false); }
  }
  useEffect(() => { void load(); return () => { ++generation.current; }; }, [rpc,workspaceId,accountId]);
  const transport = useMemo(() => ({ load: async () => {
    const view = current!.view;
    const block = view.document.blocks[0];
    if (block?.type !== 'current-tasks' || block.data.initialOwnerId === block.data.meId) return view;
    return { ...view, document:{ ...view.document, blocks:[{ ...block, data:{...block.data, initialOwnerId:block.data.meId} }] } };
  }, submit: async () => { throw new Error('Список задач только для чтения.'); } }), [current]);
  return <div className="view-bb-page"><div className="sv-view">
    {error && <p role="alert">{error}</p>}
    {!current && pending && <p role="status">Открываю задачи рабочего места…</p>}
    {!current && !pending && <button type="button" onClick={() => void load()}>Попробовать ещё раз</button>}
    {current && <>
      <div className="view-toolbar" aria-label="Действия View">
        {current.view.canEdit && <button type="button" className="view-secondary" disabled={pending} onClick={() => void load(true)}>Обновить данные</button>}
        {current.browserUrl && <button type="button" className="view-secondary" disabled={pending} onClick={() => {
          if (!navigate.openUrl(current.browserUrl!)) setError('Не удалось открыть браузер.');
        }}>Открыть в браузере</button>}
      </div>
      <ViewSurface embedded transport={transport} openTaskSource={{ workspaceKey:current.taskSource.workspaceKey,
        open: source => navigate.experimental_openFilePreview({ target:{kind:'workspace',environmentId:current.taskSource.environmentId,path:source.path}, location:null }) }} />
    </>}
  </div></div>;
}
