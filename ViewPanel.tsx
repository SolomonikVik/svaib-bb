import { useEffect, useMemo, useRef, useState } from 'react';
import { useBbNavigate, useComposers, useRpc, useRealtime, useSdk, type PluginRpcClient } from '@get-bb/plugin-sdk/app';
import type { viewRpcContract } from './view-module';
import { createViewTransport, transientViewPollError, ViewTransportError, type Snapshot, type ViewBackendPort } from './view-transport';
import { ViewSurface, clearViewSnapshots, viewRequestId, type PersistedScaffoldDraft } from 'bb-plugin-svaib-view-pilot/renderer';
import { markedTasksInstruction } from './view-agent-prompt';
import { useMetricPreferences } from './use-metric-preferences';
import { ViewProgress } from './ViewProgress';
import type { TaskViewPlace, View } from 'bb-plugin-svaib-view-pilot/model';

type Rpc = PluginRpcClient<typeof viewRpcContract>;
type Reply<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };
function unwrap<T>(reply: Reply<T>): T {
  if (reply.ok) return reply.value;
  const error = new ViewTransportError(reply.error.code); error.message = reply.error.message; throw error;
}
/** Browser-only RPC facade. It receives selectors, never account identity or credentials. */
export function viewRpcBackend(rpc: Rpc, threadId: string, viewId: string,
  onError: (error: unknown) => void): ViewBackendPort {
  const selector = { threadId, viewId };
  async function call<T>(pending: Promise<Reply<T>>, signal?: AbortSignal, cancel?: () => void): Promise<T> {
    if (signal?.aborted) { cancel?.(); throw signal.reason; }
    let abort: (() => void) | undefined;
    const canceled = new Promise<never>((_, reject) => {
      if (!signal) return;
      abort = () => { cancel?.(); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const result = unwrap(await Promise.race([pending, canceled]));
      signal?.throwIfAborted(); return result;
    } catch (error) { if (!signal?.aborted) onError(error); throw error; }
    finally { if (abort) signal?.removeEventListener('abort', abort); }
  }
  return {
    get: signal => call(rpc.call('view.get', selector), signal),
    submit: (mutation, signal) => call(rpc.call('view.submit', { ...selector, mutation }), signal),
    selectTasks: (mutation, signal) => call(rpc.call('view.taskSelect', { ...selector, mutation }), signal),
    update: (mutation, signal) => call(rpc.call('view.update', { ...selector, mutation }), signal),
    confirmScaffold: (mutation, signal) => call(rpc.call('view.confirm', { ...selector, mutation }), signal),
    expandScaffold: (input, signal) => call(rpc.call('view.expand', {...selector, ...input}), signal),
    events: (input, signal) => {
      const pollId = viewRequestId();
      return call(rpc.call('view.events', { ...selector, pollId, ...input, timeoutMs: Math.min(input.timeoutMs, 10000) }), signal,
        () => { void rpc.call('view.cancel', { ...selector, pollId }).catch(() => {}); });
    },
  };
}

export function ViewPanel({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof viewRpcContract>();
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const composers = useComposers();
  const currentScope = useRef<{ threadId: string; reload: number } | null>(null);
  const [reload, setReload] = useState(0);
  const requestRead = () => { currentScope.current = null; setReload(value => value + 1); };
  useEffect(() => {
    currentScope.current = { threadId, reload };
    return () => { currentScope.current = null; };
  }, [threadId, reload]);
  type Read = { snapshot: Snapshot | null; companyId?: string; taskSource?: { workspaceKey: string; environmentId: string; companyId?: string }; stateKey?: string; taskPlace?: TaskViewPlace; scaffoldDraft?: PersistedScaffoldDraft & { token: string } };
  const [draftWarning, setDraftWarning] = useState('');
  const [read, setRead] = useState<{ threadId: string; reload: number; value?: Read; error?: string }>();
  useRealtime('view-changed', payload => {
    if ((payload as { threadId?: string })?.threadId === threadId) requestRead();
  });
  useRealtime('account-changed', () => { clearViewSnapshots(); setRead(undefined); requestRead(); });
  useEffect(() => {
    let live = true;
    void rpc.call('view.resume', { threadId, ...(reload === 0 ? { reopen: true } : {}) }).then(unwrap).then(value => {
      if (live) setRead({ threadId, reload, value });
    }, cause => {
      if (!live) return;
      setRead({ threadId, reload, error: cause instanceof Error ? cause.message : 'Не удалось открыть представление.' });
    });
    return () => { live = false; };
  }, [rpc, threadId, reload]);
  const ready = read?.threadId === threadId && read.reload === reload ? read : undefined;
  const draftStore = useMemo(() => ({ pending: Promise.resolve(), token: ready?.value?.scaffoldDraft?.token ?? null }), [ready]);
  const initialView = ready?.value?.snapshot?.view;
  const stateKey = ready?.value?.stateKey;
  const taskSource = ready?.value?.taskSource;
  const transport = useMemo(() => initialView && createViewTransport({
    initialView,
    backend: viewRpcBackend(rpc, threadId, initialView.id, cause => {
      if (transientViewPollError(cause) || !(cause instanceof ViewTransportError) ||
        !['not_found', 'permission_denied', 'authentication_required', 'context_changed', 'view_binding_required',
          'unauthorized', 'company_context_unavailable', 'resource_mismatch'].includes(cause.code)) return;
      if (stateKey) clearViewSnapshots(stateKey);
      const error = cause instanceof Error ? cause.message : 'Представление недоступно.';
      setRead(current => current?.value?.snapshot?.view === initialView ? { threadId, reload, error } : current);
    }),
  }), [rpc, threadId, reload, initialView, stateKey]);
  useEffect(() => () => transport?.dispose(), [transport]);
  const metricPreferences = useMetricPreferences(initialView ? 'screen:' + initialView.id : '');
  async function sendTaskCommand(view: View, instruction: string) {
    if (instruction && view.taskSelection) {
      const scope = currentScope.current;
      const { snapshotRevision, selectionRevision } = view.taskSelection;
      const receipt = unwrap(await rpc.call('view.captureTaskCommand', { threadId, viewId: view.id,
        versions: { snapshotRevision, selectionRevision } }));
      if (!scope || currentScope.current !== scope) throw new Error('Разговор переключился. Запрос не отправлен.');
      await sdk.threads.send({ threadId, mode: 'steer-if-active',
        input: [{ type: 'text', mentions: [], text: instruction + '\n\n' + markedTasksInstruction(receipt) }] });
      return;
    }
    const candidates = composers.filter(item => item.scope.kind === 'thread' && item.scope.threadId === threadId);
    const composer = candidates.length === 1 ? candidates[0] : undefined;
    const original = composer?.draft;
    if (!composer || !original?.text?.trim()) throw new Error('Напиши команду в поле ввода этого разговора, затем нажми «Отправить сообщение с отметками».');
    if (composer.isSubmittingBlocked || composer.isSubmitting)
      throw new Error(composer.submittingBlockedReason ?? 'Сейчас этот разговор не может отправить сообщение.');
    if (!view.taskSelection) return;
    if (/\[Выбор задач View ·/u.test(original.text)) throw new Error('В черновике уже есть ссылка на выбор задач. Удали её, чтобы приложить текущие отметки.');
    const scope = currentScope.current;
    const composerKey = composer.key;
    const { snapshotRevision, selectionRevision } = view.taskSelection;
    const { receiptId, count } = unwrap(await rpc.call('view.captureTaskCommand', { threadId, viewId: view.id,
      versions: { snapshotRevision, selectionRevision } }));
    if (!scope || currentScope.current !== scope) throw new Error('Разговор переключился. Запрос не отправлен.');
    if (composer.key !== composerKey || composer.scope.kind !== 'thread' || composer.scope.threadId !== threadId)
      throw new Error('Поле ввода переключилось на другой разговор. Сообщение не отправлено.');
    const markedText = original.text + '\n\n' + markedTasksInstruction({ receiptId, count });
    let attached = false;
    composer.replace(latest => {
      if (latest.text !== original.text || JSON.stringify(latest.mentions) !== JSON.stringify(original.mentions) ||
        JSON.stringify(latest.attachments) !== JSON.stringify(original.attachments)) return latest;
      attached = true;
      return { ...latest, text: markedText };
    });
    if (!attached) throw new Error('Черновик сообщения изменился. Проверь его и отправь снова.');
    try { await composer.submit(); }
    catch (cause) {
      composer.replace(latest => latest.text !== markedText ? latest : { ...latest, text: original.text });
      throw cause;
    }
  }
  if (!ready) return <section className="sv-view"><ViewProgress quiet label="Открываю View разговора…" /></section>;
  if (!initialView || !transport) return <section className="sv-view"><p role={ready.error ? 'alert' : 'status'}>{ready.error || 'Попроси агента открыть представление в этом разговоре. Он проверит подключение и выбранную компанию.'}</p>
    <button onClick={() => requestRead()}>Повторить проверку</button></section>;
  return <>{metricPreferences.error && <p role="status" className="svb-preferences-note">Настройки вида показателей: {metricPreferences.error}</p>}
    {draftWarning && <p role="alert">{draftWarning}</p>}
    <ViewSurface key={stateKey} cacheKey={stateKey} initialRead={{ transport, view: initialView }} transport={transport} metricsPreferences={metricPreferences.preferences}
      sendTaskCommand={taskSource ? sendTaskCommand : undefined}
      agentCompanyId={ready.value?.companyId ?? taskSource?.companyId}
      scaffoldDraft={{ initial: ready.value?.scaffoldDraft, save: value => {
        draftStore.pending = draftStore.pending.then(async () => {
          const result = unwrap(await rpc.call('view.scaffoldDraft', { threadId, viewId: initialView.id, value, expected: draftStore.token }));
          draftStore.token = result.token;
          setDraftWarning('');
        }).catch(cause => { setDraftWarning(cause instanceof ViewTransportError && cause.code === 'draft_conflict'
          ? 'В другом окне сохранили другой черновик. Здесь правки пока только в памяти.'
          : 'Не удалось сохранить черновик между окнами. Не закрывай этот View, пока правки не сохранены.'); });
      } }}
      taskPlace={{ initial: ready.value?.taskPlace, save: place => { void rpc.call('view.taskPlace', { threadId, viewId: initialView.id, place }).catch(() => {}); } }}
      openTaskSource={taskSource && { workspaceKey: taskSource.workspaceKey, open: source => navigate.experimental_openFilePreview({
        target: { kind: 'workspace', environmentId: taskSource.environmentId, path: source.path },
        location: { kind: 'line', line: source.line, column: null },
      }) }} /></>;
}
