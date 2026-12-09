import type { SetupPackageResult, SetupResetResult } from '../runtime-settings-contract';
import { spawn } from 'node:child_process';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { browserContract } from './browser-contract';
import { applyPiOpenRouter, inspectPiOpenRouter } from '../pi-openrouter-profile';
import { preparePiWorkspaceTrust } from '../pi-workspace-trust';
import { checkInstalledCodexHooks } from './hook-check';
import { nativeHookAutomatic } from './hook-native';
import { dirname, join, win32 } from 'node:path';
import { homedir } from 'node:os';
import { experimental_hostToolchain as toolchain } from '@get-bb/plugin-sdk/process';
import { piAutoOverrideNames } from '../pi-openrouter-contract';
import { inspectMigratedKimi, prepareKimi, refreshKimiCatalog, replaceKimiKey } from '../kimi-host';
import { inspectNativeKimiPi, nativePiDirectory, prepareNativeKimiPi } from '../kimi-pi-native';
import { resetPiConfiguration } from '../pi-setup-reset';
import { randomUUID } from 'node:crypto';
import { kimiDiagnostics, kimiDiagnosticSignals, kimiStep } from '../kimi-diagnostics';
import { logKimiRuntime } from '../kimi-runtime-diagnostics';
import { prepareKimiRuntime } from '../kimi-runtime-preparation';
import { inspectRuntime, prepareRuntime, cancelRuntime, type RuntimePreparationOptions, type RuntimeView } from '../runtime-preparation';
import { runtimeSignals } from '../runtime-contract';
import { prepareStandalonePath, profilePath, runtimePreparationPath, standaloneRoot } from '../standalone-paths';
import { maintainHarness, piIdle, type HarnessTarget } from '../harness-maintenance';
import { persistHookEnvironment } from '../persistent-environment';

async function prepareComputerRuntime(dataDir: string, signal: AbortSignal, options: RuntimePreparationOptions = {}) {
  const root = await runtimePreparationPath(true);
  const view = await prepareRuntime(root, signal, { ...options, legacyRoot: join(dataDir, 'runtime-preparation') });
  try { await persistHookEnvironment(root, view, signal); }
  catch { return { root, view: { ...view, status: 'failed' as const, message: 'Не удалось сохранить Python или Git Bash в настройках пользователя Windows.' } }; }
  return { root, view };
}

function stockPiEnvironment() {
  const env = toolchain.environment();
  if (piAutoOverrideNames.some(name => env[name] || process.env[name])) throw new Error('PI_FOREIGN_ENV');
  return env;
}

async function resetPackage(target: Omit<HarnessTarget, 'cwd'>, signal: AbortSignal): Promise<SetupResetResult> {
  try {
    const result = await maintainHarness({ ...target, cwd: homedir() }, { reset: true, install: false, update: false, trust: false }, signal);
    return { state: result.state === 'removed' ? 'reset' : result.reason === 'not-installed' ? 'absent' : 'skipped', message: result.message };
  } catch {
    return { state: 'skipped', message: 'Штатный менеджер не подтвердил сброс пакета svaib.' };
  }
}

// The authorization URL never passes through a model, terminal or saved thread.
export default experimental_defineHostEntry({ contract: browserContract, experimental_signals: { ...kimiDiagnosticSignals, ...runtimeSignals }, handlers: {
  async runtimePrepare(input, context) {
    const { view } = await prepareComputerRuntime(context.experimental_paths.dataDir, context.signal, { ...input,
      progress: ({ platform, status, step, message, context: scope }) => context.experimental_emitSignal('runtimeProgress', { platform, status, step, message, ...(scope ? { context: scope } : {}) }) });
    return view;
  },
  async runtimeInspect(input, context): Promise<RuntimeView> {
    const root = await runtimePreparationPath();
    const view = await inspectRuntime(root, input, context.signal, {
      legacyRoot: join(context.experimental_paths.dataDir, 'runtime-preparation'),
    });
    if (!input && process.platform === 'win32' && view.python && !view.missing?.includes('python')) {
      const path = Object.entries(toolchain.environment()).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
      const normalize = (path: string) => win32.normalize(path.trim().replace(/^"|"$/g, '')).toLowerCase();
      if (!path.split(';').some(entry => normalize(entry) === normalize(join(root, 'bin'))))
        return { ...view, status: 'failed', step: 'python', missing: ['python', ...(view.missing ?? [])],
          message: 'Общий запуск Python ещё не появился в PATH. Подготовь Python или перезапусти BB, если уже сделал это.' };
    }
    return view;
  },
  async runtimeCancel() { return cancelRuntime(await runtimePreparationPath()); },
  async resetHarnessPackage(input, context) { return resetPackage(input, context.signal); },
  async resetPiSetup({ executable, externalKimi }, context): Promise<SetupResetResult[]> {
    const env = stockPiEnvironment();
    const { signal } = context;
    if (!await piIdle(signal)) return [{ state: 'skipped', message: 'Закрой работающий Pi и повтори сброс.' }];
    const directory = nativePiDirectory({ env: {} });
    const results = await resetPiConfiguration(directory, signal, externalKimi || !!(env.KIMI_API_KEY || process.env.KIMI_API_KEY));
    const pkg = executable
      ? await resetPackage({ provider: 'pi', executable, configRoot: directory }, signal)
      : { state: 'skipped' as const, message: 'Pi не найден. Сброс его пакета не подтверждён.' };
    return [...results, pkg];
  },
  async kimiPiNativeInspect(_, context) { return inspectNativeKimiPi(await profilePath(context.experimental_paths.dataDir, 'kimi-pi-native'), context.signal, { env: stockPiEnvironment() }); },
  preparePiWorkspaceTrust({ root, allowGrant }, context) { return preparePiWorkspaceTrust(root, context.signal, allowGrant); },
  piOpenRouterInspect(input, context) { return inspectPiOpenRouter(context.signal, { ...input, env: stockPiEnvironment() }); },
  piOpenRouterApply({ setup, environmentCredential }, context) {
    return applyPiOpenRouter(setup, context.signal, { environmentCredential, env: stockPiEnvironment() });
  },
  async kimiPiNativePrepare({ apiKey, replaceKey, diagnosticId }, context) {
    const log = kimiDiagnostics(diagnosticId ?? randomUUID(), 'host', event => context.experimental_emitSignal('kimiDiagnostic', event));
    const env = stockPiEnvironment();
    const root = replaceKey ? await profilePath(context.experimental_paths.dataDir, 'kimi-pi-native')
      : await prepareStandalonePath(context.experimental_paths.dataDir, 'kimi-pi-native', context.signal);
    return kimiStep(log, replaceKey ? 'key-replace' : 'prepare', () => prepareNativeKimiPi(root, apiKey, context.signal, log, { replaceKey, env }));
  },
  async kimiInspect(_, context) { return inspectMigratedKimi(await profilePath(context.experimental_paths.dataDir, 'kimi-cc'), join(context.experimental_paths.dataDir, 'kimi-cc'), context.signal); },
  async kimiPrepare({ apiKey, diagnosticId }, context) {
    const log = kimiDiagnostics(diagnosticId ?? randomUUID(), 'host', event => context.experimental_emitSignal('kimiDiagnostic', event));
    const root = await prepareStandalonePath(context.experimental_paths.dataDir, 'kimi-cc', context.signal);
    const runtimeRoot = await runtimePreparationPath();
    try { return await kimiStep(log, 'prepare', () => prepareKimi(root, apiKey, context.signal, log, {
      ensureRuntime: (profileRoot, signal) => prepareKimiRuntime(runtimeRoot, profileRoot, signal, {
        progress: ({ platform, status, step, message, context: scope }) => context.experimental_emitSignal('runtimeProgress', { platform, status, step, message, context: scope }),
      }),
    })); }
    catch (error) { await logKimiRuntime(root, context.signal, log); throw error; }
  },
  async kimiRefreshCatalog({ diagnosticId }, context) {
    const log = kimiDiagnostics(diagnosticId ?? randomUUID(), 'host', event => context.experimental_emitSignal('kimiDiagnostic', event));
    return refreshKimiCatalog(await profilePath(context.experimental_paths.dataDir, 'kimi-cc'), context.signal, log);
  },
  async kimiReplaceKey({ apiKey, diagnosticId }, context) {
    const log = kimiDiagnostics(diagnosticId ?? randomUUID(), 'host', event => context.experimental_emitSignal('kimiDiagnostic', event));
    const root = await profilePath(context.experimental_paths.dataDir, 'kimi-cc');
    try { await kimiStep(log, 'key-replace', () => replaceKimiKey(root, apiKey, context.signal, fetch, log)); }
    finally { await logKimiRuntime(root, context.signal, log); }
    return null;
  },
  checkInstalledCodexHooks(receipt, context) {
    return checkInstalledCodexHooks(receipt, context.signal, dirname(context.experimental_paths.dataDir));
  },
  async automaticHooks(input, context) { return nativeHookAutomatic(input, context.signal); },
  async setupHarness({ provider, executable, args, install }, context): Promise<SetupPackageResult> {
    const { dataDir } = context.experimental_paths;
    const { signal } = context;
    if (provider === 'pi') stockPiEnvironment();
    const target = { provider, executable, args, cwd: homedir() };
    const inspect = () => maintainHarness(target, { install: false, update: false, trust: false }, signal);
    const result = await inspect();
    if (result.state !== 'skipped') return { state: 'installed', message: 'Пакет svaib установлен.' };
    if (provider === 'pi' && result.reason === 'damaged')
      return { state: 'blocked', message: 'В Pi найден неполный пакет svaib. Мастер не менял существующую установку.' };
    if (!result.reason) return { state: 'blocked', message: result.message };
    if (!install) return { state: 'missing', message: result.message };
    const { view } = await prepareComputerRuntime(dataDir, signal, {
      context: { provider, action: 'setup', hooks: false, packageGit: true },
    });
    if (view.status !== 'ready') return { state: 'blocked', message: view.message };
    const env = toolchain.environment();
    const path = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
    const runtimeEnv = view.git ? { PATH: dirname(view.git) + (process.platform === 'win32' ? ';' : ':') + path } : undefined;
    const applied = await maintainHarness(target, { install: true, update: result.reason === 'damaged', trust: false }, signal, { runtimeEnv });
    if (applied.state === 'skipped') return { state: applied.reason ? 'missing' : 'blocked', message: applied.message };
    const checked = await inspect();
    return checked.state !== 'skipped' ? { state: 'installed', message: 'Пакет svaib установлен.' }
      : { state: checked.reason ? 'missing' : 'blocked', message: checked.message };
  },
  async harnessMaintain({ target, options }, context) {
    return maintainHarness(target, options, context.signal,
      { legacyPluginRoot: dirname(context.experimental_paths.dataDir), persistentRoot: standaloneRoot() });
  },
  async openLogin({ url }) {
    const configured = process.env.BROWSER;
    const executable = configured && !/\s/.test(configured) ? configured
      : process.platform === 'darwin' ? '/usr/bin/open'
      : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
    const args = process.platform === 'win32' && executable === 'rundll32.exe' ? ['url.dll,FileProtocolHandler', url] : [url];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, args, { detached: true, stdio: 'ignore', shell: false });
      child.once('error', () => reject(new Error('Не удалось открыть браузер для входа.')));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return null;
  },
} });
