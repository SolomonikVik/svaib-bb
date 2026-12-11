import { useEffect, useMemo, useRef, useState } from 'react';
import { experimental_NewThreadComposer as Composer, useBbNavigate, useRealtime, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import { ViewSurface } from 'bb-plugin-svaib-view-pilot/renderer';
import type { View } from 'bb-plugin-svaib-view-pilot/model';
import type { viewRpcContract } from './view-module';
import { spaceConstructorLaunch } from './space-constructor-launch';
import { ViewProgress } from './ViewProgress';

type Target = { companyId:string; projectId:string; environmentId:string; workspaceKey:string };
type Result = { kind:'draft'; target:Target } | { kind:'saved'; view:View; target:Target; reopened?:true }
  | { kind:'choices'; choices:{id:string; title:string; updatedAt:string; kind:'scaffold'|'overview'}[] };

export function WorkspaceConstructorView({ workspaceId, accountId }: { workspaceId:string; accountId:string }) {
  const rpc = useRpc<typeof viewRpcContract>(), sdk = useSdk(), navigate = useBbNavigate();
  const [result, setResult] = useState<Result|null>(null), [error,setError] = useState('');
  const [loading,setLoading] = useState(true), [showDraft,setShowDraft] = useState(false);
  const generation = useRef(0), launching = useRef(false);
  const selector = { workspaceId,accountId };
  async function read(viewId?:string, reopen = false) {
    const reply = await rpc.call('view.workspaceScaffold',{...selector,...(viewId ? {viewId} : {}),...(reopen ? {reopen:true} : {})});
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.value;
  }
  async function load(viewId?:string, reopen = false) {
    const seq = ++generation.current;
    setLoading(true); setResult(null); setShowDraft(false); setError('');
    try {
      const next = await read(viewId, reopen);
      if (seq !== generation.current) return;
      setResult(next);
      setLoading(false);
      if (next.kind === 'saved' && next.reopened) {
        const fresh = await read(next.view.id);
        if (seq === generation.current && (fresh.kind !== 'saved' || fresh.view.revision !== next.view.revision)) setResult(fresh);
      }
    } catch (cause) {
      if (seq === generation.current) {
        setResult(null); setShowDraft(false);
        setError(cause instanceof Error ? cause.message : 'Не удалось открыть конструктор.');
      }
    }
    finally { if (seq === generation.current) setLoading(false); }
  }
  const reset = () => {
    ++generation.current; setResult(null); setShowDraft(false); setLoading(false);
    setError('Рабочее место изменилось. Открой конструктор заново на сводке компании.');
  };
  useRealtime('account-changed',reset);
  useRealtime('workplaces-changed',reset);
  useEffect(() => { void load(undefined, true); return () => { ++generation.current; }; },[rpc,workspaceId,accountId]);
  const view = result?.kind === 'saved' ? result.view : null;
  const transport = useMemo(() => ({load:async () => view!,submit:async () => {throw new Error('Открой конструктор с агентом, чтобы продолжить.');}}),[view]);
  const draft = result?.kind === 'draft' || (result?.kind === 'saved' && showDraft) ? result : null;
  const prompt = draft?.kind === 'saved' ? `Открой сохранённый конструктор пространства ${draft.view.id} выбранной компании. Не меняй файлы без отдельного согласования.`
    : 'Помоги открыть конструктор пространства для этой рабочей папки. Сначала проверь, что уже есть. Не меняй файлы без отдельного согласования.';
  return <div className="view-bb-page"><section className="sv-view" aria-label="Конструктор пространства">
    {loading && <ViewProgress quiet label="Открываю «Конструктор пространства»…" detail="Ищу сохранённый конструктор для этой рабочей папки." />}
    {error && <p role="alert">{error}</p>}
    {!loading && !result && <button className="view-secondary" onClick={() => void load()}>Повторить проверку</button>}
    {result?.kind === 'choices' && <><h2>Выбери сохранённый конструктор</h2><ul>{result.choices.map(item => <li key={item.id}><button className="view-secondary" onClick={() => void load(item.id)}>{item.title}</button>{' '}<small>{item.updatedAt.slice(0,10)}</small></li>)}</ul></>}
    {view && !draft && <><div className="view-toolbar"><p>Сохранённый конструктор. Чтобы внести изменения, продолжи с агентом.</p>
      <button className="view-secondary" onClick={() => setShowDraft(true)}>Продолжить с агентом</button></div><ViewSurface embedded transport={transport} initialRead={{ transport, view }} /></>}
    {draft && <><h2>{draft.kind === 'draft' ? 'Сохранённого конструктора пока нет' : 'Продолжить с агентом'}</h2>
      <p>Запрос можно уточнить. Пока ты не отправишь его, ничего не изменится.</p>
      {showDraft && <button className="view-secondary" onClick={() => setShowDraft(false)}>К конструктору</button>}
      <Composer defaultProjectId={draft.target.projectId} defaultEnvironment={{type:'reuse',environmentId:draft.target.environmentId}}
        initialPrompt={prompt} draftKey={['svaib-constructor', accountId, workspaceId, draft.kind === 'saved' ? draft.view.id : 'prepare'].join('/')} layout="document"
        onSubmit={async request => {
          if (launching.current) return;
          launching.current = true;
          try {
            const seq = generation.current;
            const next = await read(draft.kind === 'saved' ? draft.view.id : undefined);
            if (seq !== generation.current || next.kind !== draft.kind ||
              JSON.stringify(next.target) !== JSON.stringify(draft.target)) throw new Error('Рабочее место или конструктор изменились. Открой запрос заново.');
            if (request.projectId !== next.target.projectId || request.environment.type !== 'reuse' || request.environment.environmentId !== next.target.environmentId)
              throw new Error('Выбери рабочую папку этой компании. Черновик сохранён.');
            const thread = await sdk.threads.spawn({...request,title:'Конструктор пространства',pluginMetadata:spaceConstructorLaunch(next.target.companyId)});
            if (seq === generation.current) navigate.toThread(thread.id);
          } finally { launching.current = false; }
        }} />
    </>}
  </section></div>;
}
