/** Native BB identity and immutable per-thread company pin. Never writes platform.json. */
import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { PluginBbSdk, PluginKvStorage } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { ViewContext } from './view-transport';
import { validatePersistentFolder } from './account/folder-selection';

export type VerifiedViewCompany = { account_id: string; company_id: string; subject_id: string; epoch: number };
export type PinnedViewContext = { context: ViewContext; realRoot: string; epoch: number };
export interface ViewAccountPort {
  epoch(): number;
  verifiedCompany(companyId: string, signal?: AbortSignal): Promise<VerifiedViewCompany>;
  callMcpForContext(request: { name: string; arguments: Record<string, unknown> },
    expectedContext: VerifiedViewCompany, signal?: AbortSignal): Promise<unknown>;
  callScopedView?(request: { name: string; arguments: Record<string, unknown> },
    expectedContext: VerifiedViewCompany, signal?: AbortSignal): Promise<unknown>;
}

export class ViewContextError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'ViewContextError'; }
}
const id = z.string().min(1).max(256);
const companyId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
// Reads the company recorded for a thread. Historical connection fields stay
// parseable for pins created before the simplification removed the flow.
const workspaceMetadataSchema = z.object({
  workspaceCompanyId: companyId.optional(),
  inPlace: z.boolean().optional(),
  successorThreadId: z.string().optional(),
  binding: z.object({ projectId: z.string(), environmentId: z.string(),
    hostId: z.string(), providerId: z.string() }).strict().optional(),
}).passthrough();
const pinSchema = z.object({ schema: z.literal(1), state: z.enum(['pinned', 'blocked']),
  thread_id: id, environment_id: id, host_id: id, real_root: z.string().refine(isAbsolute),
  company_id: companyId, account_id: id, subject_id: id,
  source_thread_id: id.nullable(), parent_thread_id: id.nullable(),
}).strict();
type Pin = z.infer<typeof pinSchema>;
const key = (threadId: string) => 'screen:context:' + threadId;
const contextChanged = () => new ViewContextError('context_changed',
  'Представление связано с другой компанией или рабочей папкой.');
const folderMovePending = () => new ViewContextError('workspace_selection_required',
  'Продолжи подключение с агентом здесь: он проверит выбранную папку и сохранит компанию без нового входа.');

function parseBinding(raw: string): string {
  // The canonical file is a flat two-key object. Token checks also reject duplicate keys
  // and non-integer schema_version spellings, matching the Python onboarding writer.
  const shape = z.object({ schema_version: z.literal(1), company_id: companyId }).strict();
  const value = shape.safeParse(JSON.parse(raw));
  const tokens = raw.match(/"(?:\\.|[^"\\])*"|[{}\[\]:,]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g);
  if (!value.success || !tokens || tokens.length !== 9 || tokens[0] !== '{' || tokens[8] !== '}' ||
    tokens[2] !== ':' || tokens[4] !== ',' || tokens[6] !== ':') throw new Error('invalid binding');
  const keys = [JSON.parse(tokens[1]), JSON.parse(tokens[5])];
  if (new Set(keys).size !== 2 || !keys.includes('schema_version') || !keys.includes('company_id') ||
    tokens[keys[0] === 'schema_version' ? 3 : 7] !== '1') throw new Error('invalid binding');
  return value.data.company_id;
}

export async function readViewCompanyBinding(environmentPath: string): Promise<{ realRoot: string; companyId: string }> {
  return readCompanyBinding(environmentPath, false) as Promise<{ realRoot: string; companyId: string }>;
}

async function readCompanyBinding(environmentPath: string, allowUnbound: boolean): Promise<{ realRoot: string; companyId: string | null }> {
  if (!isAbsolute(environmentPath) || !(await stat(environmentPath)).isDirectory())
    throw new ViewContextError('workspace_root_invalid', 'BB не предоставил доступную рабочую папку.');
  let current = environmentPath;
  for (;;) {
    let marker;
    try { marker = await lstat(join(current, '.svaib')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (marker) {
      // First boundary wins, even if broken. Never fall through to a parent company.
      if (marker.isSymbolicLink() || !marker.isDirectory())
        throw new ViewContextError('workspace_binding_invalid', 'Ближайшая .svaib повреждена. Исправь привязку через онбординг; родительская компания не подставляется.');
      let file;
      try {
        const path = join(current, '.svaib', 'platform.json');
        let before;
        try { before = await lstat(path); } catch (error) {
          if (allowUnbound && (error as NodeJS.ErrnoException).code === 'ENOENT')
            return { realRoot: await realpath(current), companyId: null };
          throw error;
        }
        if (!before.isFile() || before.isSymbolicLink() || before.size > 4096) throw new Error('invalid file');
        file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const opened = await file.stat();
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('changed file');
        const raw = await file.readFile();
        if (raw.byteLength > 4096) throw new Error('invalid file');
        const company = parseBinding(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        return { realRoot: await realpath(current), companyId: company };
      } catch {
        throw new ViewContextError('workspace_binding_invalid', 'В ближайшей .svaib нет корректного platform.json. Попроси агента завершить выбор компании через онбординг.');
      } finally { await file?.close(); }
    }
    const parent = dirname(current);
    if (parent === current) {
      if (allowUnbound) return { realRoot: await realpath(environmentPath), companyId: null };
      throw new ViewContextError('workspace_binding_missing',
      'Рабочая папка ещё не связана с компанией. Попроси агента продолжить онбординг и записать привязку штатным помощником.');
    }
    current = parent;
  }
}

export type PersistentRootValidator = (path: string, hostId: string,
  environment: Awaited<ReturnType<PluginBbSdk['environments']['get']>>) => Promise<string>;
type ContextOptions = { sdk: PluginBbSdk; kv: PluginKvStorage; account: ViewAccountPort;
  /** Test-only injection; production uses the shared persistent-folder validator. */
  validatePersistentRootForTesting?: PersistentRootValidator };

/** The plugin server and UI use one backend OAuth grant.
 * First use may select an actual company before scaffold files exist. Later use is pinned. */
export function createViewPluginContext(options: ContextOptions) {
  const queues = new Map<string, Promise<unknown>>();
  async function stored(threadId: string): Promise<Pin | undefined> {
    const value = await options.kv.get<unknown>(key(threadId));
    if (value === undefined) return;
    const parsed = pinSchema.safeParse(value);
    if (!parsed.success || parsed.data.thread_id !== threadId) throw contextChanged();
    return parsed.data;
  }
  async function native(threadId: string, existingPin = false) {
    const thread = structuredClone(await options.sdk.threads.get({ threadId }));
    if (thread.id !== threadId || thread.deletedAt || !thread.environmentId) throw new ViewContextError('thread_unavailable', 'Разговору нужна действующая рабочая среда BB.');
    const [rawEnvironment, system, project] = await Promise.all([
      options.sdk.environments.get({ environmentId: thread.environmentId }), options.sdk.system.config(),
      options.sdk.projects.get({ projectId: thread.projectId }),
    ]);
    const environment = structuredClone(rawEnvironment);
    if (environment.id !== thread.environmentId || environment.status !== 'ready')
      throw new ViewContextError('workspace_unavailable', 'Рабочая среда BB ещё не готова. Повтори после её запуска.');
    const chooseFolder = () => new ViewContextError('workspace_selection_required', 'Конструктору недоступна рабочая папка этого разговора. Подключение пространства можно продолжить без конструктора.');
    if (environment.workspaceProvisionType !== 'unmanaged' || environment.managed || environment.isWorktree ||
        project.kind !== 'standard' || project.id !== thread.projectId ||
        environment.projectId !== thread.projectId || !environment.path) throw chooseFolder();
    if (!system.primaryHostId || environment.hostId !== system.primaryHostId)
      throw new ViewContextError('remote_host_unsupported', 'Этот View-кандидат работает на основном локальном компьютере BB. Удалённое рабочее место пока не подключено.');
    let selectedRoot: string;
    try {
      selectedRoot = await (options.validatePersistentRootForTesting
        ? options.validatePersistentRootForTesting(environment.path, environment.hostId, environment)
        : existingPin ? realpath(environment.path) : validatePersistentFolder(options.sdk, environment.hostId, environment, environment.path));
    } catch (error) {
      throw new ViewContextError('workspace_selection_required', error instanceof Error ? error.message : 'Выбранная папка недоступна конструктору.');
    }
    if (selectedRoot !== environment.path || !project.sources.some(source => source.type === 'local_path' && source.hostId === environment.hostId &&
      source.projectId === project.id && source.path === selectedRoot)) throw chooseFolder();
    const binding = await readCompanyBinding(environment.path, true);
    if (binding.realRoot !== selectedRoot) throw chooseFolder();
    return { thread, environment, binding };
  }
  async function resolveUnlocked(threadId: string, signal: AbortSignal, selector?: string) {
    if (!/^thr_[a-z0-9]+$/.test(threadId)) throw new ViewContextError('invalid_thread', 'Неизвестный разговор BB.');
    signal.throwIfAborted();
    const previous = await stored(threadId);
    if (previous?.state === 'blocked') throw contextChanged();
    const live = await native(threadId);
    signal.throwIfAborted();
    if (selector !== undefined && !companyId.safeParse(selector).success)
      throw new ViewContextError('invalid_company', 'Выбери действительную компанию svaib.');
    let rawMetadata: unknown;
    try { rawMetadata = await options.sdk.threads.getPluginMetadata({ threadId }); } catch { /* no authorized relocation */ }
    const parsedMetadata = workspaceMetadataSchema.safeParse(rawMetadata);
    const metadata = parsedMetadata.success ? parsedMetadata.data : undefined;
    const expectedCompany = previous?.company_id ?? metadata?.workspaceCompanyId;
    if (live.binding.companyId && expectedCompany && live.binding.companyId !== expectedCompany) {
      if (previous) await options.kv.set(key(threadId), { ...previous, state: 'blocked' });
      throw contextChanged();
    }
    const selectedCompany = live.binding.companyId ?? expectedCompany ?? selector;
    if (!selectedCompany) throw new ViewContextError('company_required', 'Не указан companyId выбранной компании.');
    if (selector !== undefined && selector !== selectedCompany) {
      if (previous) await options.kv.set(key(threadId), { ...previous, state: 'blocked' });
      throw contextChanged();
    }
    const verified = await options.account.verifiedCompany(selectedCompany, signal);
    signal.throwIfAborted();
    if (!verified.account_id.startsWith('acct_') || !verified.subject_id ||
      verified.company_id !== selectedCompany || verified.epoch !== options.account.epoch())
      throw new ViewContextError('account_mismatch', 'Кабинет BB не подтвердил доступ к выбранной компании. Проверь подключение с агентом.');
    const candidate: Pin = { schema: 1, state: 'pinned', thread_id: threadId,
      environment_id: live.environment.id, host_id: live.environment.hostId, real_root: live.binding.realRoot,
      company_id: verified.company_id, account_id: verified.account_id, subject_id: verified.subject_id,
      source_thread_id: live.thread.sourceThreadId, parent_thread_id: live.thread.parentThreadId };
    let relocated = false;
    if (previous && JSON.stringify(previous) !== JSON.stringify(candidate)) {
      const sameIdentity = previous.company_id === candidate.company_id && previous.account_id === candidate.account_id &&
        previous.subject_id === candidate.subject_id && previous.host_id === candidate.host_id &&
        previous.source_thread_id === candidate.source_thread_id && previous.parent_thread_id === candidate.parent_thread_id;
      const binding = metadata?.binding;
      relocated = sameIdentity && previous.environment_id !== candidate.environment_id && metadata?.inPlace === true && !!binding &&
        metadata?.workspaceCompanyId === candidate.company_id && !metadata?.successorThreadId &&
        binding.projectId === live.thread.projectId && binding.environmentId === candidate.environment_id &&
        binding.hostId === candidate.host_id && binding.providerId === live.thread.providerId;
      if (!relocated) {
        // A legitimate folder switch may be observed by an open View before
        // START validates it. Keep the old pin intact until that check completes.
        if (sameIdentity && previous.environment_id !== candidate.environment_id)
          throw folderMovePending();
        await options.kv.set(key(threadId), { ...previous, state: 'blocked' }); throw contextChanged();
      }
    }
    if (!previous) {
      const lineage = [...new Set([live.thread.sourceThreadId].filter((v): v is string => !!v))];
      if (lineage.length) {
        for (const parentId of lineage) {
          const parent = await stored(parentId);
          if (!parent || parent.state !== 'pinned' || parent.thread_id === threadId ||
            parent.real_root !== candidate.real_root || parent.host_id !== candidate.host_id ||
            parent.company_id !== candidate.company_id || parent.account_id !== candidate.account_id ||
            parent.subject_id !== candidate.subject_id) throw contextChanged();
        }
      }
      if (!live.thread.sourceThreadId && live.thread.originKind === 'fork') {
        // A mutable parent/group link cannot prove the origin of old history.
        // Unknown old history is not evidence of a clean chat. No transcript parsing or metadata trust.
        const history = await options.sdk.threads.events.list({ threadId,
          types: ['turn/completed', 'thread/compacted'], order: 'desc', limit: '1' });
        if (history.length || live.thread.originKind === 'fork') throw contextChanged();
      }
    }
    // Fence folder/native changes that occurred while reading proof or contacting the gateway.
    const after = await native(threadId);
    if (after.environment.id !== candidate.environment_id || after.environment.hostId !== candidate.host_id ||
      after.binding.realRoot !== candidate.real_root ||
      (after.binding.companyId !== null && after.binding.companyId !== candidate.company_id) ||
      after.thread.sourceThreadId !== candidate.source_thread_id || after.thread.parentThreadId !== candidate.parent_thread_id ||
      verified.epoch !== options.account.epoch()) {
      const sameCompanyMove = after.environment.id !== candidate.environment_id &&
        after.environment.hostId === candidate.host_id && after.thread.projectId === live.thread.projectId &&
        after.thread.providerId === live.thread.providerId &&
        (after.binding.companyId === null || after.binding.companyId === candidate.company_id) &&
        after.thread.sourceThreadId === candidate.source_thread_id && after.thread.parentThreadId === candidate.parent_thread_id &&
        verified.epoch === options.account.epoch();
      if (sameCompanyMove) throw folderMovePending();
      if (previous) await options.kv.set(key(threadId), { ...previous, state: 'blocked' });
      throw contextChanged();
    }
    signal.throwIfAborted();
    if (!previous || relocated) await options.kv.set(key(threadId), candidate);
    signal.throwIfAborted();
    return { context: { account_id: candidate.account_id, company_id: candidate.company_id,
      subject_id: candidate.subject_id, thread_id: candidate.thread_id, environment_id: candidate.environment_id,
      host_id: candidate.host_id } satisfies ViewContext, realRoot: candidate.real_root, epoch: verified.epoch };
  }
  async function resolve(threadId: string, signal = new AbortController().signal, companyId?: string) {
    const pending = (queues.get(threadId) ?? Promise.resolve()).catch(() => {}).then(() => resolveUnlocked(threadId, signal, companyId));
    queues.set(threadId, pending);
    try { return await pending; } finally { if (queues.get(threadId) === pending) queues.delete(threadId); }
  }
  // Local fence for an exact View operation independently authorized by Gateway.
  // This neither authenticates nor mints a pin.
  async function checkPinned(expected: PinnedViewContext, signal: AbortSignal) {
    const context = expected.context;
    signal.throwIfAborted();
    if (expected.epoch !== options.account.epoch()) throw contextChanged();
    const [pin, live] = await Promise.all([stored(context.thread_id), native(context.thread_id, true)]);
    signal.throwIfAborted();
    if (expected.epoch !== options.account.epoch() || !pin || pin.state !== 'pinned' ||
      pin.thread_id !== context.thread_id || pin.account_id !== context.account_id ||
      pin.subject_id !== context.subject_id || pin.company_id !== context.company_id ||
      pin.environment_id !== context.environment_id || pin.host_id !== context.host_id || pin.real_root !== expected.realRoot ||
      live.environment.id !== pin.environment_id || live.environment.hostId !== pin.host_id || live.binding.realRoot !== pin.real_root ||
      (live.binding.companyId !== null && live.binding.companyId !== pin.company_id) ||
      live.thread.sourceThreadId !== pin.source_thread_id || live.thread.parentThreadId !== pin.parent_thread_id)
      throw contextChanged();
    return context;
  }
  return { resolve, checkPinned };
}
