import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash } from 'node:crypto';
import { installedHookStamp } from './account/hook-stamp';
import { setTimeout as delay } from 'node:timers/promises';
import { browserContract } from './account/browser-contract';
import { supportsConnection, type ConnectionProvider } from './account/connection-providers';
import { runtimeSignals, type RuntimeContext, type RuntimeView } from './runtime-contract';
import { runtimeSettingsContract, type SetupPackageResult, type SetupResetResult } from './runtime-settings-contract';
import type { KimiPiSupport } from './kimi-pi-support';

/** Safe probes and explicit repair only; ordinary requests are never gated (simplification plan, stage 5). */
export function registerRuntimeGate(bb: BbPluginApi, maintenance = async () => ({ update: true, trust: true }),
  models?: { stockPi: KimiPiSupport['nativePreflight']; resetClaude: () => Promise<SetupResetResult[]> }) {
  const client = bb.hosts.experimental_client({ contract: browserContract, experimental_signals: runtimeSignals });
  const probes = new Map<string, Promise<RuntimeView>>(), jobs = new Map<string, Promise<RuntimeView>>();
  const abort = new AbortController(); bb.onDispose(() => abort.abort());
  bb.background.service('codex-hook-check', {
    async start(signal) {
      let checked: { hostId: string; root: string; stamp: string; boundAt: number } | undefined;
      let failed = false;
      while (!signal.aborted) {
        try {
          if ((await maintenance()).trust) {
            const { primaryHostId } = await bb.sdk.system.config();
            if (primaryHostId) {
              // The SDK guarantees primaryHostId is the server's local enrolled host.
              // A different filesystem, permissions or an expired binding falls back to the host.
              const known = checked?.hostId === primaryHostId ? checked : undefined;
              const fresh = known && Date.now() - known.boundAt < 60 * 60_000;
              const local = fresh ? await installedHookStamp(known.root, signal).catch(() => null) : null;
              if (!known || local?.stamp !== known.stamp) {
                const receipt = await client.call('checkInstalledCodexHooks', known?.stamp ?? null, {
                  hostId: primaryHostId, signal, timeoutMs: 45_000,
                });
                checked = receipt ? { ...receipt, hostId: primaryHostId, boundAt: Date.now() } : undefined;
              }
            } else checked = undefined;
          } else checked = undefined;
          failed = false;
        } catch {
          checked = undefined;
          if (!failed && !signal.aborted) bb.log.warn('Не удалось проверить хуки svaib в Codex. Следующая попытка через 5 минут.');
          failed = true;
        }
        try { await delay(5 * 60_000, undefined, { signal }); }
        catch (error) { if (!signal.aborted) throw error; }
      }
    },
  });
  async function localHost(hostId: string) {
    if ((await bb.sdk.system.config()).primaryHostId !== hostId) throw new Error('Подготовка доступна только на текущем компьютере исполнения.');
    return hostId;
  }
  const legacyContext = (context: RuntimeContext): RuntimeContext => ({ provider: context.provider, action: context.action,
    ...(context.hooks === undefined ? {} : { hooks: context.hooks }) });
  bb.onDispose(client.experimental_onSignal('runtimeProgress', ({ hostId, payload }) => {
    bb.realtime.publish('runtime-preparation-changed', { hostId, progress: payload });
  }));
  async function resolveContext(hostId: string, input: RuntimeContext): Promise<RuntimeContext> {
    if (input.executable) return input;
    if (input.provider === 'acp-claude-kimi') {
      try {
        const settings = await bb.sdk.plugins.getSettings({ pluginId: 'provider-acp' });
        const agents: unknown = JSON.parse(String(settings.values.customAgents ?? '[]'));
        const agent = Array.isArray(agents) ? agents.find(a => a?.id === 'claude-kimi') : null;
        if (typeof agent?.command === 'string' && Array.isArray(agent.args) && agent.args.every((a: unknown) => typeof a === 'string'))
          return { ...input, executable: agent.command, args: agent.args };
      } catch { /* The host still inspects its actual launcher; status cannot repair settings. */ }
    }
    if (input.provider !== 'acp-claude-kimi') {
      try {
        const status = await bb.sdk.hosts.providerCliStatus({ hostId });
        const name = input.provider === 'claude-code' ? 'claude' : input.provider;
        const cli = status[name] ?? status[input.provider];
        if (cli?.installed && cli.executablePath) return { ...input, executable: cli.executablePath };
      } catch { /* Older/offline discovery: bounded host probe resolves the native CLI. */ }
    }
    return input;
  }
  const inspect = async (hostId: string, input: RuntimeContext): Promise<RuntimeView> => {
    const context = await resolveContext(hostId, input), key = JSON.stringify([hostId, context]);
    const pending = probes.get(key); if (pending) return pending;
    const job = client.call('runtimeInspect', context, { hostId, signal: abort.signal, timeoutMs: 45_000 })
      .finally(() => probes.delete(key));
    probes.set(key, job); return job;
  };
  const prepare = (hostId: string, context: RuntimeContext, portableNode = false) => {
    const key = JSON.stringify([hostId, context, portableNode]), pending = jobs.get(key); if (pending) return pending;
    const job = (async (): Promise<RuntimeView> => {
      const resolved = await resolveContext(hostId, context);
      return client.call('runtimePrepare', { context: resolved, portableNode },
        { hostId, signal: abort.signal, timeoutMs: 35 * 60_000 });
    })().finally(() => { jobs.delete(key); bb.realtime.publish('runtime-preparation-changed', { hostId }); });
    jobs.set(key, job); return job;
  };
  async function computer(threadId: string | null) {
    const system = await bb.sdk.system.config();
    if (!system.primaryHostId) throw new Error('Компьютер исполнения BB недоступен.');
    if (!threadId) return { hostId: system.primaryHostId, context: null, cwd: null };
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.deletedAt || !thread.environmentId) throw new Error('Рабочая папка разговора недоступна.');
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    if (environment.status !== 'ready' || environment.hostId !== system.primaryHostId)
      throw new Error('Подготовка доступна на текущем компьютере исполнения. Открой настройки на нём.');
    if (!supportsConnection(thread.providerId)) throw new Error('Этот провайдер не поддерживает подготовку svaib.');
    return { hostId: environment.hostId, context: await resolveContext(environment.hostId,
      { provider: thread.providerId, action: 'setup' as const, hooks: true }), cwd: environment.path };
  }
  async function primaryHost() {
    const { primaryHostId } = await bb.sdk.system.config();
    if (!primaryHostId) throw new Error('Компьютер исполнения BB недоступен.');
    return primaryHostId;
  }
  async function installCli(hostId: string, provider: Exclude<RuntimeContext['provider'], 'acp-claude-kimi'>) {
    if (process.platform === 'win32' && provider === 'pi') {
      const runtime = await prepare(hostId, { provider, action: 'install', hooks: false });
      if (runtime.status !== 'ready') return runtime.message;
    }
    try { await bb.sdk.hosts.installProviderCli({ hostId, provider: provider === 'claude-code' ? 'claude' : provider, actionKind: 'install' }); }
    catch { /* Recheck the executable even if the native installer returned an error. */ }
  }
  async function setupLauncher(hostId: string, provider: RuntimeContext['provider'], install: boolean) {
    const request = { provider, action: 'setup' as const };
    const detect = () => resolveContext(hostId, request);
    const harness = await detect();
    if (harness.executable || !install || provider === 'acp-claude-kimi') return { harness };
    const error = await installCli(hostId, provider);
    if (error) return { harness, error };
    if (provider !== 'pi') return { harness: await detect() };

    // BB may finish installing before the executable is visible in its inventory.
    const stop = new AbortController();
    const signal = AbortSignal.any([abort.signal, stop.signal]);
    async function poll() {
      while (!signal.aborted) {
        const ready = await detect();
        if (ready.executable) return ready;
        await delay(1_000, undefined, { signal });
      }
      return harness;
    }
    try { return { harness: await Promise.race([poll(), delay(10_000, harness, { signal })]) }; }
    finally { stop.abort(); }
  }
  const piNotDetected = 'BB пока не обнаружил Pi. Подожди немного и проверь статус, не запуская установку снова.';
  async function resetAgentSetup(): Promise<SetupResetResult[]> {
    if (!models) throw new Error('Сброс настройки недоступен.');
    const hostId = await primaryHost();
    const target = { hostId, signal: abort.signal, timeoutMs: 180_000 };
    const resetPi = async (): Promise<SetupResetResult[]> => {
      try {
        const environment = await models.stockPi();
        const externalKimi = environment.some(variable => variable.name === 'KIMI_API_KEY' && variable.value !== '');
        const pi = await resolveContext(hostId, { provider: 'pi', action: 'setup' });
        return await client.call('resetPiSetup', { executable: pi.executable ?? null, externalKimi }, target);
      } catch (error) {
        return [{ state: 'skipped', message: error instanceof Error && error.message === 'PI_RESTART_REQUIRED'
          ? 'Перезапусти BB после перехода на штатный Pi, затем повтори сброс.'
          : 'Сброс Pi не подтверждён. Нужен штатный запуск Pi без переопределений.' }];
      }
    };
    const resetPackage = async (provider: 'codex' | 'claude-code'): Promise<SetupResetResult> => {
      const label = provider === 'codex' ? 'Codex' : 'Claude Code';
      const { executable } = await resolveContext(hostId, { provider, action: 'setup' });
      if (!executable) return { state: 'skipped', message: label + ' не найден. Сброс его пакета не подтверждён.' };
      const result = await client.call('resetHarnessPackage', { provider, executable }, target)
        .catch(() => ({ state: 'skipped' as const, message: 'Сброс пакета не подтверждён.' }));
      return { ...result, message: label + ' — ' + result.message };
    };
    return (await Promise.all([resetPi(), models.resetClaude(), resetPackage('codex'), resetPackage('claude-code')])).flat();
  }
  const maintaining = new Set<string>();
  bb.events.on('thread.idle', async ({ thread }) => {
    if (abort.signal.aborted || !supportsConnection(thread.providerId)) return;
    const preferences = await maintenance();
    if (!preferences.update) return;
    try {
      const initial = await computer(thread.id);
      if (!initial.context?.executable || !initial.cwd) return;
      const key = 'harness-maintenance:v1:' + createHash('sha256').update(JSON.stringify(initial)).digest('hex');
      // Take the in-memory slot before the first await: two idles in one environment must reach the host once.
      if (maintaining.has(key)) return;
      maintaining.add(key);
      try {
        if (Number(await bb.storage.kv.get(key) ?? 0) > Date.now()) return;
        // Throttle failures too. A package check never generates a chat message.
        await bb.storage.kv.set(key, Date.now() + 24 * 60 * 60_000);
        await client.call('harnessMaintain', { target: { provider: initial.context.provider, executable: initial.context.executable, ...(initial.context.args ? { args: initial.context.args } : {}), cwd: initial.cwd },
          options: { update: preferences.update, trust: false, install: false } }, { hostId: initial.hostId, signal: abort.signal, timeoutMs: 5 * 60_000 });
      } finally { maintaining.delete(key); }
    } catch { if (!abort.signal.aborted) bb.log.warn('Автообновление Harness не подтверждено. Действующая установка и источник сохранены.'); }
  });
  bb.rpc.register(runtimeSettingsContract, {
    computerStatus: async () => client.call('runtimeInspect', null, { hostId: await primaryHost(), timeoutMs: 45_000 }),
    computerPrepare: async () => client.call('runtimePrepare', {}, { hostId: await primaryHost(), signal: abort.signal, timeoutMs: 35 * 60_000 }),
    computerCancel: async () => client.call('runtimeCancel', null, { hostId: await primaryHost(), timeoutMs: 15_000 }),
    resetAgentSetup,
    async installSetupPi(): Promise<SetupPackageResult> {
      const { harness, error } = await setupLauncher(await primaryHost(), 'pi', true);
      if (error) return { state: 'blocked', message: error };
      return harness.executable ? { state: 'installed', message: 'Pi установлен.' }
        : { state: 'missing', message: piNotDetected };
    },
    async setupHarness({ provider, install }): Promise<SetupPackageResult> {
      const hostId = await primaryHost();
      const { harness, error } = await setupLauncher(hostId, provider, install);
      if (error) return { state: 'blocked', message: error };
      if (!harness.executable) return provider === 'acp-claude-kimi'
        ? { state: 'blocked', message: 'Сначала добавь Claude Code + Kimi в разделе доступа к модели.' }
        : { state: 'missing', message: provider === 'pi' && install ? piNotDetected : 'Харнесс не найден. Установи его через BB и проверь снова.' };
      return client.call('setupHarness', { provider, executable: harness.executable, ...(harness.args ? { args: harness.args } : {}), install },
        { hostId, signal: abort.signal, timeoutMs: install ? 35 * 60_000 : 150_000 });
    },
    runtimeHosts: async () => {
      const [config, hosts] = await Promise.all([bb.sdk.system.config(), bb.sdk.hosts.list()]);
      return { primaryHostId: config.primaryHostId, hosts: hosts.filter(h => h.id === config.primaryHostId).map(h => ({ id: h.id, name: h.name })) };
    },
    runtimeStatus: async ({ hostId, context }) => inspect(await localHost(hostId), legacyContext(context)),
    runtimeRepair: async ({ hostId, context, portableNode }) => prepare(await localHost(hostId), legacyContext(context), portableNode),
    runtimeCancelPreparation: async ({ hostId }) => client.call('runtimeCancel', null, { hostId: await localHost(hostId), timeoutMs: 15_000 }),
  });
  return {
    commands: [{ name: 'runtime', summary: 'Проверить или явно подготовить компьютер для выбранного провайдера',
      usage: 'bb svaib-workplace runtime status|prepare|cancel [--provider codex|claude-code|acp-claude-kimi] [--action dispatch|setup|install|cli] [--portable-node] [--host <id>]' }],
    async run(argv: string[], signal?: AbortSignal) {
      try {
        const args = [...argv], action = args.shift(); let hostId: string | null = null, portableNode = false;
        let provider: ConnectionProvider = 'codex', runtimeAction: RuntimeContext['action'] = 'dispatch';
        while (args.length) {
          const flag = args.shift();
          if (flag === '--host') { hostId = args.shift() ?? null; if (!hostId) throw new Error('Укажи компьютер после --host.'); }
          else if (flag === '--portable-node') portableNode = true;
          else if (flag === '--provider') {
            const next = args.shift();
            if (next === 'pi') throw new Error('Настрой Pi через svaib → «Настроить агента».');
            if (!next || !supportsConnection(next)) throw new Error('Неизвестный провайдер.');
            provider = next;
          }
          else if (flag === '--action') { const next = args.shift(); if (!['dispatch', 'setup', 'install', 'cli'].includes(next ?? '')) throw new Error('Неизвестный сценарий.'); runtimeAction = next as RuntimeContext['action']; }
          else throw new Error('Неизвестный параметр подготовки.');
        }
        hostId ??= (await bb.sdk.system.config()).primaryHostId;
        if (!hostId || !['status', 'prepare', 'cancel'].includes(action ?? '')) throw new Error('Используй runtime status|prepare|cancel [--provider <id>] [--host <id>].');
        const context: RuntimeContext = { provider, action: runtimeAction, hooks: true };
        await localHost(hostId);
        const cancel = () => { void client.call('runtimeCancel', null, { hostId: hostId!, timeoutMs: 15_000 }).catch(() => {}); };
        signal?.throwIfAborted(); if (action === 'prepare') signal?.addEventListener('abort', cancel, { once: true });
        try {
          const view = action === 'status' ? await inspect(hostId, context) : action === 'cancel'
            ? await client.call('runtimeCancel', null, { hostId, timeoutMs: 15_000 }) : await prepare(hostId, context, portableNode);
          return { exitCode: view.status === 'failed' ? 1 : 0, stdout: JSON.stringify(view, null, 2) };
        } finally { signal?.removeEventListener('abort', cancel); }
      } catch (error) { return { exitCode: 1, stderr: error instanceof Error ? error.message : 'Подготовка недоступна.' }; }
    },
  };
}
