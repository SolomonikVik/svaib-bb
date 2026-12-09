import { createKimiPiSupport, type KimiPiSupport } from './kimi-pi-support';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { browserContract } from './account/browser-contract';
import { kimiRpcContract, kimiViewSchema, type KimiAgent, type KimiView } from './kimi-contract';
import { kimiDiagnostics, kimiDiagnosticSignals, kimiStep, kimiErrorFields, kimiVersion, type KimiDiagnostic } from './kimi-diagnostics';
import type { SetupResetResult } from './runtime-settings-contract';

const SETTINGS_PLUGIN = 'provider-acp';
const CATALOG_TTL = 24 * 60 * 60 * 1000;
async function bounded<T>(work: Promise<T>, ms = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('BB timeout'), { name: 'TimeoutError' })), ms); })]); }
  finally { clearTimeout(timer); }
}

/** Owns only local Kimi UI state. It never reads/writes svaib onboarding marks. */
async function createKimiSetup(bb: BbPluginApi, hostId: string | null, harness: 'claude-code' | 'pi', pi: KimiPiSupport, writeDiagnostic: (event: KimiDiagnostic) => void) {
  const isPi = harness === 'pi';
  const PROVIDER = 'acp-claude-kimi';
  const client = bb.hosts.experimental_client({ contract: browserContract, experimental_signals: kimiDiagnosticSignals });
  const log = kimiDiagnostics(randomUUID(), 'backend', writeDiagnostic);
  let environmentSnapshot: Promise<void> | undefined;
  function logEnvironment() {
    return environmentSnapshot ??= Promise.allSettled([
      (async () => {
        const version = kimiVersion((await bounded(bb.sdk.system.version(), 2000)).currentVersion);
        if (version) log('environment', 'success', { component: 'bb', version });
      })(),
      (async () => {
        const plugin = (await bounded(bb.sdk.plugins.list(), 2000)).plugins.find(item => item.id === bb.pluginId);
        const version = kimiVersion(plugin?.version);
        const sdkVersion = kimiVersion(plugin?.app.bundle?.sdkVersion);
        if (version) log('environment', 'success', { component: 'plugin', version, ...(sdkVersion ? { sdkVersion } : {}) });
      })(),
    ]).then(() => {});
  }
  const storageKey = 'kimi-setup:v1:' + (hostId ?? 'unavailable');
  const stored = kimiViewSchema.pick({ registrationGeneration: true, manualRegistration: true, catalogCheckedAt: true, canReplaceKey: true }).partial().strip();
  const saved = stored.safeParse(isPi ? undefined : await bb.storage.kv.get(storageKey));
  let view: KimiView = {
    harness, revision: 0, canReplaceKey: false, registrationGeneration: null,
    stage: 'intro', message: '', manualRegistration: null, phase: null, catalogCheckedAt: null,
    ...(saved.success ? saved.data : {}),
  };
  let job: Promise<void> | null = null;
  let starting: Promise<KimiView> | null = null;
  let replacing = false;
  let disposed = false;
  const abort = new AbortController();
  bb.onDispose(() => { disposed = true; abort.abort(); });
  const occupied = () => !!job || !!starting || replacing;
  const snapshot = () => ({ ...view });
  async function save(patch: Partial<KimiView>) {
    if (disposed) return snapshot();
    const changed = patch.stage !== undefined && patch.stage !== view.stage || patch.phase !== undefined && patch.phase !== view.phase;
    const previous = view;
    view = { ...view, ...patch, revision: view.revision + 1 };
    if (!isPi && (Object.keys(stored.shape) as (keyof KimiView)[]).some(key => previous[key] !== view[key]))
      await bb.storage.kv.set(storageKey, stored.parse(view));
    if (changed) log('state', 'success', { stage: view.stage, phase: view.phase });
    return snapshot();
  }
  function target() {
    if (!hostId) throw new Error('Компьютер BB недоступен. Подключи его и повтори настройку.');
    return { hostId, signal: abort.signal, timeoutMs: 35 * 60_000 };
  }
  async function hostMutation<T>(step: 'prepare' | 'key-replace', reason: KimiDiagnostic['reason'], work: (diagnosticId: string) => Promise<T>) {
    const diagnosticId = randomUUID();
    const operationLog = kimiDiagnostics(diagnosticId, 'backend', writeDiagnostic);
    operationLog(step, 'start', { reason });
    await logEnvironment();
    const started = Date.now();
    try { const result = await work(diagnosticId); operationLog(step, 'success', { elapsedMs: Date.now() - started }); return result; }
    catch (error) { operationLog(step, 'failure', { reason: abort.signal.aborted ? 'cancelled' : 'failed', elapsedMs: Date.now() - started, ...kimiErrorFields(error) }); throw error; }
  }
  let previousOwnedAgent: KimiAgent | null = null;
  async function inspectProfile() {
    const status = await client.call('kimiInspect', null, target());
    previousOwnedAgent = status.previousAgent ?? status.agent;
    return status;
  }
  const prepareProfile = async (apiKey: string | undefined, reason: KimiDiagnostic['reason']) => {
    await inspectProfile();
    return hostMutation('prepare', reason,
      diagnosticId => client.call('kimiPrepare', { ...(apiKey ? { apiKey } : {}), diagnosticId }, target()));
  };
  const prepareNativePi = (apiKey: string, replaceKey = false) =>
    hostMutation(replaceKey ? 'key-replace' : 'prepare', replaceKey ? 'key-change' : 'setup',
      diagnosticId => client.call('kimiPiNativePrepare', { apiKey, replaceKey, diagnosticId }, target()));
  const restrictedPiMessage = 'В Pi задан свой список моделей. Проверь, доступен ли Kimi Code в разговоре.';
  async function inspectNativePi() {
    try {
      const variables = await pi.nativePreflight();
      const status = await client.call('kimiPiNativeInspect', null, target());
      if (status.profile === 'blocked') return save({ stage: 'blocked', phase: null, canReplaceKey: false,
        message: 'Не удалось настроить Kimi в этом профиле Pi. Существующие файлы не изменены.' });
      if (status.profile === 'restricted') return save({ stage: 'blocked', phase: null, canReplaceKey: status.canReplaceKey,
        message: restrictedPiMessage });
      if (!status.installed) return save({ stage: 'harness', phase: null, canReplaceKey: false,
        message: 'Для Kimi здесь нужен Pi.' });
      if (status.hasCredential || variables.some(variable => variable.name === 'KIMI_API_KEY' && variable.value !== ''))
        return save({ stage: 'complete', phase: null, canReplaceKey: status.canReplaceKey, message: '' });
      return save({ stage: 'key', phase: null, canReplaceKey: false, message: '' });
    } catch (error) { return unavailableNativePi(error); }
  }
  async function startNativePi(apiKey?: string) {
    if (!apiKey) return inspectNativePi();
    try {
      await pi.nativePreflight();
      await prepareNativePi(apiKey);
    } catch (error) { return unavailableNativePi(error); }
    return inspectNativePi();
  }
  async function replaceNativePiKey(apiKey: string) {
    if (!view.canReplaceKey || occupied()) throw new Error('Сейчас ключ заменить нельзя.');
    replacing = true;
    try {
      try { await pi.nativePreflight(); } catch (error) { return unavailableNativePi(error); }
      const status = await client.call('kimiPiNativeInspect', null, target());
      if (!status.canReplaceKey) throw new Error('PI_NATIVE_PROFILE_CHANGED');
      await save({ stage: 'installing', phase: 'access',
        message: '' });
      await prepareNativePi(apiKey, true);
      return save({ stage: status.profile === 'restricted' ? 'blocked' : 'complete', phase: null,
        message: status.profile === 'restricted' ? 'Ключ обновлён. ' + restrictedPiMessage : 'Ключ обновлён.' });
    } catch (error) { return unavailableNativePi(error); }
    finally { replacing = false; }
  }
  function unavailableNativePi(error: unknown) {
    if (error instanceof Error && error.message === 'PI_RESTART_REQUIRED') return save({
      stage: 'restart', phase: null, canReplaceKey: false, message: 'BB вернулся к штатному Pi. Старый профиль сохранён.',
    });
    return save({ stage: 'blocked', phase: null, canReplaceKey: false, message: piFailure(error) });
  }
  function piFailure(error: unknown) {
    const code = error instanceof Error ? error.message : '';
    return code === 'PI_RESTORE_FAILED' ? 'Не удалось отключить прежний запуск Pi. Нажми «Обновить статус», чтобы повторить. Старый профиль сохранён.'
      : code === 'PI_FOREIGN_ENV' ? 'Для настройки нужен штатный Pi. Пользовательские настройки запуска не менялись. Если BB недавно вернулся к штатному Pi, перезапусти его.'
      : code === 'PI_UNSUPPORTED' ? 'В этой версии BB настройка Pi недоступна. Обнови BB.'
      : code === 'PI_WRONG_HOST' ? 'Компьютер настройки изменился. Подключи исходный компьютер BB и повтори.'
      : code === 'PI_NATIVE_PROFILE_CHANGED' ? 'Настройки Kimi изменились после нашей записи. Существующий ключ сохранён; нужна помощь агента.'
      : 'Не удалось сохранить доступ к Kimi. Обнови статус и проверь настройки Pi.';
  }
  async function agents() {
    const current = await bounded(bb.sdk.plugins.getSettings({ pluginId: SETTINGS_PLUGIN }));
    if (!current.schema.customAgents || current.schema.customAgents.type !== 'string') throw new Error('ACP settings unavailable');
    const raw = current.values.customAgents ?? '[]';
    if (typeof raw !== 'string') throw new Error('Invalid ACP settings');
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list) || list.length > 200 || list.some(x => !x || typeof x !== 'object')) throw new Error('Invalid ACP settings');
    return list as Record<string, unknown>[];
  }
  async function hasProvider() {
    try { return (await agents()).some(agent => agent.id === 'claude-kimi'); }
    catch {
      try { return (await bounded(bb.sdk.providers.list({ hostId: hostId ?? '' }))).some(provider => provider.id === PROVIDER); }
      catch { return false; }
    }
  }
  function ownsRegistration(current: Record<string, unknown> | undefined, agent: KimiAgent) {
    return sameRegistration(current, agent) || !!previousOwnedAgent && sameRegistration(current, previousOwnedAgent)
      || !!view.registrationGeneration && (current?.env as Record<string, string> | undefined)?.SVAIB_KIMI_CATALOG_GENERATION === view.registrationGeneration;
  }
  function sameRegistration(current: Record<string, unknown> | undefined, agent: KimiAgent) {
    return !!current && current.command === agent.command && JSON.stringify(current.args) === JSON.stringify(agent.args);
  }
  async function inspect() {
    if (isPi) return inspectNativePi();
    const status = await inspectProfile();
    const providerExists = await hasProvider();
    let owned = false;
    try { owned = !!status.agent && ownsRegistration((await agents()).find(item => item.id === 'claude-kimi'), status.agent); }
    catch { /* Do not offer to edit a foreign registration. */ }
    if (status.profile === 'partial' && status.needsKey && (!providerExists || owned)) {
      return save({ stage: 'key', phase: null, canReplaceKey: false,
        message: 'Ключ Kimi отсутствует или повреждён. Введи новый ключ; настройки профиля сохранятся.' });
    }
    if ((status.profile === 'partial' || status.needsLauncherRefresh) && owned) return save({ stage: 'registration', phase: null, canReplaceKey: false,
      manualRegistration: null, message: 'Нужно восстановить запуск Claude Code + Kimi. Сохранённый ключ вводить не нужно.' });
    if (providerExists) {
      return save({ stage: 'complete', phase: null, canReplaceKey: owned, message: '' });
    }
    return save({ stage: status.profile === 'blocked' ? 'blocked'
      : status.profile === 'absent' || status.needsKey ? 'key' : 'registration',
    message: status.profile === 'blocked' ? 'Папка настройки изменена. Существующие файлы сохранены; нужна помощь агента.' : '',
    canReplaceKey: false, phase: null,
    });
  }
  let pendingRegistrationGeneration: string | null = null;
  function manualGenerationFor(agent: KimiAgent): string | undefined {
    try {
      const manual = JSON.parse(view.manualRegistration ?? 'null')?.[0];
      const generation = manual?.env?.SVAIB_KIMI_CATALOG_GENERATION;
      if (sameRegistration(manual, agent) && typeof generation === 'string' && /^[a-f0-9-]{36}$/.test(generation)) return generation;
    } catch { /* Only a matching manual registration can complete the fallback. */ }
    return undefined;
  }
  async function writeRegistration(agent: KimiAgent, phase: (operation: KimiDiagnostic['operation']) => void = () => {}) {
    phase('settings-read');
    const list = await agents();
    if (disposed) return false;
    const existing = list.find(item => item.id === agent.id);
    const knownCli = existing && [ 'k3.1-pro[1m]', 'k3.1-pro' ].some(model =>
      JSON.stringify(existing.modelCli) === JSON.stringify({ listArgs: [agent.args[0], '--list-models'], primaryModels: [model] }));
    if (existing && !ownsRegistration(existing, agent)) return false;
    // Both BB's server cache and ACP's minute-long discovery cache key on the
    // registered launch environment. An inert generation invalidates both after
    // a profile mutation, on BB 0.48.1 as well as current BB. Preserve all user
    // fields/environment variables and never change the command or model choice.
    const manualGeneration = manualGenerationFor(agent);
    const generation = manualGeneration ?? randomUUID();
    pendingRegistrationGeneration = generation;
    const suppliedRoots = existing?.nativeSkillRoots as Record<string, unknown> | undefined;
    // Replace the generated root in place; user additions, removals and project
    // discovery rules belong to the user, including an intentionally empty list.
    const previousRoots = new Set(previousOwnedAgent?.nativeSkillRoots.user ?? agent.nativeSkillRoots.user);
    const nativeSkillRoots = suppliedRoots && typeof suppliedRoots === 'object' && !Array.isArray(suppliedRoots)
      ? { ...suppliedRoots, user: Array.isArray(suppliedRoots.user)
        ? [...new Set(suppliedRoots.user.flatMap(root => previousRoots.has(root) ? agent.nativeSkillRoots.user : [root]))]
        : agent.nativeSkillRoots.user }
      : agent.nativeSkillRoots;
    if (manualGeneration && !knownCli && (existing?.env as Record<string, string> | undefined)?.SVAIB_KIMI_CATALOG_GENERATION === generation
      && JSON.stringify(existing?.nativeSkillRoots) === JSON.stringify(nativeSkillRoots)) return true;
    const { modelCli, ...preserved } = existing ?? agent;
    const updated = {
      ...preserved, command: agent.command, args: agent.args, nativeSkillRoots, ...(!knownCli && modelCli ? { modelCli } : {}),
      env: { ...((existing?.env ?? {}) as Record<string, string>), SVAIB_KIMI_CATALOG_GENERATION: generation },
    };
    phase('settings-write');
    await bb.sdk.plugins.updateSettings({ pluginId: SETTINGS_PLUGIN,
      values: { customAgents: JSON.stringify(existing ? list.map(item => item === existing ? updated : item) : [...list, updated]) } });
    phase('settings-readback');
    const actual = (await agents()).find(item => item.id === agent.id);
    phase('registration-verify');
    if (!actual) throw new Error('Registration not saved');
    const confirmed = sameRegistration(actual, agent)
      && JSON.stringify(actual.nativeSkillRoots) === JSON.stringify(nativeSkillRoots)
      && (actual.env as Record<string, string> | undefined)?.SVAIB_KIMI_CATALOG_GENERATION === generation;
    if (confirmed) await save({ registrationGeneration: generation });
    return confirmed;
  }

  async function register(agent: KimiAgent) {
    pendingRegistrationGeneration = null;
    log('registration', 'start');
    let operation: KimiDiagnostic['operation'] = 'settings-read';
    try {
      const owned = await writeRegistration(agent, value => { operation = value; });
      log('registration', owned ? 'success' : 'skipped', owned ? {} : { reason: 'foreign-profile' });
      return save({ stage: 'complete', message: '', manualRegistration: null, phase: null,
        canReplaceKey: owned, ...(owned ? { catalogCheckedAt: Date.now() } : {}) });
    } catch (error) {
      log('registration', 'failure', { reason: 'failed', operation, ...kimiErrorFields(error) });
      const manualAgent = pendingRegistrationGeneration
        ? { ...agent, env: { SVAIB_KIMI_CATALOG_GENERATION: pendingRegistrationGeneration } } : agent;
      return save({ stage: 'registration', message: 'Профиль готов. В этой версии BB добавь провайдера через настройки ACP.', manualRegistration: JSON.stringify([manualAgent], null, 2) });
    }
  }
  async function start(apiKey?: string) {
    if (job || replacing) return snapshot();
    if (isPi) return startNativePi(apiKey);
    if (await hasProvider()) {
      const status = await inspectProfile();
      const current = (await agents()).find(item => item.id === 'claude-kimi');
      if (!apiKey && status.agent && (status.needsKey || status.profile === 'ready' && !status.needsLauncherRefresh && sameRegistration(current, status.agent))) return inspect();
      if (!status.agent || !ownsRegistration(current, status.agent)) return inspect();
      await save({ stage: 'installing', phase: 'access', message: '' });
      const run = async () => {
        try {
          if (status.agent && ownsRegistration(current, status.agent)) {
            const manualGeneration = manualGenerationFor(status.agent);
            const manualApplied = status.profile === 'ready' && !status.needsLauncherRefresh && manualGeneration && (current?.env as Record<string, string> | undefined)?.SVAIB_KIMI_CATALOG_GENERATION === manualGeneration;
            // Manual registration belongs to the already prepared profile.
            // Mutating it again here would reuse its cache generation for new data.
            if (!manualApplied && view.manualRegistration) await save({ manualRegistration: null });
            if (!manualApplied) await save({ phase: 'components' });
            const upgraded = manualApplied ? status.agent : await prepareProfile(apiKey, 'recheck');
            apiKey = undefined;
            await save({ phase: 'access' });
            await register(upgraded);
          }
        } catch { apiKey = undefined; await save({ stage: 'registration', phase: null, message: 'Не удалось подготовить профиль. Существующие файлы сохранены; повтори настройку или обратись к агенту.' }); }
      };
      job = run().finally(() => { job = null; }); void job.catch(() => {});
      return snapshot();
    }
    const status = await inspectProfile();
    if (status.profile === 'blocked' || (status.profile === 'absent' || status.needsKey) && !apiKey) return inspect();
    await save({ stage: 'installing', message: '', manualRegistration: null, phase: 'components' });
    // The key exists only in this call's memory and host RPC, never KV, settings,
    // a terminal, a model request, command argv, or the returned view.
    const run = async () => {
      try {
        if (view.manualRegistration) await save({ manualRegistration: null });
        const agent = await prepareProfile(apiKey, 'setup');
        apiKey = undefined;
        if (!disposed) {
          await save({ canReplaceKey: true, phase: 'access' });
          await register(agent);
          await save({ phase: null });
        }
      } catch {
        apiKey = undefined;
        if (!disposed) await save({ stage: 'registration', phase: null, message: 'Не удалось подготовить профиль Kimi. Существующие файлы сохранены. Нажми «Продолжить настройку»; если ошибка повторяется, попроси агента проверить журнал настройки.' });
      }
    };
    job = run().finally(() => { job = null; });
    void job.catch(() => {});
    return snapshot();
  }
  function launch(apiKey?: string) {
    if (starting) return starting;
    starting = start(apiKey).finally(() => { starting = null; });
    return starting;
  }
  const open = async () => {
    if (occupied()) return snapshot();
    try { return await inspect(); }
    catch { return save({ stage: 'blocked', phase: null, canReplaceKey: false, message: 'Не удалось прочитать профиль. Проверь подключение к BB и повтори.' }); }
  };
  async function replaceKey(apiKey: string) {
    if (isPi) return replaceNativePiKey(apiKey);
    if (!view.canReplaceKey || occupied()) throw new Error('Этот профиль не принадлежит настройщику.');
    replacing = true;
    try {
      const status = await inspectProfile();
      const current = (await agents()).find(item => item.id === 'claude-kimi');
      if (!status.agent || !ownsRegistration(current, status.agent)) throw new Error('Регистрация Kimi изменилась. Существующее подключение сохранено.');
      await hostMutation('key-replace', 'key-change', diagnosticId => client.call('kimiReplaceKey', { apiKey, diagnosticId }, target()));
      if (!await writeRegistration(status.agent)) throw new Error('Регистрация изменилась.');
      return save({ stage: 'complete', phase: null, catalogCheckedAt: Date.now(), message: 'Ключ обновлён.' });
    } finally { replacing = false; }
  }
  async function refreshCatalog(reason: 'scheduled' | 'startup' = 'scheduled') {
    if (isPi || disposed || occupied() || !hostId || !view.canReplaceKey
      || view.catalogCheckedAt !== null && Date.now() - view.catalogCheckedAt < CATALOG_TTL) return;
    job = kimiStep(log, 'refresh', async () => {
      const status = await inspectProfile();
      if (status.profile !== 'ready' || !status.agent || !ownsRegistration((await agents()).find(item => item.id === 'claude-kimi'), status.agent)) return;
      const agent = await hostMutation('prepare', reason, diagnosticId => client.call('kimiRefreshCatalog', { diagnosticId }, target()));
      if (!await writeRegistration(agent)) return;
      await save({ catalogCheckedAt: Date.now() });
    }).finally(() => { job = null; });
    await job;
  }
  async function resetClaude(): Promise<SetupResetResult[]> {
    const skipped = (message: string): SetupResetResult => ({ state: 'skipped', message });
    if (occupied()) return [skipped('Дождись окончания настройки Claude Code + Kimi.')];
    replacing = true;
    const results: SetupResetResult[] = [];
    try {
      const status = await inspectProfile();
      const list = await agents();
      const matching = list.filter(item => item.id === 'claude-kimi');
      const [current] = matching;
      const agent = [status.agent, status.previousAgent].find(candidate => candidate && sameRegistration(current, candidate));
      if (matching.length > 1 || current && (!agent || Object.keys(current).some(name => name !== 'env' && !(name in agent) && name !== 'modelCli')
        || Object.keys(current.env ?? {}).some(name => name !== 'SVAIB_KIMI_CATALOG_GENERATION')
        || current.nativeSkillRoots && JSON.stringify(current.nativeSkillRoots) !== JSON.stringify(agent.nativeSkillRoots)
        || current.modelCli && JSON.stringify(current.modelCli) !== JSON.stringify(agent.modelCli)))
        return [skipped('Пользовательская регистрация Claude Code + Kimi сохранена.')];
      const launch = current ? agent : status.agent;
      if (launch) {
        const pkg = await client.call('resetHarnessPackage', { provider: 'acp-claude-kimi', executable: launch.command, args: launch.args }, target())
          .catch(() => skipped('Штатный менеджер не подтвердил сброс пакета.'));
        results.push({ ...pkg, message: 'Пакет Claude Code + Kimi — ' + pkg.message });
        if (pkg.state === 'skipped') return results;
      }
      if (current) {
        const fresh = await agents();
        const targetRows = fresh.filter(item => item.id === 'claude-kimi');
        if (targetRows.length !== 1 || JSON.stringify(targetRows[0]) !== JSON.stringify(current))
          throw new Error('ACP registration changed');
        await bb.sdk.plugins.updateSettings({ pluginId: SETTINGS_PLUGIN, values: { customAgents: JSON.stringify(fresh.filter(item => item.id !== 'claude-kimi')) } });
        if ((await agents()).some(item => item.id === 'claude-kimi')) throw new Error('ACP registration was not removed');
      }
      // Detach the registration, not the files. The ordinary setup can reuse
      // the same key and launcher, even before migration of an old profile.
      results.push(current
        ? { state: 'reset', message: 'Регистрация Claude Code + Kimi снята. Файл ключа не изменён.' }
        : { state: 'absent', message: 'Нет регистрации Claude Code + Kimi, которую нужно снять.' });
      await save({ stage: 'intro', phase: null, message: '', manualRegistration: null,
        canReplaceKey: false, registrationGeneration: null, catalogCheckedAt: null });
      return results;
    } catch {
      return [...results, skipped('Сброс регистрации Claude Code + Kimi не подтверждён.')];
    } finally { replacing = false; }
  }
  // Hourly inexpensive TTL check; at most one catalog request per day. On a
  // restart after downtime, refresh immediately once the host entry is available.
  if (!isPi) bb.background.schedule('kimi-catalog-refresh', '0 * * * *', () => refreshCatalog('scheduled'));
  if (!isPi) bb.background.service('kimi-catalog-refresh', {
    async start(signal) {
      try { if (!signal.aborted) await refreshCatalog('startup'); }
      catch { bb.log.warn('Не удалось обновить каталог Kimi. Повторим проверку по расписанию.'); }
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  });
  return { snapshot, open, launch, replaceKey, resetClaude,
    busy: occupied, settled: async () => { await starting; await job; } };
}

/** Save model access in the requested profile. This never starts a conversation. */
export async function registerKimiSetup(bb: BbPluginApi, hostId: string | null, support?: KimiPiSupport) {
  const write = (event: KimiDiagnostic) => {
    try { const line = '[kimi] ' + JSON.stringify(event); if (event.outcome === 'failure' || event.outcome === 'fallback') bb.log.warn(line); else bb.log.info(line); } catch { /* Diagnostics cannot fail setup. */ }
  };
  const signalClient = bb.hosts.experimental_client({ contract: browserContract, experimental_signals: kimiDiagnosticSignals });
  bb.onDispose(signalClient.experimental_onSignal('kimiDiagnostic', event => {
    if (event.hostId !== hostId) return;
    write(event.payload);
  }));
  const pi = support ?? await createKimiPiSupport(bb, hostId);
  const cc = await createKimiSetup(bb, hostId, 'claude-code', pi, write);
  const nativePi = await createKimiSetup(bb, hostId, 'pi', pi, write);
  bb.rpc.register(kimiRpcContract, {
    async kimiSetupProfile({ harness, action, apiKey }) {
      if (!hostId || (await bb.sdk.system.config()).primaryHostId !== hostId) throw new Error('Компьютер BB недоступен.');
      const profile = harness === 'claude-code' ? cc : nativePi;
      if (action === 'status') return profile.snapshot();
      if (action === 'open') return profile.open();
      if (action === 'replace' && apiKey) return profile.replaceKey(apiKey);
      return profile.busy() ? profile.snapshot() : profile.launch(apiKey);
    },
  });
  return { resetClaude: cc.resetClaude, settled: async () => { await Promise.all([cc.settled(), nativePi.settled()]); } };
}
