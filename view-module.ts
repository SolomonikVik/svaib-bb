import { defineRpcContract, type BbPluginApi, type PluginAgentConfiguration, type PluginAgentConfigurationContext } from '@get-bb/plugin-sdk';
import { upgradeViewReference } from './view-storage';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { z } from 'zod';
import { currentTaskSourceSchema, idSchema, viewSchema, submitSchema, taskSelectSchema, taskSelectionSchema, taskViewPlaceSchema, updateSchema, confirmScaffoldSchema } from 'bb-plugin-svaib-view-pilot/model';
import { collectCurrentTasks } from 'bb-plugin-svaib-view-pilot/current-tasks-collect';
import { materializeMutation, materializeTaskSelection, type MutationInput } from 'bb-plugin-svaib-view-pilot/mutation';
import { createViewBackend, createViewReads, viewSnapshotSchema, viewEventsSchema, viewMutationSchema, ViewTransportError,
  type ViewContext, type ViewBackendPort, type Snapshot } from './view-transport';
import type { Mutation } from 'bb-plugin-svaib-view-pilot/model';
import { createViewPluginContext, ViewContextError, type ViewAccountPort, type PersistentRootValidator, type VerifiedViewCompany } from './view-native-context';
import type { CatalogWorkspace } from './config';
import { scaffoldConfirmationSchema, scaffoldConfigSchema } from 'bb-plugin-svaib-view-pilot/scaffold';
import { spaceSetupDocument } from 'bb-plugin-svaib-view-pilot/agent-session';
import { viewTaskLaunchSchema } from './view-task-launch';
import { assertImportRoot, importScaffold, verifyScaffoldSnapshot, ScaffoldImportError } from './scaffold-import';

const threadIdSchema = z.string().regex(/^thr_[a-z0-9]+$/);
const select = z.object({ threadId: threadIdSchema, viewId: idSchema }).strict();
const workspaceTaskAccess = z.object({ workspaceId: idSchema, accountId: z.string().min(1).max(256) }).strict();
const workspaceTasksSelector = workspaceTaskAccess.extend({ refresh: z.boolean().optional(), readExisting: z.literal(true).optional(), reopen: z.literal(true).optional() });
const workspaceScaffoldSelector = workspaceTaskAccess.extend({viewId:idSchema.optional(), reopen:z.literal(true).optional()}).strict();
const constructorChoices = z.array(z.object({ id:idSchema, title:z.string().min(1).max(2000), updatedAt:z.string().max(100), kind:z.enum(['overview','scaffold']) }).strict()).max(100);
const workspaceTarget = z.object({ companyId:z.string(), projectId:z.string(), environmentId:z.string(), workspaceKey:z.string() }).strict();
const workspaceSavedScaffold = z.object({kind:z.literal('saved'),view:viewSchema,target:workspaceTarget,reopened:z.literal(true).optional()}).strict();
const expandedPathsSchema = z.array(z.string().min(1).max(2000).refine(path => !path.startsWith('/') && !path.split('/').some(part => !part || part === '.' || part === '..'))).max(100)
  .describe('Папки для раскрытия: пути от корня, например ["00_компания"]. Корень уже раскрыт; абсолютные пути не принимаются.');
const sourceHashSchema = z.string().regex(/^[0-9a-f]{64}$/).describe('sourceHash из результата svaib_view_prepare с теми же roles и expandedPaths.');
const rolesSchema = z.record(z.string().min(1).max(500), z.object({
  role:z.enum(['unit','aspect','kit','infrastructure','workspace']).describe('unit — направление; aspect — ракурс; kit — панель управления; infrastructure — служебная папка; workspace — пространство.'),
  source:z.string().min(1).max(800).describe('Основание из прочитанного README: файл и смысл роли, например «README.md: компания как целое».'),
}).strict()).describe('Необязательные уточнения автоматически распознанных ролей. Ключ — относительный путь, корень не указывается. Пример: {"00_company":{"role":"unit","source":"README.md: компания как целое"}}.');
type OverviewInput = {roles?: z.infer<typeof rolesSchema>; expandedPaths?: string[]; expectedSourceHash?: string};
const overviewSourceSchema = z.object({ schema: z.literal(1), root: z.string(), hash: z.string(), expandedPaths: expandedPathsSchema.optional() }).strict();
const pollId = z.string().uuid();
const taskSourceContext = z.object({ environmentId: z.string().min(1), workspaceKey: z.string().regex(/^[a-f0-9]{64}$/),
  companyId: z.string().min(1).optional(), projectId: z.string().min(1).optional() }).strict();
const threadViewSelector = z.object({ threadId: threadIdSchema }).strict();
const errorSchema = z.object({ code: z.string(), message: z.string() }).strict();
const taskVersions = taskSelectionSchema.pick({ snapshotRevision: true, selectionRevision: true });
const taskEvidence = z.object({ owners: z.array(idSchema).max(20), ownerUnknown: z.boolean(), groups: z.array(idSchema).max(20),
  originalMatches: z.number().int().min(1).max(2000),
  status: z.enum(['open','in-progress','waiting','blocked']), deadline: z.union([z.object({ kind: z.literal('date'), date: z.iso.date() }).strict(),
    z.object({kind:z.enum(['none','unresolved'])}).strict(), z.null()]), fingerprint: sourceHashSchema.optional() }).strict();
const taskReference = z.object({ id: idSchema, title: z.string().max(1600), source: currentTaskSourceSchema.omit({url: true}), evidence: taskEvidence }).strict();
const markedResult = taskSelectionSchema.extend({ id: idSchema, canEdit: z.boolean(),
  workspaceKey: taskSourceContext.shape.workspaceKey.optional(),
  tasks: z.array(taskReference.extend({ source: currentTaskSourceSchema })).max(2000) }).strict();
const commandReceipt = taskVersions.extend({ stateKey: z.string(), viewId: idSchema, workspaceKey: taskSourceContext.shape.workspaceKey,
  parts: z.number().int().min(1).max(128) }).strict();
const commandPrefix = (threadId: string) => 'view:task-command:' + threadId + ':';
const launchPrefix = 'view:task-launch:';
const captureReply = z.object({ receiptId: z.string().uuid(), count: z.number().int() }).strict();
const draftSchema = z.object({ config: scaffoldConfigSchema, revision: z.number().int().positive() }).strict();
const storedDraftSchema = draftSchema.extend({ token: z.string().uuid() });
const draftKey = (stateKey: string) => 'view:scaffold-draft:' + stateKey;
const reply = <T extends z.ZodType>(value: T) => z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value }).strict(), z.object({ ok: z.literal(false), error: errorSchema }).strict(),
]);
const freshness = { capturedAt: z.string().nullable().optional(), source: z.enum(['matches', 'changed', 'unverified']).optional(), refreshSuggested: z.boolean().optional() };
// The canonical schemas are also Standard Schema compatible across package-local Zod copies.
export const viewRpcContract = defineRpcContract({
  'view.workspaceScaffold': {input:workspaceScaffoldSelector,output:reply(z.discriminatedUnion('kind',[
    z.object({kind:z.literal('draft'),target:workspaceTarget}).strict(),
    z.object({kind:z.literal('choices'),choices:constructorChoices}).strict(),
    workspaceSavedScaffold,
  ]))},
  'view.workspaceTasks': { input: workspaceTasksSelector, output: reply(z.object({ view: viewSchema, taskSource: taskSourceContext,
    browserUrl: z.string().url().nullable(), stateKey: z.string(), taskPlace: taskViewPlaceSchema.optional() }).strict()) },
  'view.workspaceTaskPlace': { input: workspaceTaskAccess.extend({ place: taskViewPlaceSchema }), output: reply(z.null()) },
  'view.workspaceTaskLink': { input: workspaceTaskAccess, output: reply(z.string().url().nullable()) },
  'view.workspaceTaskEvents': { input: workspaceTaskAccess.extend({ after: z.number().int().nonnegative(), timeoutMs: z.number().int().min(0).max(10000) }), output: reply(viewEventsSchema) },
  'view.workspaceTaskSelect': { input: workspaceTaskAccess.extend({ mutation: taskSelectSchema }), output: reply(viewMutationSchema) },
  'view.binding': { input: threadViewSelector, output: reply(z.object({ viewId: idSchema.nullable(), taskSource: taskSourceContext.optional() }).strict()) },
  'view.resume': { input: threadViewSelector.extend({ reopen: z.literal(true).optional() }), output: reply(z.object({
    snapshot: viewSnapshotSchema.nullable(), stateKey: z.string().optional(), taskSource: taskSourceContext.optional(), companyId: z.string().optional(),
    taskPlace: taskViewPlaceSchema.optional(), scaffoldDraft: storedDraftSchema.optional(),
  }).strict()) },
  'view.scaffoldDraft': { input: select.extend({ value: draftSchema.nullable(), expected: z.string().uuid().nullable() }),
    output: reply(z.object({ token: z.string().uuid().nullable() }).strict()) },
  'view.taskPlace': { input: select.extend({ place: taskViewPlaceSchema }), output: reply(z.null()) },
  'view.captureTaskCommand': { input: select.extend({ versions: taskVersions }), output: reply(captureReply) },
  'view.captureWorkspaceTaskCommand': { input: workspaceTaskAccess.extend({ viewId: idSchema, versions: taskVersions }),
    output: reply(captureReply.extend({ companyId: z.string(), projectId: z.string(), environmentId: z.string() })) },
  'view.openCompany': { input: z.object({ threadId: threadIdSchema, companyId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), companyName: z.string().min(1).max(2000), viewId: idSchema.optional() }).strict(),
    output: reply(z.union([z.object({ viewId: idSchema, revision: z.number(), cursor: z.number(), presentation: z.enum(['tab-opened', 'not-opened']), message: z.string(), ...freshness }).strict(),
      z.object({ choices: z.array(z.object({ id: idSchema, title: z.string(), updatedAt: z.string(), kind: z.enum(['overview', 'scaffold']) }).strict()).min(2).max(100) }).strict()])) },
  'view.get': { input: select, output: reply(viewSnapshotSchema) },
  'view.taskSelect': { input: select.extend({ mutation: taskSelectSchema }), output: reply(viewMutationSchema) },
  'view.expand': { input: select.extend({ nodeId: idSchema, expectedRevision: z.number().int().positive(), requestId: z.string().uuid() }), output: reply(z.object({ view: viewSchema }).strict()) },
  'view.submit': { input: select.extend({ mutation: submitSchema }), output: reply(viewMutationSchema) },
  'view.update': { input: select.extend({ mutation: updateSchema }), output: reply(viewMutationSchema) },
  'view.confirm': { input: select.extend({ mutation: confirmScaffoldSchema }), output: reply(viewMutationSchema) },
  'view.events': { input: select.extend({ pollId, after: z.number().int().nonnegative(), timeoutMs: z.number().int().min(0).max(10000) }), output: reply(viewEventsSchema) },
  'view.cancel': { input: select.extend({ pollId }), output: z.null() },
  'view.presentation': { input: z.object({ threadId: threadIdSchema }).strict(), output: z.object({ requestId: z.string().uuid().nullable() }).strict() },
  'view.presented': { input: z.object({ threadId: threadIdSchema, requestId: z.string().uuid(), opened: z.boolean() }).strict(), output: z.null() },
});
const storedBinding = z.object({ schema: z.literal(1), view_id: idSchema, context: z.object({
  account_id: z.string(), company_id: z.string(), subject_id: z.string(), thread_id: threadIdSchema,
  environment_id: z.string(), host_id: z.string(),
}).strict(), real_root: z.string(), taskWorkspaceKey: taskSourceContext.shape.workspaceKey.optional() }).strict();
const bindingKey = (threadId: string) => 'screen:binding:' + threadId;
const OPEN_TOOL = 'svaib_view_open';
const EXISTING_TOOL = 'svaib_view_existing';
const OVERVIEW_TOOL = 'svaib_view_overview';
const BIND_TOOL = 'svaib_view_bind';
const RESULT_TOOL = 'svaib_view_result';
const PREVIOUS_TOOL = 'svaib_view_previous';
const PREPARE_TOOL = 'svaib_view_prepare';
const TASKS_TOOL = 'svaib_view_current_tasks';
const TASK_COMMAND_TOOL = 'svaib_view_task_command';
const currentTasksId = (workspaceKey: string, accountId: string) =>
  `current-tasks-${createHash('sha256').update(JSON.stringify([workspaceKey, accountId])).digest('hex').slice(0, 40)}`;
type WorkspaceLocation = Pick<CatalogWorkspace, 'id' | 'companyId' | 'root' | 'hostId' | 'projectId' | 'environmentId'>;
type WorkspacePage = { workspaceId: string; member: VerifiedViewCompany; root: string; workspaceKey: string;
  environmentId: string; projectId: string };
const selectionSchema = z.object({
  viewId: idSchema.describe('ID существующего View из ответа svaib_view_previous или открытия. Если ID неизвестен, используй svaib_view_open без viewId; ID компании здесь не подходит.'),
  companyId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).describe('Стабильный ID выбранной серверной компании. Обязателен, если в текущей папке нет привязки компании. Имя компании и локальный путь не подходят.').optional(),
  mode: z.literal('company').optional(), // accepted for older company callers; never a local fallback
}).strict();
const resultSchema = z.object({ id: idSchema, revision: z.number().int().positive(), cursor: z.number().int().positive(),
  companyId: z.string(), status: z.enum(['pending', 'submitted', 'confirmed']), browserUrl: z.string().url().nullable(),
  catalogVersion: z.string().optional(), canonSnapshot: z.string().optional(), applicationStatus: z.literal('not-tracked'),
  view: viewSchema, intent: scaffoldConfigSchema.nullable(), submission: viewSchema.shape.submission,
  confirmation: scaffoldConfirmationSchema.nullable(),
}).strict();
const messages: Record<string, string> = {
  permission_denied: 'Нет доступа к представлению выбранной компании. Проверь подключение с агентом.',
  company_required: 'Не указан companyId выбранной компании.',
  context_changed: 'Представление относится к другой компании или рабочей папке.',
  feature_disabled: 'Серверные представления пока не включены в этом контуре.',
  not_found: 'Это представление не найдено в выбранной компании.',
  revision_conflict: 'Представление уже изменилось. Перечитай его и повтори действие.',
  cursor_expired: 'История событий обновилась; восстанавливаю представление.',
};
const lostViewAccess = new Set(['not_found', 'permission_denied', 'authentication_required', 'context_changed',
  'view_binding_required', 'company_context_unavailable', 'resource_mismatch', 'workspace_selection_required', 'thread_unavailable']);
function knownError(error: unknown) {
  if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))
    return { code: error.name === 'AbortError' ? 'aborted' : 'timeout', message: 'Ожидание представления остановлено.' };
  if (error instanceof ViewContextError) return { code: error.code, message: error.message };
  if (error instanceof ScaffoldImportError) return { code: error.code, message: error.message };
  if (error instanceof ViewTransportError) return { code: error.code, message: messages[error.code] ?? 'Представление отклонило запрос. Перечитай его или проверь подключение с агентом.' };
  const accountCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (['authentication_required', 'resource_mismatch', 'company_context_unavailable', 'context_changed', 'invalid_arguments', 'mcp_unavailable', 'mcp_protocol_error'].includes(accountCode))
    return { code: accountCode, message: messages[accountCode] ?? 'Подключение svaib не подтвердило доступ. Проверь вход в кабинет и выбранную компанию с агентом.' };
  return { code: 'view_unavailable', message: 'Не удалось загрузить представление. Проверь подключение с агентом и повтори.' };
}

/** Register once from the root factory. Server MCP calls and UI share one backend OAuth grant. */
export function registerViewModule(bb: BbPluginApi, options: { account: ViewAccountPort; presentationTimeoutMs?: number;
  resolveWorkspace?(id: string): Promise<{ workspace: CatalogWorkspace; member: VerifiedViewCompany }>;
  recheckWorkspace?(id: string, member: VerifiedViewCompany): Promise<WorkspaceLocation | null>;
  resolveTasksWorkspace?(id: string, accountId: string, signal: AbortSignal): Promise<{ workspace: WorkspaceLocation;
    member: VerifiedViewCompany; profile?: { displayName?: string; profilePath?: string } } | null>;
  /** Test-only injection; production uses the shared persistent-folder validator. */
  validatePersistentRootForTesting?: PersistentRootValidator }) {
  const native = createViewPluginContext({ sdk: bb.sdk, kv: bb.storage.kv, account: options.account,
    validatePersistentRootForTesting: options.validatePersistentRootForTesting });
  const lifetime = new AbortController();
  const requestSignal = (signal?: AbortSignal) => AbortSignal.any([lifetime.signal, AbortSignal.timeout(25000), ...(signal ? [signal] : [])]);
  const polls = new Map<string, AbortController>();
  const canceled = new Map<string, number>();
  // Keep the current read and one warm read in this BB process.
  type ShownThread = { binding: string; taskSource?: z.infer<typeof taskSourceContext> };
  const recentViews = new Map<string, { snapshot: Snapshot; readAt: number; browserUrl?: string | null;
    workspace?: WorkspacePage; shownThread?: ShownThread }>();
  let recentScaffold: { page: WorkspacePage; saved: z.infer<typeof workspaceSavedScaffold>; readAt: number } | undefined;
  const draftWrites = new Map<string, Promise<unknown>>();
  function withDraft<T>(key: string, run: () => Promise<T>): Promise<T> {
    const result = (draftWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
    draftWrites.set(key, result);
    void result.finally(() => { if (draftWrites.get(key) === result) draftWrites.delete(key); }).catch(() => {});
    return result;
  }
  const viewAgeMs = 24 * 60 * 60 * 1000;
  const recentViewLimit = 8;
  let cacheEpoch = options.account.epoch();
  function clearResumeCache() { recentViews.clear(); recentScaffold = undefined; }
  function forgetWorkspace(companyId: string) {
    for (const [key, entry] of recentViews)
      if (entry.workspace?.member.company_id === companyId) recentViews.delete(key);
    if (recentScaffold?.page.member.company_id === companyId) recentScaffold = undefined;
  }
  function pruneResumeCache() {
    const epoch = options.account.epoch();
    if (epoch !== cacheEpoch) { clearResumeCache(); cacheEpoch = epoch; }
    for (const [key, entry] of recentViews) if (Date.now() - entry.readAt >= viewAgeMs) recentViews.delete(key);
    if (recentScaffold && Date.now() - recentScaffold.readAt >= viewAgeMs) recentScaffold = undefined;
    return epoch;
  }
  function rememberResume(key: string, snapshot: Snapshot, browserUrl?: string | null, replaced?: Snapshot, workspace?: WorkspacePage, shownThread?: ShownThread) {
    const remembered = recentViews.get(key);
    recentViews.delete(key);
    // A full read can correct the very cursor the server rejected. Do not
    // regress a different snapshot a concurrent reader has just installed.
    recentViews.set(key, { snapshot: remembered && remembered.snapshot !== replaced && remembered.snapshot.cursor > snapshot.cursor
      ? remembered.snapshot : snapshot,
      readAt: Date.now(), browserUrl: browserUrl === undefined ? remembered?.browserUrl : browserUrl,
      workspace: workspace ?? remembered?.workspace, shownThread: shownThread ?? remembered?.shownThread });
    while (recentViews.size > recentViewLimit) recentViews.delete(recentViews.keys().next().value!);
  }
  const presentations = new Map<string, { requestId: string; finish: (opened: boolean) => void }>();
  async function present(threadId: string, signal: AbortSignal) {
    presentations.get(threadId)?.finish(false);
    const requestId = randomUUID();
    return new Promise<boolean>(resolve => {
      const finish = (opened: boolean) => {
        clearTimeout(timer); signal.removeEventListener('abort', abort);
        if (presentations.get(threadId)?.requestId === requestId) presentations.delete(threadId);
        resolve(opened);
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(false), options.presentationTimeoutMs ?? 3500);
      presentations.set(threadId, { requestId, finish });
      if (signal.aborted) { finish(false); return; }
      signal.addEventListener('abort', abort, { once: true });
      bb.realtime.publish('view-open-requested', { threadId, requestId });
    });
  }
  const pollKey = (input: { threadId: string; viewId: string; pollId: string }) => `${input.threadId}:${input.viewId}:${input.pollId}`;
  function prune() { const now = Date.now(); for (const [key, expiry] of canceled) if (expiry < now) canceled.delete(key); }
  async function respond<T>(run: () => Promise<T>) {
    try { return { ok: true as const, value: await run() }; }
    catch (error) { return { ok: false as const, error: knownError(error) }; }
  }
  async function readBinding(threadId: string) {
    const raw = await bb.storage.kv.get(bindingKey(threadId));
    if (raw === undefined) return undefined;
    const normalized = upgradeViewReference(raw, 'screen_id', 'view_id');
    const parsed = storedBinding.safeParse(normalized);
    if (parsed.success && normalized !== raw) await bb.storage.kv.set(bindingKey(threadId), parsed.data);
    return parsed;
  }
  type Live = Awaited<ReturnType<typeof native.resolve>>;
  function viewStateKey({ account_id, company_id, subject_id }: Pick<ViewContext, 'account_id' | 'company_id' | 'subject_id'>, viewId: string) {
    return createHash('sha256').update(JSON.stringify([account_id, company_id, subject_id, viewId])).digest('hex');
  }
  async function storeTaskCommand(choice: z.infer<typeof markedResult>, versions: z.infer<typeof taskVersions>,
    target: { stateKey: string; viewId: string; workspaceKey: string }, prefix: string, fence: () => Promise<void>) {
    if (!choice.canEdit || choice.id !== target.viewId) throw new ViewTransportError('permission_denied');
    if (choice.workspaceKey !== target.workspaceKey) throw new ViewTransportError('context_changed');
    const selected = new Set(choice.selectedIds);
    if (choice.tasks.length !== choice.selectedIds.length ||
      new Set(choice.tasks.map(task => task.id)).size !== choice.tasks.length ||
      choice.tasks.some(task => !selected.has(task.id))) throw new ViewTransportError('invalid_response');
    if (choice.snapshotRevision !== versions.snapshotRevision || choice.selectionRevision !== versions.selectionRevision)
      throw new ViewTransportError('revision_conflict');
    if (!choice.tasks.length) throw new ViewContextError('empty_selection', 'Отметь хотя бы одну задачу, которую нужно передать агенту.');
    const tasks = choice.tasks.map(({ source: { url: _url, ...source }, ...task }) => ({ ...task, source }));
    const receiptId = randomUUID();
    const parts: typeof tasks[] = [];
    for (let i = 0; i < tasks.length; i += 16) parts.push(tasks.slice(i, i + 16));
    await fence();
    await Promise.all(parts.map((part, i) => bb.storage.kv.set(prefix + receiptId + ':' + i, part)));
    await fence();
    await bb.storage.kv.set(prefix + receiptId, commandReceipt.parse({ ...versions, ...target, parts: parts.length }));
    return { receiptId, count: tasks.length };
  }
  const resumeKey = (epoch: number, stateKey: string) => JSON.stringify([epoch, stateKey]);
  function advanceCachedView(key: string, snapshot: Snapshot) {
    const remembered = recentViews.get(key);
    if (remembered && remembered.snapshot.cursor <= snapshot.cursor)
      recentViews.set(key, { ...remembered, snapshot, readAt: Date.now() });
  }
  function rememberMutation(key: string, input: MutationInput, receipt: Mutation) {
    const base = recentViews.get(key)?.snapshot.view;
    if (!base) return receipt;
    const view = materializeMutation(base, input, receipt);
    if (view) advanceCachedView(key, { view, cursor: view.revision });
    return receipt;
  }
  async function backend(threadId: string, viewId: string, signal: AbortSignal, resolved?: Live, pinnedRead = false) {
    const live = resolved ?? await native.resolve(threadId, signal);
    const stored = await readBinding(threadId);
    if (!stored?.success || stored.data.view_id !== viewId || stored.data.real_root !== live.realRoot ||
      JSON.stringify(stored.data.context) !== JSON.stringify(live.context))
      throw new ViewContextError('view_binding_required', 'Попроси агента открыть или привязать представление в этом разговоре.');
    const port = createViewBackend({ binding: { ...live.context, view_id: viewId },
      readTrustedContext: async active => {
        if (pinnedRead) return native.checkPinned(live, active);
        const checked = await native.resolve(threadId, active);
        if (checked.epoch !== live.epoch || checked.realRoot !== live.realRoot) throw new ViewTransportError('context_changed');
        return checked.context;
      },
      callMcp: (request, call) => {
        const expected = { ...call.expectedContext, epoch: live.epoch };
        return ['view_get', 'view_result', 'view_events', 'view_task_select'].includes(request.name) && options.account.callScopedView
          ? options.account.callScopedView(request, expected, call.signal)
          : options.account.callMcpForContext(request, expected, call.signal);
      },
    });
    const stateKey = viewStateKey(live.context, viewId);
    return { ...port, stateKey, resumeKey: resumeKey(live.epoch, stateKey) };
  }
  async function loadTaskPlace(stateKey: string) {
    const place = taskViewPlaceSchema.safeParse(await bb.storage.kv.get('view:task-place:' + stateKey).catch(() => undefined));
    return place.success ? { taskPlace: place.data } : {};
  }
  async function resumeThreadView(threadId: string, active: AbortSignal, reopen?: true) {
    const epoch = pruneResumeCache();
    const binding = await readBinding(threadId);
    if (!binding) return { snapshot: null };
    if (!binding.success || binding.data.context.thread_id !== threadId) throw new ViewTransportError('invalid_binding');
    const viewId = binding.data.view_id;
    const companyId = binding.data.context.company_id;
    const stateKey = viewStateKey(binding.data.context, viewId);
    const key = resumeKey(epoch, stateKey);
    const cachedEntry = recentViews.get(key);
    const cached = cachedEntry?.snapshot;
    const scope = JSON.stringify(binding.data);
    const local = reopen && cachedEntry?.shownThread?.binding === scope ? cachedEntry.shownThread : undefined;
    const pinnedRead = !!cached;
    let port: Awaited<ReturnType<typeof backend>> | undefined;
    async function display(snapshot: Snapshot, { taskSource }: ShownThread) {
      const scaffold = snapshot.view.document.blocks[0]?.type === 'scaffold';
      const [place, draft] = await Promise.all([
        snapshot.view.document.blocks[0]?.type === 'current-tasks' ? loadTaskPlace(stateKey) : {},
        snapshot.view.canEdit && scaffold
          ? bb.storage.kv.get(draftKey(stateKey)).catch(() => undefined).then(raw => storedDraftSchema.safeParse(raw)) : undefined,
      ]);
      return { snapshot, stateKey, companyId, ...place, ...(taskSource ? { taskSource } : {}),
        ...(draft?.success ? { scaffoldDraft: draft.data } : {}) };
    }
    async function checkBinding() {
      const current = await readBinding(threadId);
      active.throwIfAborted();
      if (epoch !== options.account.epoch() || !current?.success || JSON.stringify(current.data) !== scope)
        throw new ViewTransportError('context_changed');
    }
    try {
      // A remounted panel is still the same open View. Restore the last
      // screen now. Its normal event subscription reconciles with Gateway.
      if (local && cached) {
        const [thread, shown] = await Promise.all([bb.sdk.threads.get({ threadId }), display(cached, local)]);
        await checkBinding();
        if (thread?.id === threadId && !thread.deletedAt && thread.environmentId === binding.data.context.environment_id &&
          recentViews.get(key)?.shownThread === local) return shown;
      }
      const live = pinnedRead ? { context: binding.data.context, realRoot: binding.data.real_root, epoch }
        : await native.resolve(threadId, active);
      port = await backend(threadId, viewId, active, live, true);
      const snapshot = await port.get(active, cached);
      const workspaceKey = binding.data.taskWorkspaceKey;
      const taskSource = workspaceKey && workspaceKey === await currentRootId(live)
        ? { environmentId: live.context.environment_id, workspaceKey, companyId: live.context.company_id } : undefined;
      const shownThread = { binding: scope, taskSource };
      const shown = await display(snapshot, shownThread);
      await checkBinding();
      rememberResume(key, snapshot, undefined, cached, undefined, shownThread);
      return shown;
    } catch (error) {
      const code = knownError(error).code;
      if (lostViewAccess.has(code)) recentViews.delete(key);
      if (pinnedRead && code === 'context_changed' && !active.aborted && epoch === options.account.epoch())
        // Preserve the regular resolver's block/relocation policy on a
        // mismatch. The rejected read still cannot display anything.
        await native.resolve(threadId, active).catch(() => {});
      if (['not_found', 'permission_denied'].includes(code))
        await withDraft(stateKey, () => bb.storage.kv.delete(draftKey(stateKey))).catch(() => {});
      throw error;
    } finally { port?.dispose(); }
  }
  async function useBackend<T>(input: { threadId: string; viewId: string }, run: (
    port: ViewBackendPort, signal: AbortSignal, resumeKey: string, stateKey: string,
  ) => Promise<T>, signal = requestSignal(), pinnedRead = false) {
    let port: Awaited<ReturnType<typeof backend>> | undefined;
    const epoch = pruneResumeCache();
    const binding = pinnedRead ? await readBinding(input.threadId) : undefined;
    const candidate = binding?.success && binding.data.context.thread_id === input.threadId && binding.data.view_id === input.viewId
      ? { context: binding.data.context, realRoot: binding.data.real_root, epoch } : undefined;
    const key = candidate && resumeKey(epoch, viewStateKey(candidate.context, input.viewId));
    const live = key && recentViews.has(key) ? candidate : undefined;
    try {
      port = await backend(input.threadId, input.viewId, signal, live, !!live);
      return await run(port, signal, port.resumeKey, port.stateKey);
    } catch (error) {
      const code = knownError(error).code;
      if (lostViewAccess.has(code)) {
        const failed = port?.resumeKey ?? key;
        if (failed) recentViews.delete(failed);
        else for (const [entry, value] of recentViews)
          if (value.snapshot.view.id === input.viewId) recentViews.delete(entry);
      }
      if (live && code === 'context_changed' && !signal.aborted && epoch === options.account.epoch())
        await native.resolve(input.threadId, signal).catch(() => {});
      if (port && ['not_found', 'permission_denied'].includes(knownError(error).code))
        await withDraft(port.stateKey, () => bb.storage.kv.delete(draftKey(port!.stateKey))).catch(() => {});
      throw error;
    } finally { port?.dispose(); }
  }
  function rootId(live: Live, device: string, inode: string) {
    return createHash('sha256').update(JSON.stringify([live.context.host_id, live.realRoot, device, inode])).digest('hex');
  }
  async function currentRootId(live: Live) {
    const stat = await lstat(live.realRoot, { bigint: true });
    return rootId(live, String(stat.dev), String(stat.ino));
  }
  function recentWorkspace(input: {workspaceId:string;accountId:string}) {
    if (!options.recheckWorkspace) return undefined;
    return [...recentViews.entries()].find(([, entry]) => matchesWorkspace(entry.workspace, input));
  }
  function matchesWorkspace(page: WorkspacePage | undefined, input: {workspaceId:string;accountId:string}) {
    return page?.workspaceId === input.workspaceId && page.member.account_id === input.accountId && page.member.epoch === options.account.epoch();
  }
  async function workspaceAccess(input: {workspaceId:string;accountId:string}, pinned?: WorkspacePage, kind?: 'tasks') {
    const active = requestSignal();
    const targeted = kind === 'tasks' && options.recheckWorkspace ? options.resolveTasksWorkspace : undefined;
    let selected = pinned;
    let profile: { displayName?: string; profilePath?: string } | undefined;
    async function resolve(): Promise<WorkspacePage> {
      active.throwIfAborted();
      const expected = selected;
      const page = expected
        ? { workspace: await options.recheckWorkspace?.(input.workspaceId, expected.member).catch(() => null), member: expected.member }
        : targeted ? await targeted(input.workspaceId, input.accountId, active) : await options.resolveWorkspace?.(input.workspaceId);
      if (!expected && page && 'profile' in page) profile = page.profile;
      if (!page || page.member.account_id !== input.accountId || page.member.epoch !== options.account.epoch() ||
        !page.workspace || page.workspace.id !== input.workspaceId || page.workspace.companyId !== page.member.company_id)
        throw new ViewTransportError('context_changed');
      const { root, hostId, environmentId, projectId } = page.workspace;
      const stat = await lstat(root, { bigint: true });
      active.throwIfAborted();
      if (page.member.epoch !== options.account.epoch()) throw new ViewTransportError('context_changed');
      if (!stat.isDirectory()) throw new ViewContextError('workspace_root_invalid', 'Рабочая папка компании недоступна.');
      const workspaceKey = createHash('sha256').update(JSON.stringify([hostId, root, String(stat.dev), String(stat.ino)])).digest('hex');
      return { workspaceId: input.workspaceId, member: page.member, root, workspaceKey, environmentId, projectId };
    }
    const page = pinned ?? await resolve();
    if (targeted) selected = page;
    function checkEpoch() {
      active.throwIfAborted();
      if (page.member.epoch !== options.account.epoch()) throw new ViewTransportError('context_changed');
    }
    async function call(name: string, args: Record<string, unknown> = {}) {
      if (pinned && !['view_get', 'view_result', 'view_events', ...(kind === 'tasks' ? ['view_task_select', 'view_task_selection'] : [])].includes(name))
        throw new ViewTransportError('invalid_arguments');
      const fence = async () => {
        if (JSON.stringify(await resolve()) !== JSON.stringify(page)) throw new ViewTransportError('context_changed');
      };
      await fence();
      const request = { name, arguments: { ...args, company_id: page.member.company_id } };
      const raw = kind === 'tasks' && options.account.callScopedView && ['view_get', 'view_result', 'view_events', 'view_task_selection', 'view_task_select'].includes(name)
        ? await options.account.callScopedView(request, page.member, active)
        : await options.account.callMcpForContext(request, page.member, active);
      await fence();
      checkEpoch();
      const envelope = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }).passthrough().parse(raw);
      if (envelope.isError) {
        const reason = z.object({ reason: z.string() }).safeParse(envelope.structuredContent);
        throw new ViewTransportError(reason.success ? reason.data.reason : 'view_unavailable');
      }
      return envelope.structuredContent;
    }
    return {page,call,active,checkEpoch,profile,checkLocal: async () => {
      if (JSON.stringify(await resolve()) !== JSON.stringify(page)) throw new ViewTransportError('context_changed');
      checkEpoch();
    }};
  }
  async function workspaceScaffold(input: z.infer<typeof workspaceScaffoldSelector>) {
    pruneResumeCache();
    const remembered = options.recheckWorkspace && matchesWorkspace(recentScaffold?.page, input) ? recentScaffold : undefined;
    if (input.reopen && !input.viewId && remembered) return { ...remembered.saved, reopened: true as const };
    const exact = input.viewId !== undefined && input.viewId === remembered?.saved.view.id ? remembered : undefined;
    const {page,call,checkEpoch} = await workspaceAccess(input, exact?.page);
    const stillExact = () => !!exact && recentScaffold?.page === exact.page && recentScaffold.saved.view.id === exact.saved.view.id;
    const target = {companyId:page.member.company_id, projectId:page.projectId, environmentId:page.environmentId, workspaceKey:page.workspaceKey};
    async function read(id:string) {
      const snapshot = viewSnapshotSchema.parse(await call('view_get',{id}));
      const block = snapshot.view.document.blocks[0];
      if (snapshot.view.id !== id || snapshot.cursor !== snapshot.view.revision) throw new ViewTransportError('context_changed');
      if (snapshot.view.document.blocks.length === 0) return null; // Discovery can keep cleared constructors for resumption in chat.
      if (snapshot.view.document.blocks.length !== 1 || block?.type !== 'scaffold')
        throw new ViewTransportError('context_changed');
      const overview = block.config.schemaVersion === 2 ? block.config.overview : undefined;
      if (overview) {
        if (overview.sourceId && overview.sourceId !== page.workspaceKey) return null;
        if (!overview.sourceId) {
          const saved = overviewSourceSchema.safeParse(await bb.storage.kv.get('screen:overview:' + page.member.company_id + ':' + id));
          if (!saved.success || saved.data.root !== page.root || saved.data.hash !== overview.sourceHash) return null;
        }
      }
      return {...snapshot.view,canEdit:false};
    }
    function save(view: NonNullable<Awaited<ReturnType<typeof read>>>) {
      checkEpoch();
      const saved = { kind:'saved' as const, view, target };
      // Don't revive a cached binding which was explicitly disconnected or
      // replaced while the background request was in flight.
      if (!exact || stillExact()) recentScaffold = { page, saved, readAt: Date.now() };
      return saved;
    }
    if (exact) {
      try {
        const view = await read(exact.saved.view.id);
        if (!view || !stillExact()) throw new ViewTransportError('context_changed');
        return save(view);
      } catch (error) {
        if (stillExact()) recentScaffold = undefined;
        throw error;
      }
    }
    if (recentScaffold === remembered) recentScaffold = undefined;
    const found = z.object({complete:z.boolean(),views:constructorChoices}).parse(await call('view_get',{discover:true,component:'scaffold'}));
    if (!found.complete) throw new ViewContextError('view_discovery_incomplete','Список конструкторов получен не полностью. Попробуй ещё раз.');
    if (input.viewId) {
      const view = found.views.some(item => item.id === input.viewId) ? await read(input.viewId) : null;
      if (!view) throw new ViewContextError('view_choice_stale','Сохранённый конструктор больше не соответствует этому рабочему месту.');
      return save(view);
    }
    const candidates = [];
    for (const item of found.views) {
      const view = await read(item.id);
      if (view) candidates.push({item,view});
    }
    if (!candidates.length) return {kind:'draft' as const,target};
    if (candidates.length === 1) return save(candidates[0].view);
    return {kind:'choices' as const,choices:candidates.map(candidate=>candidate.item)};
  }
  async function workspaceTasks(input: z.infer<typeof workspaceTasksSelector>) {
    pruneResumeCache();
    const warm = !input.refresh && !input.readExisting ? recentWorkspace(input) : undefined;
    const {page,call,active,checkEpoch,profile} = await workspaceAccess(input, warm?.[1].workspace, 'tasks');
    const id = currentTasksId(page.workspaceKey, input.accountId);
    const stateKey = viewStateKey(page.member, id);
    const key = resumeKey(page.member.epoch, stateKey);
    const previousCache = warm?.[1] ?? recentViews.get(key);
    const cached = !input.refresh && !input.readExisting ? previousCache : undefined;
    const reads = createViewReads({ id, call: (name, args) => call(name, { ...args, id }) });
    const taskSource = { workspaceKey: page.workspaceKey, environmentId: page.environmentId,
      companyId: page.member.company_id, projectId: page.projectId };
    function check(snapshot: Snapshot) {
      const { view } = snapshot;
      const block = view.document.blocks[0];
      if (view.id !== id || snapshot.cursor !== view.revision ||
        (view.document.blocks.length && (view.document.blocks.length !== 1 || block?.type !== 'current-tasks' || block.data.workspaceKey !== page.workspaceKey)))
        throw new ViewTransportError('context_changed');
      return snapshot;
    }
    async function read() {
      let result: unknown;
      try { result = await reads.result(); }
      catch (error) {
        if (error instanceof ViewTransportError && error.code === 'not_found') return null;
        throw error;
      }
      const parsed = resultSchema.parse(result);
      if (parsed.companyId !== page.member.company_id || parsed.id !== id || parsed.revision !== parsed.cursor)
        throw new ViewTransportError('context_changed');
      check(parsed);
      return parsed;
    }
    if (cached) {
      try {
        const place = await loadTaskPlace(stateKey);
        const browserUrl = cached.browserUrl;
        const remembered = recentViews.get(key);
        if (input.reopen && warm && remembered?.workspace && remembered.workspace === cached.workspace) {
          checkEpoch();
          return { view: remembered.snapshot.view, taskSource, browserUrl: remembered.browserUrl ?? null, stateKey, ...place };
        }
        const snapshot = check(await reads.get(active, cached.snapshot));
        if (!snapshot.view.document.blocks.length) throw new ViewTransportError('not_found');
        checkEpoch();
        rememberResume(key, snapshot, browserUrl, cached.snapshot, page);
        return { view: snapshot.view, taskSource, browserUrl: browserUrl ?? null, stateKey, ...place };
      } catch (error) {
        if (lostViewAccess.has(knownError(error).code)) recentViews.delete(key);
        throw error;
      }
    }
    const place = await loadTaskPlace(stateKey);
    const previous = await read().catch(error => {
      if (lostViewAccess.has(knownError(error).code)) recentViews.delete(key);
      throw error;
    });
    if (!previous && (input.readExisting || input.refresh)) {
      recentViews.delete(key);
      throw new ViewTransportError('not_found');
    }
    let result = previous;
    if (input.refresh || !previous) {
      if (previous && previous.view.canEdit !== true) throw new ViewTransportError('permission_denied');
      const name = z.string().trim().min(1).max(300).safeParse(profile?.displayName);
      if (!name.success) throw new ViewContextError('tasks_profile_required', 'Не удалось узнать имя ответственного из профиля выбранной компании. Проверь профиль и повтори.');
      const { document } = await collectCurrentTasks({ root: page.root, workspaceKey: page.workspaceKey, viewer: name.data,
        viewerProfilePath: profile?.profilePath, filter: 'me', signal: active }).catch(() => {
        active.throwIfAborted();
        throw new ViewContextError('tasks_scan_failed', 'Не удалось собрать задачи. Проверь рабочую папку и профиль ответственного.');
      });
      await call(previous ? 'view_update' : 'view_create', { id, requestId: randomUUID(),
        document,
        ...(previous ? { expectedRevision: previous.revision } : {}) });
      result = await read();
    }
    if (!result?.view.document.blocks.length) throw new ViewTransportError('not_found');
    const browserUrl = result.browserUrl?.startsWith('https://') ? result.browserUrl : null;
    checkEpoch();
    rememberResume(key, { view: result.view, cursor: result.cursor }, browserUrl, previousCache?.snapshot, page);
    return { view: result.view, taskSource, browserUrl, stateKey, ...place };
  }
  async function sourceRelation(live: Live, viewId: string, overview: {sourceId?: string; sourceHash: string}, currentId: string) {
    if (overview.sourceId) return overview.sourceId === currentId ? 'same' : 'different';
    const stored = overviewSourceSchema.safeParse(await bb.storage.kv.get(`screen:overview:${live.context.company_id}:${viewId}`));
    if (!stored.success || stored.data.hash !== overview.sourceHash) return 'unknown';
    return stored.data.root === live.realRoot ? 'same' : 'different';
  }
  async function verifyOverviewSource(snapshot: Snapshot, live: Awaited<ReturnType<typeof native.resolve>>, viewId: string, active: AbortSignal) {
    const blocks = snapshot.view.document.blocks;
    const config = blocks.length === 1 && blocks[0].type === 'scaffold' && blocks[0].config.schemaVersion === 2 ? blocks[0].config : null;
    if (!config?.overview) return undefined;
    const source = overviewSourceSchema.safeParse(
      await bb.storage.kv.get(`screen:overview:${live.context.company_id}:${viewId}`));
    if (!source.success || source.data.root !== live.realRoot || source.data.hash !== config.overview.sourceHash)
      return 'unverified' as const;
    if (config.overview.sourceId && config.overview.sourceId !== await currentRootId(live)) return 'unverified' as const;
    const current = await importScaffold(live.realRoot, { companyName: config.companyName,
      limits: { maxDepth: config.overview.maxDepth }, expandedPaths: source.data.expandedPaths, allowDepthBoundary: true, signal: active });
    return current.snapshot.hash === source.data.hash ? 'matches' as const : 'changed' as const;
  }
  async function bind(threadId: string, viewId: string, active = requestSignal(), companyId?: string, restoreCompanyName?: string) {
    const live = await native.resolve(threadId, active, companyId);
    const port = createViewBackend({ binding: { ...live.context, view_id: viewId },
      readTrustedContext: async signal => { const checked = await native.resolve(threadId, signal);
        if (checked.epoch !== live.epoch || checked.realRoot !== live.realRoot) throw new ViewTransportError('context_changed');
        return checked.context; },
      callMcp: (request, call) => options.account.callMcpForContext(request, { ...call.expectedContext, epoch: live.epoch }, call.signal) });
    try {
      let snapshot = await port.get(active); // Shared /mcp must authorize the actual company and view first.
      // A requested constructor may have been explicitly cleared. Restore only
      // that empty view for its owner, preserving its ID and CAS boundary.
      if (restoreCompanyName && snapshot.view.canEdit === true && snapshot.view.document.blocks.length === 0) {
        if (await hasExistingContent(live.realRoot)) {
          await saveOverview(threadId, { viewId, companyId: live.context.company_id,
            requestId: randomUUID(), companyName: restoreCompanyName, expectedRevision: snapshot.view.revision }, active);
        } else {
          await remote(live, 'view_update', { id: viewId, requestId: randomUUID(),
            expectedRevision: snapshot.view.revision, document: spaceSetupDocument(restoreCompanyName) }, active);
        }
        snapshot = await port.get(active);
      }
      const source = await verifyOverviewSource(snapshot, live, viewId, active);
      const block = snapshot.view.document.blocks[0];
      const taskWorkspaceKey = block?.type === 'current-tasks' && block.data.workspaceKey === await currentRootId(live)
        ? block.data.workspaceKey : undefined;
      const capturedAt = block?.type === 'scaffold' && block.config.schemaVersion === 2 ? block.config.overview?.capturedAt ?? null : null;
      const refreshSuggested = source !== undefined && (source !== 'matches' || !capturedAt || Date.now() - Date.parse(capturedAt) > 24 * 60 * 60 * 1000);
      if (JSON.stringify(await native.resolve(threadId, active)) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
      await bb.storage.kv.set(bindingKey(threadId), { schema: 1, view_id: viewId, context: live.context, real_root: live.realRoot,
        ...(taskWorkspaceKey ? { taskWorkspaceKey } : {}) });
      if (JSON.stringify(await native.resolve(threadId, active)) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
      bb.realtime.publish('view-changed', { threadId, viewId });
      const opened = await present(threadId, active);
      return { viewId, revision: snapshot.view.revision, cursor: snapshot.cursor,
        ...(source !== undefined ? { source, capturedAt, refreshSuggested } : {}),
        presentation: opened ? 'tab-opened' as const : 'not-opened' as const,
        message: opened ? 'BB открыл вкладку представления.'
          : 'Представление подготовлено, но открытие вкладки BB не подтверждено. Не утверждай, что пользователь её видит.' };
    } finally { port.dispose(); }
  }
  async function openView(threadId: string, viewId: string, companyId: string | undefined, create: { requestId: string; companyName: string; onlyIfEmpty?: boolean; sourceId?: string } | undefined, active: AbortSignal) {
    const live = await native.resolve(threadId, active, companyId);
    const result = await options.account.callMcpForContext({ name: 'view_open', arguments: {
      id: viewId, preset: 'space-setup', company_id: live.context.company_id, ...(create ? { create } : {}),
    } }, { ...live.context, epoch: live.epoch }, active);
    const parsed = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }).passthrough().parse(result);
    if (parsed.isError) {
      const reason = z.object({ reason: z.string() }).safeParse(parsed.structuredContent);
      throw new ViewTransportError(reason.success ? reason.data.reason : 'mcp_error');
    }
    const after = await native.resolve(threadId, active);
    if (JSON.stringify(after) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
    return bind(threadId, viewId, active);
  }
  async function remote(live: Awaited<ReturnType<typeof native.resolve>>, name: string, args: Record<string, unknown>, active: AbortSignal) {
    const scoped = name === 'view_task_selection' && options.account.callScopedView;
    const fence = async () => {
      if (scoped) { await native.checkPinned(live, active); return; }
      if (JSON.stringify(await native.resolve(live.context.thread_id, active)) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
    };
    await fence();
    const request = { name, arguments: { ...args, company_id: live.context.company_id } };
    const expected = { ...live.context, epoch: live.epoch };
    const raw = scoped
      ? await options.account.callScopedView!(request, expected, active)
      : await options.account.callMcpForContext(request, expected, active);
    const envelope = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }).passthrough().parse(raw);
    if (envelope.isError) { const reason = z.object({ reason: z.string() }).safeParse(envelope.structuredContent); throw new ViewTransportError(reason.success ? reason.data.reason : 'mcp_error'); }
    await fence();
    return envelope.structuredContent;
  }
  async function prepareTree(live: Awaited<ReturnType<typeof native.resolve>>, input: OverviewInput & {companyName:string; previousConfig?: Parameters<typeof importScaffold>[1]['previousConfig']}, active: AbortSignal) {
    const imported = await importScaffold(live.realRoot, {companyName:input.companyName,roles:input.roles,previousConfig:input.previousConfig,
      expandedPaths:input.expandedPaths,limits:{maxDepth:1},allowDepthBoundary:true,signal:active});
    await verifyScaffoldSnapshot(live.realRoot,imported.snapshot,active);
    if(input.expectedSourceHash && imported.snapshot.hash!==input.expectedSourceHash)
      throw new ViewContextError('snapshot_changed','Папка изменилась после проверки агентом. Перечитай дерево перед показом.');
    const sourceId = rootId(live, imported.snapshot.root.device, imported.snapshot.root.inode);
    if (input.previousConfig?.overview?.sourceId && input.previousConfig.overview.sourceId !== sourceId)
      throw new ViewContextError('overview_source_mismatch', 'Обзор относится к другой папке.');
    imported.scaffoldConfig.overview!.sourceId = sourceId;
    imported.scaffoldConfig.overview!.capturedAt=new Date().toISOString();
    return imported;
  }
  async function saveOverview(threadId: string, input: OverviewInput & { viewId: string; companyId?: string; requestId: string; companyName?: string; expectedRevision?: number; onlyIfEmpty?: boolean; revealNodeId?: string }, active: AbortSignal) {
    const live = await native.resolve(threadId, active, input.companyId);
    const previous = input.expectedRevision === undefined ? undefined : viewSnapshotSchema.parse(await remote(live, 'view_get', {id: input.viewId}, active)).view;
    if (previous && previous.revision !== input.expectedRevision) throw new ViewTransportError('revision_conflict');
    const oldBlock = previous?.document.blocks[0];
    if (previous && previous.document.blocks.length > 0 && (previous.document.blocks.length !== 1 || oldBlock?.type !== 'scaffold')) throw new ViewContextError('wrong_view_kind', 'Обновлять из папки можно только конструктор каркаса.');
    const previousConfig = oldBlock?.type === 'scaffold' && oldBlock.config.schemaVersion === 2 ? oldBlock.config : undefined;
    if (previousConfig?.overview && await sourceRelation(live, input.viewId, previousConfig.overview, await currentRootId(live)) !== 'same')
      throw new ViewContextError('overview_source_mismatch', 'Источник сохранённого обзора не совпадает с выбранной папкой или неизвестен.');
    const companyName = input.companyName ?? previousConfig?.companyName;
    if (!companyName) throw new ViewContextError('wrong_view_kind', 'Этот экран не является конструктором каркаса.');
    const imported = await prepareTree(live,{...input,companyName,previousConfig},active);
    if (input.revealNodeId && previousConfig) {
      // The new read must not bless stale branches preserved from the old tree.
      if (await verifyOverviewSource({view:previous!,cursor:previous!.revision},live,input.viewId,active) !== 'matches')
        throw new ViewContextError('snapshot_changed','Папка изменилась во время чтения ветки. Обнови каркас с сохранением пожеланий.');
      await verifyScaffoldSnapshot(live.realRoot,imported.snapshot,active);
      const revealed = imported.scaffoldConfig.tree.find(node => node.id === input.revealNodeId);
      if (!revealed || revealed.type !== 'folder') throw new ViewTransportError('invalid_arguments');
      const nodes = new Map(imported.scaffoldConfig.tree.map(node => [node.id,node]));
      const parts: string[] = []; let cursor = revealed;
      while(cursor.parentId) {parts.unshift(cursor.name);cursor=nodes.get(cursor.parentId)!;}
      const boundary = imported.snapshot.entries.find(entry => entry.path === parts.join('/'));
      if(boundary?.kind !== 'directory' || boundary.opaqueReason !== null) throw new ViewTransportError('invalid_arguments');
      // Only replace the formerly opaque branch. Saved edits elsewhere remain intact.
      const below = (tree: typeof previousConfig.tree) => {
        const ids = new Set([input.revealNodeId!]); let changed = true;
        while (changed) { changed = false; for (const node of tree) if (node.parentId && ids.has(node.parentId) && !ids.has(node.id)) {ids.add(node.id); changed = true;} }
        return ids;
      };
      const oldIds = below(previousConfig.tree), newIds = below(imported.scaffoldConfig.tree);
      imported.scaffoldConfig = scaffoldConfigSchema.parse({...imported.scaffoldConfig,
        tree: [...previousConfig.tree.filter(node => !oldIds.has(node.id)), ...imported.scaffoldConfig.tree.filter(node => newIds.has(node.id))]}) as typeof imported.scaffoldConfig;
    }
    const document = { schemaVersion: 1, title: previous?.document.title ?? 'Существующее пространство — обзор',
      description: 'Ограниченный снимок папки. Нераскрытые ветки сохранены; файлы пространства не изменяются.', layout: 'stack',
      blocks: [{ id: oldBlock?.id ?? 'space-setup', type: 'scaffold', version: 1, title: 'Фактические папки и файлы', config: imported.scaffoldConfig }] };
    await remote(live, previous ? 'view_update' : 'view_create', { id: input.viewId, requestId: input.requestId, document,
      ...(previous ? { expectedRevision: input.expectedRevision, refreshOverview: true } : input.onlyIfEmpty ? { onlyIfEmpty: true } : {}) }, active);
    await bb.storage.kv.set(`screen:overview:${live.context.company_id}:${input.viewId}`, {schema: 1, root: live.realRoot, hash: imported.snapshot.hash,
      ...(input.expandedPaths?.length ? {expandedPaths: input.expandedPaths} : {})});
    bb.realtime.publish('view-changed', {threadId, viewId: input.viewId});
    return { imported, live };
  }
  async function hasExistingContent(root: string): Promise<boolean> {
    assertImportRoot(root);
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name !== '.svaib' || !entry.isDirectory() || entry.isSymbolicLink()) return true;
      const metadata = await readdir(`${root}/.svaib`, { withFileTypes: true });
      if (metadata.some(item => item.name !== 'platform.json' || !item.isFile() || item.isSymbolicLink())) return true;
    }
    return false;
  }
  const openCompany = (input: OverviewInput & { threadId: string; companyId: string; companyName: string; viewId?: string; expectedRevision?:number }, signal?: AbortSignal) => respond(async () => {
      const active = requestSignal(signal);
      const live = await native.resolve(input.threadId, active, input.companyId);
      async function remote(name: string, args: Record<string, unknown>) {
        const raw = await options.account.callMcpForContext({ name, arguments: { ...args, company_id: live.context.company_id } }, { ...live.context, epoch: live.epoch }, active);
        const envelope = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }).passthrough().parse(raw);
        if (envelope.isError) { const reason = z.object({ reason: z.string() }).safeParse(envelope.structuredContent); throw new ViewTransportError(reason.success ? reason.data.reason : 'mcp_error'); }
        if (JSON.stringify(await native.resolve(input.threadId, active)) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
        return envelope.structuredContent;
      }
      async function reopen(viewId:string) {
        if(input.expectedSourceHash) {
          if(input.expectedRevision===undefined)throw new ViewContextError('view_discovery_changed','Найден сохранённый View. Прочитай его пожелания и ревизию перед обновлением.');
          await saveOverview(input.threadId,{...input,viewId,requestId:randomUUID()},active);
        }
        return bind(input.threadId,viewId,active,input.companyId,input.companyName);
      }
      const discoverySchema = z.object({ complete: z.boolean(), views: z.array(z.object({ id: idSchema, title: z.string().min(1).max(2000), updatedAt: z.string().max(100), kind: z.enum(['overview', 'scaffold']) }).strict()).max(100) }).strict();
      async function choose(allowCreate: boolean): Promise<Awaited<ReturnType<typeof openView>> | { choices: z.infer<typeof discoverySchema>['views'] }> {
        const found = discoverySchema.parse(await remote('view_get', { discover: true, component: 'scaffold' }));
        if (!found.complete) throw new ViewContextError('view_discovery_incomplete', 'Список конструкторов получен не полностью; создание и автоматический выбор остановлены.');
        if (input.viewId) {
          if (!found.views.some(item => item.id === input.viewId)) throw new ViewContextError('view_choice_stale', 'Выбранный конструктор больше не доступен. Обнови список.');
          return reopen(input.viewId);
        }
        const sourceId = await currentRootId(live);
        const choices = [];
        for (const item of found.views) {
          if (item.kind === 'overview') {
            const snapshot = viewSnapshotSchema.parse(await remote('view_get', {id: item.id}));
            const block = snapshot.view.document.blocks[0];
            if (block?.type === 'scaffold' && block.config.overview &&
              await sourceRelation(live, item.id, block.config.overview, sourceId) === 'different') continue;
          }
          choices.push(item);
        }
        if (choices.length === 1) return reopen(choices[0].id);
        if (choices.length > 1) return { choices };
        if (!allowCreate) throw new ViewContextError('view_discovery_changed', 'Список конструкторов изменился. Повтори открытие.');
        const existing = await hasExistingContent(live.realRoot);
        if (JSON.stringify(await native.resolve(input.threadId, active)) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
        const viewId = 'scaffold-' + randomUUID();
        try {
          if (existing) {
            await saveOverview(input.threadId, { viewId, companyId: input.companyId,
              requestId: randomUUID(), companyName: input.companyName, onlyIfEmpty: true,
              roles:input.roles,expandedPaths:input.expandedPaths,expectedSourceHash:input.expectedSourceHash }, active);
            return bind(input.threadId, viewId, active, input.companyId);
          }
          if(input.expectedSourceHash)throw new ViewContextError('snapshot_changed','Папка изменилась после проверки агентом. Подготовь дерево заново.');
          return await openView(input.threadId, viewId, input.companyId,
            { requestId: randomUUID(), companyName: input.companyName, onlyIfEmpty: true, ...(found.views.length ? {sourceId} : {}) }, active);
        }
        catch (error) {
          if (error instanceof ViewTransportError && ['view_discovery_changed', 'already_exists'].includes(error.code)) return choose(false);
          throw error;
        }
      }
      return choose(true);
  });
  bb.rpc.register(viewRpcContract, {
    'view.workspaceScaffold': input => respond(() => workspaceScaffold(input)),
    'view.workspaceTasks': input => respond(() => workspaceTasks(input)),
    'view.workspaceTaskLink': input => respond(async () => {
      pruneResumeCache();
      const { page,call } = await workspaceAccess(input, recentWorkspace(input)?.[1].workspace, 'tasks');
      const id = currentTasksId(page.workspaceKey, input.accountId);
      const result = resultSchema.parse(await call('view_result', { id }));
      if (result.id !== id || result.companyId !== page.member.company_id) throw new ViewTransportError('context_changed');
      return result.browserUrl?.startsWith('https://') ? result.browserUrl : null;
    }),
    'view.workspaceTaskPlace': input => respond(async () => {
      pruneResumeCache();
      const { page,checkLocal } = await workspaceAccess(input, recentWorkspace(input)?.[1].workspace, 'tasks');
      await checkLocal();
      const stateKey = viewStateKey(page.member, currentTasksId(page.workspaceKey, input.accountId));
      await bb.storage.kv.set('view:task-place:' + stateKey, input.place);
      return null;
    }),
    'view.workspaceTaskEvents': input => respond(async () => {
      pruneResumeCache();
      const warm = recentWorkspace(input);
      const {page,call,checkEpoch} = await workspaceAccess(input, warm?.[1].workspace, 'tasks');
      const id = currentTasksId(page.workspaceKey, input.accountId);
      const key = resumeKey(page.member.epoch, viewStateKey(page.member, id));
      try {
        const reads = createViewReads({ id, call: (name, args) => call(name, { ...args, id }) });
        const events = await reads.events({ after: input.after, timeoutMs: input.timeoutMs });
        checkEpoch();
        if (events.view) {
          const block = events.view.document.blocks[0];
          if (events.view.id !== id || events.cursor !== events.view.revision) throw new ViewTransportError('invalid_response');
          if (block?.type !== 'current-tasks' || block.data.workspaceKey !== page.workspaceKey) throw new ViewTransportError('not_found');
          advanceCachedView(key, { view: events.view, cursor: events.cursor });
        }
        return events;
      } catch (error) {
        if (lostViewAccess.has(knownError(error).code)) recentViews.delete(key);
        throw error;
      }
    }),
    'view.workspaceTaskSelect': input => respond(async () => {
      pruneResumeCache();
      const { page,call } = await workspaceAccess(input, recentWorkspace(input)?.[1].workspace, 'tasks');
      const id = currentTasksId(page.workspaceKey, input.accountId);
      if (input.mutation.id !== id) throw new ViewTransportError('invalid_arguments');
      const receipt = viewMutationSchema.parse(await call('view_task_select', input.mutation));
      const key = resumeKey(page.member.epoch, viewStateKey(page.member, id));
      const view = materializeTaskSelection(recentViews.get(key)?.snapshot.view, input.mutation, receipt);
      if (view) advanceCachedView(key, { view, cursor: view.revision });
      return receipt;
    }),
    'view.openCompany': input => openCompany(input),
    'view.binding': input => respond(async () => {
      const active = requestSignal();
      const parsed = await readBinding(input.threadId);
      if (!parsed) return { viewId: null };
      if (!parsed.success) throw new ViewTransportError('invalid_binding');
      // Binding is an identity reference. The surface must make its own live authorized read before showing data.
      const port = await backend(input.threadId, parsed.data.view_id, active);
      port.dispose();
      const key = parsed.data.taskWorkspaceKey;
      const live = key ? await native.resolve(input.threadId, active) : undefined;
      const sameRoot = live && key === await currentRootId(live);
      return { viewId: parsed.data.view_id, ...(sameRoot ? { taskSource: { environmentId: live.context.environment_id, workspaceKey: key } } : {}) };
    }),
    'view.resume': ({ threadId, reopen }) => respond(() => resumeThreadView(threadId, requestSignal(), reopen)),
    'view.scaffoldDraft': input => respond(() => useBackend(input, (port, signal, key, stateKey) => withDraft(stateKey, async () => {
      const snapshot = await port.get(signal, recentViews.get(key)?.snapshot);
      if (!snapshot.view.canEdit || snapshot.view.document.blocks[0]?.type !== 'scaffold')
        throw new ViewTransportError('permission_denied');
      const saved = storedDraftSchema.safeParse(await bb.storage.kv.get(draftKey(stateKey)));
      const version = saved.success ? saved.data.token : null;
      if (input.expected !== version) throw new ViewContextError('draft_conflict', 'В другом окне сохранили другой черновик.');
      const token = input.value ? randomUUID() : null;
      if (input.value) {
        if (input.value.revision > snapshot.view.revision) throw new ViewTransportError('revision_conflict');
        await bb.storage.kv.set(draftKey(stateKey), { ...input.value, token });
      } else await bb.storage.kv.delete(draftKey(stateKey));
      return { token };
    }))),
    'view.captureTaskCommand': input => respond(async () => {
      const active = requestSignal();
      const live = await native.resolve(input.threadId, active);
      const key = await currentRootId(live);
      const binding = await readBinding(input.threadId);
      if (binding?.data?.taskWorkspaceKey !== key) throw new ViewTransportError('context_changed');
      const port = await backend(input.threadId, input.viewId, active, live);
      port.dispose();
      const choice = markedResult.parse(await remote(live, 'view_task_selection', { id: input.viewId }, active));
      return storeTaskCommand(choice, input.versions, { stateKey: viewStateKey(live.context, input.viewId),
        workspaceKey: key, viewId: input.viewId }, commandPrefix(input.threadId), async () => {
        active.throwIfAborted();
        const checked = await readBinding(input.threadId);
        if (!checked?.success || JSON.stringify(checked.data) !== JSON.stringify(binding?.data) || key !== await currentRootId(live) ||
          live.epoch !== options.account.epoch()) throw new ViewTransportError('context_changed');
      });
    }),
    'view.captureWorkspaceTaskCommand': input => respond(async () => {
      pruneResumeCache();
      const { page, call, checkLocal } = await workspaceAccess(input, recentWorkspace(input)?.[1].workspace, 'tasks');
      const viewId = currentTasksId(page.workspaceKey, input.accountId);
      if (input.viewId !== viewId) throw new ViewTransportError('context_changed');
      const choice = markedResult.parse(await call('view_task_selection', { id: viewId }));
      const receipt = await storeTaskCommand(choice, input.versions, { stateKey: viewStateKey(page.member, viewId),
        workspaceKey: page.workspaceKey, viewId }, launchPrefix, checkLocal);
      return { ...receipt, companyId: page.member.company_id, projectId: page.projectId, environmentId: page.environmentId };
    }),
    'view.taskPlace': input => respond(() => useBackend(input, async (_port, _signal, _key, stateKey) => {
      await bb.storage.kv.set('view:task-place:' + stateKey, input.place);
      return null;
    })),
    'view.get': input => respond(() => useBackend(input, async (port, signal, key) => {
      const snapshot = await port.get(signal);
      advanceCachedView(key, snapshot);
      return snapshot;
    })),
    'view.expand': input => respond(async () => {
      const active = requestSignal();
      const snapshot = await useBackend(input, port => port.get(active), active);
      if (snapshot.view.canEdit !== true) throw new ViewTransportError('permission_denied');
      if (snapshot.view.revision !== input.expectedRevision) throw new ViewTransportError('revision_conflict');
      const block = snapshot.view.document.blocks[0];
      if (snapshot.view.document.blocks.length !== 1 || block?.type !== 'scaffold' || block.config.schemaVersion !== 2 || !block.config.overview)
        throw new ViewTransportError('invalid_arguments');
      const nodes = new Map(block.config.tree.map(node => [node.id, node]));
      const target = nodes.get(input.nodeId);
      if (!target || target.type !== 'folder' || !target.note.startsWith('Не загружено.')) throw new ViewTransportError('invalid_arguments');
      const parts: string[] = []; let cursor = target;
      while (cursor.parentId) {parts.unshift(cursor.name); cursor = nodes.get(cursor.parentId)!;}
      const live = await native.resolve(input.threadId, active);
      if (await verifyOverviewSource(snapshot, live, input.viewId, active) !== 'matches')
        throw new ViewContextError('snapshot_changed', 'Папка изменилась. Попроси агента обновить каркас с сохранением пожеланий.');
      const source = overviewSourceSchema.parse(await bb.storage.kv.get(`screen:overview:${live.context.company_id}:${input.viewId}`));
      const expandedPaths = [...new Set([...(source.expandedPaths ?? []), parts.join('/')])];
      expandedPathsSchema.parse(expandedPaths);
      await saveOverview(input.threadId, {viewId: input.viewId, requestId: input.requestId,
        expectedRevision: input.expectedRevision, expandedPaths, revealNodeId: input.nodeId}, active);
      return {view: (await useBackend(input, port => port.get(active), active)).view};
    }),
    'view.submit': input => respond(() => useBackend(input, async (port, signal, key) =>
      rememberMutation(key, input.mutation, await port.submit(input.mutation, signal)))),
    'view.taskSelect': input => respond(() => useBackend(input, async (port, signal, key) => {
      const receipt = await port.selectTasks!(input.mutation, signal);
      const view = materializeTaskSelection(recentViews.get(key)?.snapshot.view, input.mutation, receipt);
      if (view) advanceCachedView(key, { view, cursor: view.revision });
      return receipt;
    }, requestSignal(), true)),
    'view.update': input => respond(() => useBackend(input, async (port, signal, key) =>
      rememberMutation(key, input.mutation, await port.update(input.mutation, signal)))),
    'view.confirm': input => respond(() => useBackend(input, async (port, signal, key) =>
      rememberMutation(key, input.mutation, await port.confirmScaffold(input.mutation, signal)))),
    'view.events': input => respond(async () => {
      prune(); const key = pollKey(input);
      if (canceled.has(key)) throw new ViewTransportError('aborted');
      if (polls.has(key) || polls.size >= 128) throw new ViewTransportError('poll_conflict');
      const controller = new AbortController(); polls.set(key, controller);
      const signal = requestSignal(controller.signal);
      try { return await useBackend(input, async (port, active, key) => {
        const page = await port.events({ after: input.after, timeoutMs: input.timeoutMs }, active);
        if (page.view) advanceCachedView(key, { view: page.view, cursor: page.cursor });
        return page;
      }, signal, true); }
      finally { polls.delete(key); }
    }),
    'view.cancel': input => {
      prune(); const key = pollKey(input); polls.get(key)?.abort();
      if (canceled.size >= 256) canceled.delete(canceled.keys().next().value!);
      canceled.set(key, Date.now() + 60000); return null;
    },
    'view.presentation': ({ threadId }) => ({ requestId: presentations.get(threadId)?.requestId ?? null }),
    'view.presented': ({ threadId, requestId, opened }) => {
      const current = presentations.get(threadId);
      if (current?.requestId === requestId) current.finish(opened);
      return null;
    },
  });
  bb.agents.registerTool({ name: BIND_TOOL, description: 'Показать в BB существующий серверный View по его viewId.',
    parameters: selectionSchema, execute: async ({ viewId, companyId }, ctx) =>
      JSON.stringify(await respond(() => bind(ctx.threadId, viewId, requestSignal(ctx.signal), companyId))) });
  bb.agents.registerTool({ name: TASK_COMMAND_TOOL,
    description: 'Прочитать неизменяемый выбор задач, приложенный к текущему сообщению в BB. Передай receiptId именно из этого сообщения. Если результат недоступен, уточни задачи у человека, не подставляй текущие галочки. Сверь записи с исходными файлами, до изменения получи необходимые согласия, затем обнови представление.',
    parameters: z.object({ receiptId: z.string().uuid() }).strict(),
    execute: async ({ receiptId }, ctx) => JSON.stringify(await respond(async () => {
      const active = requestSignal(ctx.signal), live = await native.resolve(ctx.threadId, active);
      let prefix = commandPrefix(ctx.threadId) + receiptId;
      let receipt = commandReceipt.safeParse(await bb.storage.kv.get(prefix));
      const missing = () => new ViewContextError('task_command_unavailable', 'Выбор для этого сообщения недоступен. Уточни задачи у человека.');
      if (!receipt.success) {
        const metadata = viewTaskLaunchSchema
          .safeParse(await bb.sdk.threads.getPluginMetadata({ threadId: ctx.threadId }).catch(() => null));
        if (!metadata.success || metadata.data.taskCommandReceipt !== receiptId ||
          metadata.data.workspaceCompanyId !== live.context.company_id) throw missing();
        prefix = launchPrefix + receiptId;
        receipt = commandReceipt.safeParse(await bb.storage.kv.get(prefix));
      }
      if (!receipt.success || receipt.data.stateKey !== viewStateKey(live.context, receipt.data.viewId) ||
        receipt.data.workspaceKey !== await currentRootId(live)) throw missing();
      const { viewId, snapshotRevision, selectionRevision, parts } = receipt.data;
      // Verify current access, but never use the current selection as the target of an old command.
      const access = z.object({ id: idSchema, canEdit: z.literal(true), workspaceKey: taskSourceContext.shape.workspaceKey }).safeParse(
        await remote(live, 'view_task_selection', { id: viewId }, active));
      if (!access.success || access.data.id !== viewId || access.data.workspaceKey !== receipt.data.workspaceKey) throw missing();
      const tasks = await Promise.all(Array.from({ length: parts }, async (_, i) =>
        z.array(taskReference).min(1).max(16).safeParse(await bb.storage.kv.get(prefix + ':' + i))));
      if (tasks.some(part => !part.success) || receipt.data.workspaceKey !== await currentRootId(live)) throw missing();
      const who = z.object({ display_name: z.string(), workspace: z.object({ profile_path: z.string().nullable().optional() }).nullable().optional() })
        .parse(await remote(live, 'whoami', {}, active));
      const latest = await collectCurrentTasks({ root: live.realRoot, signal: active, viewer: who.display_name,
        viewerProfilePath: who.workspace?.profile_path ?? undefined });
      if (JSON.stringify(await native.resolve(ctx.threadId, active)) !== JSON.stringify(live) ||
        receipt.data.workspaceKey !== await currentRootId(live)) throw missing();
      const verified = [], skipped = [];
      for (const task of tasks.flatMap(part => part.success ? part.data : [])) {
        const evidence = task.evidence;
        if (evidence.originalMatches !== 1) {
          skipped.push({ id: task.id, title: task.title, source: task.source, reason: 'ambiguous_at_send' });
          continue;
        }
        const matches = latest.data.items.filter(item => item.source.path === task.source.path && item.title === task.title &&
          (!evidence.fingerprint || evidence.fingerprint === item.sourceFingerprint) &&
          JSON.stringify([...item.ownerIds].sort()) === JSON.stringify(evidence.owners) &&
          JSON.stringify(item.groups.map(group => group.id)) === JSON.stringify(evidence.groups) &&
          !!item.ownerUnknown === evidence.ownerUnknown && (item.status ?? 'open') === evidence.status &&
          JSON.stringify(item.deadline ?? null) === JSON.stringify(evidence.deadline));
        if (matches.length === 1) verified.push({ ...task, currentSource: matches[0].source });
        else skipped.push({ id: task.id, title: task.title, source: task.source,
          reason: matches.length ? 'ambiguous' : 'missing_or_changed' });
      }
      return { viewId, snapshotRevision, selectionRevision, tasks: verified, skipped };
    })) });
  bb.agents.registerTool({ name: TASKS_TOOL,
    description: '«Покажи мои/все задачи/задачи другого человека». Собирает открытые задачи из _делаем.md выбранной папки. Сначала вызови без publish, сверяй охват и выборку; затем повтори параметры с publish из ответа и новым requestId для сохранения личного View и открытия вкладки. Файлы не меняются.',
    parameters: selectionSchema.pick({ companyId: true }).extend({
      filter: z.enum(['all', 'me', 'person']).default('all').describe('me — мои, person — другой ответственный, all — все доступные задачи'),
      person: z.string().trim().min(1).max(300).optional(),
      people: z.array(z.object({ name: z.string().trim().min(1).max(300), aliases: z.array(z.string().trim().min(1).max(300)).max(20).optional() }).strict()).max(200).optional()
        .describe('Только проверенные имена ответственных и варианты написания из профилей или _делаем.md. Нужны для нестандартных подписей.'),
      grouped: z.boolean().default(true), deduplicate: z.boolean().default(true),
      githubBlobBase: z.string().regex(/^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\/blob\/[A-Za-z0-9_./%-]+$/).optional()
        .describe('Только проверенная основа ссылки GitHub (. . . /blob/ветка или SHA); пропусти, если локальная строка не соответствует этому источнику.'),
      publish: z.object({ sourceHash: sourceHashSchema, capturedAt: z.iso.datetime(), requestId: z.string().regex(/^[a-zA-Z0-9-]{1,100}$/) }).strict().optional(),
    }).strict(), execute: async (input, ctx) => JSON.stringify(await respond(async () => {
      const active = requestSignal(ctx.signal);
      const live = await native.resolve(ctx.threadId, active, input.companyId);
      if (input.filter === 'person' && !input.person) throw new ViewContextError('invalid_arguments', 'Укажи имя ответственного.');
      const who = z.object({ subject_id: z.string(), account_id: z.string(), company_id: z.string(), display_name: z.string().trim().min(1).max(300),
        workspace: z.object({ profile_path: z.string().nullable().optional() }).nullable().optional() })
        .parse(await remote(live, 'whoami', {}, active));
      if (who.subject_id !== live.context.subject_id || who.account_id !== live.context.account_id || who.company_id !== live.context.company_id)
        throw new ViewTransportError('context_changed');
      const workspaceKey = await currentRootId(live);
      const collected = await collectCurrentTasks({ root: live.realRoot, signal: active, workspaceKey,
        viewer: who.display_name, viewerProfilePath: who.workspace?.profile_path ?? undefined,
        people: input.people, filter: input.filter === 'all' ? undefined : input.filter === 'me' ? 'me' : input.person,
        grouped: input.grouped, deduplicate: input.deduplicate, capturedAt: input.publish?.capturedAt, githubBlobBase: input.githubBlobBase })
        .catch(error => { active.throwIfAborted(); throw new ViewContextError('tasks_scan_failed', error instanceof z.ZodError ? 'Данные задач не уместились в контракт или содержат неподдерживаемый путь.' : 'Не удалось собрать задачи или однозначно определить ответственного. Проверь выбранную папку, размер снимка и имя.'); });
      if (await currentRootId(live) !== workspaceKey || JSON.stringify(await native.resolve(ctx.threadId, active)) !== JSON.stringify(live))
        throw new ViewTransportError('context_changed');
      const { document, data, sourceHash } = collected;
      const selected = data.initialOwnerId ? data.items.filter(item => item.ownerIds.includes(data.initialOwnerId!)) : data.items;
      const summary = { coverage: data.coverage, total: data.items.length, selected: selected.length, capturedAt: data.capturedAt, sourceHash };
      if (!input.publish) return { ...summary, sample: selected.slice(0, 5).map(({ title, source: { path, line } }) => ({ title, path, line })) };
      if (input.publish.sourceHash !== sourceHash) throw new ViewContextError('snapshot_changed', 'Снимок изменился после проверки. Пересобери его перед открытием.');
      const viewId = currentTasksId(workspaceKey, live.context.account_id);
      const previous = await remote(live, 'view_get', { id: viewId, includeTaskSelection: true }, active).then(raw => viewSnapshotSchema.parse(raw).view, error => {
        if (error instanceof ViewTransportError && error.code === 'not_found') return undefined;
        throw error;
      });
      const block = previous?.document.blocks[0];
      if (previous && (previous.canEdit !== true || (previous.document.blocks.length !== 0 && (block?.type !== 'current-tasks' || block.data.workspaceKey !== workspaceKey))))
        throw new ViewContextError('wrong_view_kind', 'Прежнее представление не соответствует выбранному источнику текущих задач.');
      if (!previous || JSON.stringify(previous.document) !== JSON.stringify(document))
        await remote(live, previous ? 'view_update' : 'view_create', { id: viewId, requestId: input.publish.requestId,
          document,
          ...(previous ? { expectedRevision: previous.revision } : {}) }, active);
      const opened = await bind(ctx.threadId, viewId, active, input.companyId);
      const browserUrl = opened.presentation === 'not-opened'
        ? z.object({ browserUrl: z.string().url().nullable() }).parse(await remote(live, 'view_result', { id: viewId }, active)).browserUrl : null;
      return { ...summary, ...opened, browserUrl };
    })) });
  bb.agents.registerTool({ name: PREPARE_TOOL, description: 'Локальный инструмент BB читает выбранную постоянную папку разговора. Возвращает дерево, границы и sourceHash для показа конструктора.',
    parameters: selectionSchema.partial({viewId:true}).extend({companyName:z.string().min(1).max(2000),roles:rolesSchema.optional(),expandedPaths:expandedPathsSchema.optional()}).strict(),
    execute: async ({viewId,companyId,companyName,roles,expandedPaths},ctx) => JSON.stringify(await respond(async () => {
      const active=requestSignal(ctx.signal),live=await native.resolve(ctx.threadId,active,companyId);
      if(!await hasExistingContent(live.realRoot))throw new ViewContextError('empty_space','Выбранная папка пустая. Обзор существующего пространства недоступен.');
      const previous=viewId ? viewSnapshotSchema.parse(await remote(live,'view_get',{id:viewId},active)).view : undefined;
      const block=previous?.document.blocks[0];
      const previousConfig=block?.type==='scaffold' && block.config.schemaVersion===2 ? block.config : undefined;
      if (viewId && previousConfig?.overview && await sourceRelation(live, viewId, previousConfig.overview, await currentRootId(live)) !== 'same')
        throw new ViewContextError('overview_source_mismatch', 'Источник прежних ролей не совпадает с выбранной папкой или неизвестен.');
      const imported=await prepareTree(live,{companyName,roles,expandedPaths,previousConfig},active);
      return {sourceHash:imported.snapshot.hash,config:imported.scaffoldConfig,
        ...(previous ? {viewId,expectedRevision:previous.revision} : {}),
        instruction:'Это черновик для проверки агентом. Проверь дерево осознанно до передачи в View; сам факт вызова инструмента проверкой не считается.'};
    })) });
  bb.agents.registerTool({ name: OPEN_TOOL, description: 'Открыть конструктор компании. Без viewId предлагает подходящие View. Для показа дерева передай параметры проверенного черновика и его sourceHash в expectedSourceHash, для сохранённого View — также expectedRevision.',
    parameters: selectionSchema.partial({ viewId: true }).extend({ companyName: z.string().min(1).max(2000).optional(), roles:rolesSchema.optional(),expandedPaths:expandedPathsSchema.optional(),expectedSourceHash:sourceHashSchema.optional(),expectedRevision:z.number().int().positive().optional(), create: z.object({ requestId: z.string().regex(/^[a-zA-Z0-9-]{1,100}$/), companyName: z.string().min(1).max(2000) }).strict().optional() }).strict(),
    execute: async ({ viewId, create, companyId, companyName,roles,expandedPaths,expectedSourceHash,expectedRevision }, ctx) => {
      if (viewId && (create || !companyName)) return JSON.stringify(await respond(() => openView(ctx.threadId, viewId, companyId, create, requestSignal(ctx.signal))));
      if (create) return JSON.stringify({ ok: false, error: { code: 'invalid_request', message: 'Для поиска по компании передай companyId без create; ID нового View определит система.' } });
      return JSON.stringify(await respond(async () => {
        const active = requestSignal(ctx.signal);
        const selected = companyId ?? (await native.resolve(ctx.threadId, active)).context.company_id;
        const result = await openCompany({ threadId: ctx.threadId, companyId: selected, companyName: companyName ?? selected, roles,expandedPaths,expectedSourceHash,expectedRevision,...(viewId ? { viewId } : {}) }, active);
        if (!result.ok) throw new ViewContextError(result.error.code, result.error.message);
        return result.value;
      }));
    } });
  bb.agents.registerTool({ name: EXISTING_TOOL, description: 'Показать снимок рабочей папки в View. Обновление по expectedRevision заменяет снимок и снимает подтверждение. Используй параметры и хеш проверенного черновика.',
    parameters: selectionSchema.extend({ expectedRevision: z.number().int().positive().optional(), expectedSourceHash:sourceHashSchema.optional(),requestId: z.string().regex(/^[a-zA-Z0-9-]{1,100}$/), companyName: z.string().min(1).max(100), expandedPaths: expandedPathsSchema.optional(),
      roles: rolesSchema.optional(),
    }).strict(),
    execute: async ({ viewId, companyId, requestId, companyName, roles, expectedRevision, expandedPaths,expectedSourceHash }, ctx) => JSON.stringify(await respond(async () => {
      const active = requestSignal(ctx.signal);
      const { imported } = await saveOverview(ctx.threadId, {viewId, companyId, requestId, companyName, roles, expectedRevision, expandedPaths,expectedSourceHash}, active);
      const opened = await bind(ctx.threadId, viewId, active);
      return { ...opened, coverage: 'limited-overview', hiddenBranches: imported.snapshot.ignoredRoots.length,
        warning: 'Это частичный обзор, а не план изменения файлов. Нераскрытые ветки сохранены; перед изменениями нужен полный разбор.' };
    })) });
  bb.agents.registerTool({ name: RESULT_TOOL, description: 'Прочитать состояние View, выбор и пожелания человека. Изменение файлов требует отдельного согласования.',
    parameters: z.object({ viewId: idSchema }).strict(), execute: async ({ viewId }, ctx) => JSON.stringify(await respond(async () => {
      const active = requestSignal(ctx.signal);
      const live = await native.resolve(ctx.threadId, active);
      const result = await options.account.callMcpForContext({ name: 'view_result', arguments: { id: viewId, company_id: live.context.company_id } }, { ...live.context, epoch: live.epoch }, active);
      const envelope = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }).passthrough().parse(result);
      if (envelope.isError) {
        const reason = z.object({ reason: z.string() }).safeParse(envelope.structuredContent);
        throw new ViewTransportError(reason.success ? reason.data.reason : 'mcp_error');
      }
      const parsed = resultSchema.safeParse(envelope.structuredContent);
      if (!parsed.success || parsed.data.id !== viewId || parsed.data.companyId !== live.context.company_id ||
        parsed.data.cursor !== parsed.data.revision || parsed.data.view.id !== viewId || parsed.data.view.revision !== parsed.data.revision ||
        JSON.stringify(parsed.data.submission) !== JSON.stringify(parsed.data.view.submission) ||
        (parsed.data.status === 'confirmed' ? parsed.data.confirmation?.revision !== parsed.data.revision : parsed.data.confirmation !== null))
        throw new ViewTransportError('invalid_response');
      const after = await native.resolve(ctx.threadId, active);
      if (JSON.stringify(after) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
      return parsed.data;
    })) });
  bb.agents.registerTool({ name: OVERVIEW_TOOL, description: 'Прочитать сохранённое дерево View и границы снимка.',
    parameters: z.object({ viewId: idSchema }).strict(), execute: async ({ viewId }, ctx) => JSON.stringify(await respond(async () => {
      const active = requestSignal(ctx.signal);
      const live = await native.resolve(ctx.threadId, active);
      const snapshot = viewSnapshotSchema.parse(await remote(live,'view_get',{id:viewId},active));
      const blocks = snapshot.view.document.blocks;
      if (blocks.length !== 1 || blocks[0].type !== 'scaffold' || blocks[0].config.schemaVersion !== 2 || !blocks[0].config.overview)
        throw new ViewContextError('not_overview', 'Этот View не является ограниченным обзором.');
      const source = await verifyOverviewSource(snapshot, live, viewId, active);
      if (JSON.stringify(await native.resolve(ctx.threadId, active)) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
      return { viewId, revision: snapshot.view.revision, cursor: snapshot.cursor,
        config: blocks[0].config, status: 'overview-only', source,
        warning: source === 'matches' ? 'Исходный снимок соответствует рабочей папке в пределах его границ; изменения дерева выражают намерение, перед файловыми действиями нужен полный разбор.'
          : source === 'changed' ? 'Рабочая папка изменилась после снимка; повторите обзор перед выводами о текущем состоянии.'
            : 'Связь обзора с текущей папкой не подтверждена. Не выдавайте его за текущую структуру; выберите обзор подтверждённого источника.' };
    })) });
  bb.agents.registerTool({ name: PREVIOUS_TOOL, description: 'Найти конструкторы выбранной компании и папки без открытия. Учитывай пожелания к последнему подходящему View.',
    parameters: z.object({ companyId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) }).strict(),
    execute: async ({ companyId }, ctx) => JSON.stringify(await respond(async () => {
      const active = requestSignal(ctx.signal);
      const live = await native.resolve(ctx.threadId, active, companyId);
      const found = z.object({views: z.array(z.object({id: idSchema, title: z.string(), updatedAt: z.string(), kind: z.enum(['overview', 'scaffold'])})), complete: z.boolean()}).parse(await remote(live, 'view_get', {discover: true, component: 'scaffold'}, active));
      const views = [];
      const sourceId = await currentRootId(live);
      for (const item of found.views) {
        const snapshot = viewSnapshotSchema.parse(await remote(live, 'view_get', {id: item.id}, active));
        const block = snapshot.view.document.blocks[0];
        const capturedAt = block?.type === 'scaffold' && block.config.schemaVersion === 2 ? block.config.overview?.capturedAt ?? null : null;
        const relation = block?.type === 'scaffold' && block.config.overview
          ? await sourceRelation(live, item.id, block.config.overview, sourceId) : undefined;
        views.push({sourceRelation: relation, viewId: item.id, title: item.title, revision: snapshot.view.revision, updatedAt: item.updatedAt,
          kind: item.kind, capturedAt, refreshSuggested: (item.kind === 'overview' || await hasExistingContent(live.realRoot)) && (!capturedAt || Date.now() - Date.parse(capturedAt) > 24 * 60 * 60 * 1000)});
      }
      if (JSON.stringify(await native.resolve(ctx.threadId, active)) !== JSON.stringify(live)) throw new ViewTransportError('context_changed');
      return { views, truncated: !found.complete };
    })) });
  function dispose() { lifetime.abort(); for (const poll of polls.values()) poll.abort(); polls.clear(); canceled.clear(); clearResumeCache(); }
  bb.onDispose(dispose);
  bb.events.on('thread.deleted', async ({ thread }) => {
    for (const [key, poll] of polls) if (key.startsWith(thread.id + ':')) poll.abort();
    const keys = await bb.storage.kv.list(commandPrefix(thread.id));
    await Promise.all(keys.map(key => bb.storage.kv.delete(key)));
  });
  return {
    configure(_context: PluginAgentConfigurationContext): PluginAgentConfiguration {
      return { tools: [OPEN_TOOL, EXISTING_TOOL, OVERVIEW_TOOL, BIND_TOOL, RESULT_TOOL, PREVIOUS_TOOL, PREPARE_TOOL, TASKS_TOOL, TASK_COMMAND_TOOL], skills: [] };
    }, dispose, clearResumeCache, forgetWorkspace,
  };
}
