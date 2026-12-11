import { useEffect, useMemo, useRef, useState } from 'react';
import { experimental_NewThreadComposer as NewThreadComposer, experimental_useAppPanel, useBbNavigate, useRealtime, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import { ViewSurface } from 'bb-plugin-svaib-view-pilot/renderer';
import type { TaskViewPlace, View } from 'bb-plugin-svaib-view-pilot/model';
import type { viewRpcContract } from './view-module';
import { WorkspaceConstructorView } from './WorkspaceConstructorView';
import { createViewTransport, ViewTransportError } from './view-transport';
import { ViewProgress } from './ViewProgress';
import { markedTasksInstruction } from './view-agent-prompt';
import { viewTaskLaunch } from './view-task-launch';

export const workspaceViewTab = { id: 'svaib-workplace-view', context: { kind:'nav-panel', panelId:'workplace' }, availability:'action' } as const;
type Selector = { workspaceId: string; accountId: string };
type State = { view: View; taskSource: {environmentId:string; workspaceKey:string; companyId?:string; projectId?:string}; browserUrl:string|null; stateKey: string; taskPlace?: TaskViewPlace };
const denied = new Set(['context_changed','permission_denied','authentication_required','not_found','unauthorized',
  'company_context_unavailable','resource_mismatch']);
function unwrap<T>(reply: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (reply.ok) return reply.value;
  const error = new ViewTransportError(reply.error.code); error.message = reply.error.message; throw error;
}
function preferMine(view: View): View {
  const block = view.document.blocks[0];
  if (block?.type !== 'current-tasks' || block.data.initialOwnerId === block.data.meId) return view;
  return { ...view, document: { ...view.document, blocks: [{ ...block, data: { ...block.data, initialOwnerId: block.data.meId } }] } };
}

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
  const rpc = useRpc<typeof viewRpcContract>(), navigate = useBbNavigate(), sdk = useSdk();
  const [current, setCurrent] = useState<State | null>(null);
  const [pending, setPending] = useState<'open' | 'refresh' | null>('open');
  const [error, setError] = useState(''), [updated, setUpdated] = useState(false);
  const [launch, setLaunch] = useState<View | null>(null);
  const [launching, setLaunching] = useState(false);
  const launchLock = useRef(false);
  const generation = useRef(0);
  const invalidate = () => {
    ++generation.current; setCurrent(null); setPending(null); setUpdated(false);
    setLaunch(null);
    setError('Рабочее место изменилось. Открой «Мои задачи» заново в разделе «Проекты».');
  };
  useRealtime('account-changed', invalidate);
  useRealtime('workplaces-changed', invalidate);
  async function load(refresh = false, reopen = false) {
    const seq = ++generation.current;
    setLaunch(null);
    setPending(refresh ? 'refresh' : 'open'); setError(''); setUpdated(false);
    try {
      const reply = await rpc.call('view.workspaceTasks', {workspaceId, accountId, ...(refresh ? {refresh} : {}),
        ...(reopen ? { reopen: true } : {})});
      if (seq !== generation.current) return;
      if (!reply.ok) {
        if (denied.has(reply.error.code)) setCurrent(null);
        setError(reply.error.message);
      } else {
        setCurrent({ ...reply.value, view: preferMine(reply.value.view) });
        if (refresh) setUpdated(true);
      }
    } catch {
      if (seq === generation.current) {
        if (!refresh) setCurrent(null);
        setError(refresh ? 'Не удалось обновить список. Пока показаны прежние данные.' : 'Не удалось открыть список задач. Попробуй ещё раз.');
      }
    } finally { if (seq === generation.current) setPending(null); }
  }
  useEffect(() => { void load(false, true); return () => { ++generation.current; }; }, [rpc,workspaceId,accountId]);
  const transport = useMemo(() => {
    if (!current) return null;
    const selector = { workspaceId, accountId };
    const unsupported = async () => { throw new ViewTransportError('permission_denied'); };
    return createViewTransport({
      initialView: current.view,
      backend: {
        get: async () => {
          const { view } = unwrap(await rpc.call('view.workspaceTasks', { ...selector, readExisting: true }));
          return { view: preferMine(view), cursor: view.revision };
        },
        submit: unsupported, update: unsupported, confirmScaffold: unsupported,
        selectTasks: async mutation => unwrap(await rpc.call('view.workspaceTaskSelect', { ...selector, mutation })),
        events: async input => {
          const events = unwrap(await rpc.call('view.workspaceTaskEvents', { ...selector, after: input.after, timeoutMs: Math.min(input.timeoutMs, 10000) }));
          return events.view ? { ...events, view: preferMine(events.view) } : events;
        },
      },
      onError: cause => {
        if (cause instanceof ViewTransportError && denied.has(cause.code)) {
          setCurrent(value => value === current ? null : value);
          setLaunch(null);
          setError(cause.message);
        }
      },
    });
  }, [rpc, workspaceId, accountId, current]);
  useEffect(() => () => transport?.dispose(), [transport]);
  return <div className="view-bb-page"><div className="sv-view">
    {error && <p role="alert">{error}</p>}
    {pending === 'open' && <ViewProgress quiet label="Открываю «Мои задачи»…" detail="Если сохранённого списка ещё нет, соберу задачи из рабочей папки." />}
    {pending === 'refresh' && <ViewProgress label="Обновляю «Мои задачи»…" detail="Перечитываю задачи в рабочей папке. Пока на экране прежний список." />}
    {updated && !error && <p role="status" className="svb-view-progress">Список задач обновлён.</p>}
    {!current && !pending && <button type="button" onClick={() => void load()}>Попробовать ещё раз</button>}
    {current && transport && <>
      <div className="view-toolbar" aria-label="Действия View">
        {current.view.canEdit && <button type="button" className="view-secondary" disabled={pending !== null} onClick={() => void load(true)}>Обновить данные</button>}
        {(current.browserUrl || current.view.taskSelection) && <button type="button" className="view-secondary" disabled={pending !== null} onClick={() => {
          const seq = generation.current;
          void (async () => {
            const url = current.browserUrl ?? unwrap(await rpc.call('view.workspaceTaskLink', {workspaceId, accountId}));
            if (seq !== generation.current) return;
            if (!url || !navigate.openUrl(url)) setError('Не удалось открыть браузер.');
          })().catch(cause => { if (seq === generation.current) setError(cause instanceof Error ? cause.message : 'Не удалось открыть браузер.'); });
        }}>Открыть в браузере</button>}
      </div>
      {launch?.taskSelection && current.taskSource.projectId && <section className="svb-native-composer" aria-label="Новый разговор по задачам">
        <h2>Задание для агента по отметкам</h2>
        <p>В новом разговоре агент получит {launch.taskSelection.selectedIds.length} отмеченных задач. Напиши, что с ними сделать.</p>
        <button type="button" disabled={launching} onClick={() => setLaunch(null)}>Закрыть форму</button>
        <NewThreadComposer defaultProjectId={current.taskSource.projectId} defaultEnvironment={{ type: 'reuse', environmentId: current.taskSource.environmentId }}
          draftKey={`svaib-view-tasks/${current.stateKey}`} layout="document" onSubmit={async request => {
            if (launchLock.current || !launch.taskSelection) return;
            if (request.projectId !== current.taskSource.projectId || request.environment.type !== 'reuse' ||
              request.environment.environmentId !== current.taskSource.environmentId) throw new Error('Выбери рабочую папку этого списка задач.');
            let lastText = -1;
            request.input.forEach((item, index) => { if (item.type === 'text' && item.text.trim()) lastText = index; });
            if (lastText < 0) throw new Error('Напиши задание для агента.');
            launchLock.current = true; setLaunching(true);
            const seq = generation.current;
            try {
              const { snapshotRevision, selectionRevision } = launch.taskSelection;
              const receipt = unwrap(await rpc.call('view.captureWorkspaceTaskCommand', { workspaceId, accountId, viewId: launch.id,
                versions: { snapshotRevision, selectionRevision } }));
              if (seq !== generation.current || receipt.companyId !== current.taskSource.companyId ||
                receipt.projectId !== request.projectId || receipt.environmentId !== request.environment.environmentId)
                throw new Error('Рабочее место изменилось. Запрос не отправлен.');
              const thread = await sdk.threads.spawn({ ...request, title: 'Задание по задачам View',
                input: request.input.map((item, index) => index === lastText && item.type === 'text'
                  ? { ...item, text: item.text + '\n\n' + markedTasksInstruction(receipt) } : item),
                pluginMetadata: viewTaskLaunch(receipt.companyId, receipt.receiptId) });
              if (seq === generation.current) { setLaunch(null); navigate.toThread(thread.id); }
            } catch (cause) {
              if (cause instanceof ViewTransportError && cause.code === 'revision_conflict')
                throw new Error('Отметки изменились. Открой форму заново с нужными отметками.');
              throw cause;
            } finally { launchLock.current = false; setLaunching(false); }
          }} />
      </section>}
      <ViewSurface embedded transport={transport} initialRead={{ transport, view: current.view }}
        agentCompanyId={current.taskSource.companyId}
        launchTaskCommand={current.taskSource.projectId && current.taskSource.companyId && !launching ? setLaunch : undefined}
        taskPlace={{ initial: current.taskPlace, save: place => { void rpc.call('view.workspaceTaskPlace', { workspaceId, accountId, place }).catch(() => {}); } }}
        openTaskSource={{ workspaceKey:current.taskSource.workspaceKey,
        open: source => navigate.experimental_openFilePreview({ target:{kind:'workspace',environmentId:current.taskSource.environmentId,path:source.path}, location:null }) }} />
    </>}
  </div></div>;
}
