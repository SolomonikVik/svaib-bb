import { mkdir, readFile, readdir, lstat, writeFile } from 'node:fs/promises';
import { join, win32, isAbsolute, dirname, basename } from 'node:path';
import { experimental_hostToolchain as toolchain } from '@get-bb/plugin-sdk/process';
import { ensureWindowsNode, discoverWindowsNode, runWindowsNodeCommand, type WindowsNode } from './windows-node';
import { verifyKimiRuntime } from './kimi-runtime-diagnostics';
import { ADAPTER, validateProvision } from './scripts/setup-kimi-cc.mjs';
import { ensureKimiRuntime } from './kimi-runtime';
import { runtimeViewSchema, requirementsFor, type RuntimeView, type RuntimeContext, type RuntimeRequirement } from './runtime-contract';
export { runtimeViewSchema, type RuntimeView } from './runtime-contract';

const jobs = new Map<string, { scope: string; result: Promise<RuntimeView>; cancel: AbortController }>();
const variable = (env: NodeJS.ProcessEnv, name: string) => Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
const safeResolve = (name: string) => { try { return toolchain.resolve(name); } catch { return null; } };
// Read an old installation hint during upgrades; never use it as proof.
async function savedPython(root: string) {
  for (const [name, key] of [['environment.json', 'SVAIB_PYTHON'], ['status.json', 'python']]) {
    try {
      const value = JSON.parse(await readFile(join(root, name), 'utf8'))?.[key];
      if (typeof value === 'string' && win32.isAbsolute(value)) return value;
    } catch { /* Not prepared by the older version. */ }
  }
}
export type RuntimePreparationOptions = {
  platform?: string; env?: NodeJS.ProcessEnv; resolve?: typeof safeResolve; run?: typeof runWindowsNodeCommand;
  refresh?: () => Promise<void>; node?: (signal: AbortSignal) => Promise<WindowsNode | null>;
  discoverNode?: (signal: AbortSignal) => Promise<WindowsNode | null>;
  portable?: (signal: AbortSignal) => Promise<WindowsNode>; portableNode?: boolean;
  context?: RuntimeContext; legacyRoot?: string; progress?: (view: RuntimeView) => void;
};
const pythonCode = "import sys,json;assert sys.version_info >= (3,10);print(json.dumps({'executable':sys.executable,'version':sys.version.split()[0]}))";
function pythonOutput(output: string | null): { executable: string; version: string } | undefined {
  try {
    const value = JSON.parse(output ?? 'null');
    if (typeof value?.executable === 'string' && typeof value.version === 'string') return value;
  } catch { /* Not Python's response. */ }
}
const windowsPath = (path: string) => win32.normalize(path).toLowerCase();
/** Safe factual probe. Does not install, write shims/status, or ask a model. */
export async function inspectRuntime(root: string, context: RuntimeContext | null = null,
  signal: AbortSignal = new AbortController().signal, options: RuntimePreparationOptions = {}): Promise<RuntimeView> {
  // Refreshing discovery is safe and lets a manual install become visible without CLI retry.
  await (options.refresh ?? (() => toolchain.refresh()))().catch(() => { signal.throwIfAborted(); });
  const platform = options.platform ?? process.platform, env = options.env ?? toolchain.environment();
  const resolve = options.resolve ?? safeResolve, run = options.run ?? runWindowsNodeCommand;
  const requirements = requirementsFor(context, platform);
  const view: RuntimeView = { platform, status: 'idle', step: 'probe', message: 'Проверяю компоненты компьютера.',
    requirements, missing: [], versions: {}, ...(context ? { context } : {}) };
  const bin = join(root, 'bin'), shim = join(bin, 'python3.cmd');
  const isFile = (path: string) => lstat(path).then(info => info.isFile(), () => false);
  const hasShim = platform === 'win32' && await isFile(shim);
  const probeEnv = { ...env };
  if (hasShim) {
    for (const key of Object.keys(probeEnv)) if (key.toLowerCase() === 'path') delete probeEnv[key];
    probeEnv.PATH = [bin, variable(env, 'PATH') ?? ''].join(';');
  }
  async function probe(executable: string | null | undefined, args: string[], pattern: RegExp) {
    if (!executable || (platform === 'win32' && /[\\/]WindowsApps[\\/]/i.test(executable))) return null;
    try { const result = await run(executable, args, signal, { timeoutMs: 10_000, capture: true, env: probeEnv });
      return result.code === 0 && pattern.test(result.output.trim()) ? result.output.trim() : null;
    } catch { signal.throwIfAborted(); return null; }
  }
  function missing(requirement: RuntimeRequirement) { if (!view.missing!.includes(requirement)) view.missing!.push(requirement); }
  function usesSelectedPython(output: string | null) {
    const actual = pythonOutput(output)?.executable;
    return actual && view.python && windowsPath(actual) === windowsPath(view.python);
  }
  if (requirements.includes('python')) {
    const candidates = platform === 'win32'
      ? [variable(env, 'SVAIB_PYTHON'), await savedPython(root), options.legacyRoot && await savedPython(options.legacyRoot), resolve('python.exe'), resolve('python3')]
      : [resolve('python3')];
    if (platform === 'win32') {
      const answer = await probe(resolve('py.exe'), ['-3', '-c', 'import sys;print(sys.executable)'], /\S/); if (answer) candidates.push(answer);
      for (const parent of [variable(env, 'LOCALAPPDATA') && win32.join(variable(env, 'LOCALAPPDATA')!, 'Programs', 'Python'), variable(env, 'ProgramFiles')]) {
        if (!parent) continue;
        try { for (const name of await readdir(parent)) if (/^Python3\d+$/i.test(name)) candidates.push(win32.join(parent, name, 'python.exe')); } catch { /* optional location */ }
      }
    }
    for (const candidate of [...new Set(candidates)]) {
      const answer = pythonOutput(await probe(candidate, ['-c', pythonCode], /^\{/));
      if (answer) {
        view.python = answer.executable; view.versions!.python = answer.version; break;
      }
    }
    if (!view.python) missing('python');
    else {
      probeEnv.SVAIB_PYTHON = view.python;
      // Common preparation publishes both names for the same native Python.
      if (platform === 'win32' && context?.provider !== 'pi') {
        const launcher = hasShim ? shim : context ? resolve('python3') : null;
        if (!usesSelectedPython(await probe(launcher, ['-c', pythonCode], /^\{/))
          || (!context && !await isFile(join(bin, 'python3')))) missing('python');
      }
    }
  }
  if (requirements.includes('bash')) {
    // An explicitly selected CC Bash is usable without making git.exe a dispatch dependency.
    for (const bash of [variable(env, 'CLAUDE_CODE_GIT_BASH_PATH')]) {
      if (bash && await probe(bash, ['-c', 'printf svaib-bash-ok'], /^svaib-bash-ok$/)) { view.bash = bash; break; }
    }
    const bases = ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)'].map(name => variable(env, name)).filter((value): value is string => !!value);
    const gits = [resolve('git.exe'), ...bases.map(base => win32.join(base, 'Git', 'cmd', 'git.exe'))];
    for (const git of view.bash ? [] : [...new Set(gits)]) {
      const version = await probe(git, ['--version'], /^git version /); if (!git || !version) continue;
      const base = win32.dirname(win32.dirname(git));
      for (const bash of [variable(env, 'CLAUDE_CODE_GIT_BASH_PATH'), win32.join(base, 'bin', 'bash.exe'), win32.join(base, 'usr', 'bin', 'bash.exe')]) {
        if (bash && await probe(bash, ['-c', 'printf svaib-bash-ok'], /^svaib-bash-ok$/)) { view.git = git; view.bash = bash; view.versions!.git = version; break; }
      }
      if (view.bash) break;
    }
    if (!view.bash) missing('bash');
    else if (view.python) {
      // Exercise the actual shell lookup used by CC's python3 hook command.
      if (!usesSelectedPython(await probe(view.bash, ['-c', `python3 -c '${pythonCode.replaceAll("'", "'\\''")}'`], /^\{/))) missing('python');
    }
  }
  if (requirements.includes('git') && !view.git) {
    const gitPaths = platform === 'win32'
      ? ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)'].map(name => variable(env, name)).filter((value): value is string => !!value)
        .map(base => win32.join(base, 'Git', 'cmd', 'git.exe')) : [];
    for (const git of [resolve(platform === 'win32' ? 'git.exe' : 'git'), ...gitPaths]) {
      const version = await probe(git, ['--version'], /^git version /);
      if (git && version) { view.git = git; view.versions!.git = version; break; }
    }
    if (!view.git) missing('git');
  }
  if (requirements.includes('node') || requirements.includes('npm') || requirements.includes('bb')) {
    const node = await (options.discoverNode ?? (async () => platform === 'win32'
      ? (await discoverWindowsNode(signal, probeEnv, run)).runtime : null))(signal);
    if (node) {
      view.node = node.executable; view.npmCli = node.npmCli; view.versions!.node = node.version;
      const npm = await probe(node.executable, [node.npmCli, '--version'], /^\d+\.\d+\.\d+$/);
      if (npm) view.versions!.npm = npm; else if (requirements.includes('npm')) missing('npm');
    } else { if (requirements.includes('node')) missing('node'); if (requirements.includes('npm')) missing('npm'); }
  }
  if (requirements.includes('bb')) {
    const bb = resolve('bb') || env.BB_CLI_LAUNCHER || env.BB_CLI || resolve('bb.cmd') || resolve('bb.exe');
    const script = bb && ((platform === 'win32' && win32.extname(bb) === '') || /\.(?:c|m)?js$/i.test(bb));
    if (script && !view.node) {
      const candidate = resolve('node') ?? resolve('node.exe');
      const value = await probe(candidate, ['-p', 'JSON.stringify({version:process.versions.node,electron:!!process.versions.electron})'], /^\{/);
      try { const parsed = JSON.parse(value ?? '{}'); if (candidate && !parsed.electron && Number(parsed.version?.split('.')[0]) >= 22) { view.node = candidate; view.versions!.node = parsed.version; } } catch { /* no usable JS runtime */ }
    }
    const version = await probe(script ? view.node : bb, script ? [bb!, '--version'] : ['--version'], /\d+\.\d+\.\d+/);
    if (!version) missing('bb'); else view.versions!.bb = version;
  }
  if (requirements.includes('launcher') && context) {
    const executable = context.executable ?? resolve(context.provider === 'codex' ? 'codex' : 'claude');
    const version = await probe(executable, [...(context.args ?? []), '--version'], /\d+\.\d+/);
    if (!version) missing('launcher');
    else {
      view.versions!.launcher = version;
      // ACP's own --version does not touch the wrapped Claude executable.
      // For our marker-owned wrapper, probe that native consumer as well.
      if (context.provider === 'acp-claude-kimi' && context.args?.[0] && basename(context.args[0]) === 'launch.mjs') {
        const profileRoot = dirname(context.args[0]); let owner: { schema?: unknown; adapter?: unknown; nodeExecutable?: unknown } | null = null;
        try {
          const marker = join(profileRoot, 'setup-owner.json'); const info = await lstat(marker);
          if (!info.isSymbolicLink() && info.isFile() && info.size <= 262144) owner = JSON.parse(await readFile(marker, 'utf8'));
        } catch { /* A foreign launcher is checked through its own --version only. */ }
        if (owner?.schema === 1 && owner.adapter === ADAPTER && owner.nodeExecutable === executable) {
          try { await validateProvision(profileRoot); await verifyKimiRuntime(profileRoot, executable!, signal, () => {}); }
          catch { signal.throwIfAborted(); missing('launcher'); }
        }
      }
    }
  }
  view.status = view.missing!.length ? 'failed' : 'ready'; view.step = view.missing![0] ?? 'ready';
  view.message = view.status === 'ready' ? 'Необходимые компоненты работают.'
    : !context && platform === 'win32' ? 'Нужно подготовить компоненты, отмеченные ниже.'
    : !context ? (view.python ? 'Python найден, но общий запуск для хуков ещё не настроен.' : 'Не найден Python 3.10 или новее.')
    : `Не работают необходимые компоненты: ${view.missing!.join(', ')}. Открой настройки svaib → Подготовка компьютера.`;
  return view;
}

/** Install only missing components. A retry always starts with a fresh probe. */
export function prepareRuntime(root: string, signal: AbortSignal, options: RuntimePreparationOptions = {}): Promise<RuntimeView> {
  const scope = JSON.stringify([options.context ?? null, !!options.portableNode]);
  const running = jobs.get(root);
  if (running) return running.scope === scope ? running.result : Promise.resolve({
    platform: options.platform ?? process.platform, status: 'failed', step: 'busy',
    message: 'На компьютере уже идёт другая подготовка. Дождись её завершения и повтори.',
  });
  const cancel = new AbortController();
  const result = prepare(root, AbortSignal.any([signal, cancel.signal]), options).finally(() => jobs.delete(root));
  jobs.set(root, { scope, result, cancel });
  return result;
}

export async function cancelRuntime(root: string) {
  const job = jobs.get(root);
  job?.cancel.abort();
  return job?.result ?? inspectRuntime(root);
}

async function prepare(root: string, signal: AbortSignal, options: RuntimePreparationOptions): Promise<RuntimeView> {
  const platform = options.platform ?? process.platform, env = options.env ?? toolchain.environment();
  const resolve = options.resolve ?? safeResolve, run = options.run ?? runWindowsNodeCommand;
  const inspect = (extra: RuntimePreparationOptions = {}) => inspectRuntime(root, options.context ?? null, signal, { ...options, ...extra });
  let view: RuntimeView = { platform, status: 'idle', step: 'probe', message: '' };
  const progress = (step: string, message: string) => options.progress?.({ ...view, status: 'preparing', step, message });
  async function install(step: string, id: string, name: string) {
    const winget = resolve('winget.exe');
    if (!winget) throw new Error(`WinGet недоступен. Установи ${name} вручную и проверь компоненты снова.`);
    progress(step, `Устанавливаю ${name}. Если Windows покажет системный запрос, подтверди его.`);
    await run(winget, ['install', '--id', id, '--exact', '--source', 'winget', '--no-upgrade', '--silent',
      '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'], signal, { timeoutMs: 10 * 60_000, env });
    signal.throwIfAborted();
    view = await inspect();
  }
  try {
    view = await inspect();
    if (platform !== 'win32') return view; // Standard python3 from PATH; no private launcher on POSIX.
    if (view.requirements!.includes('python') && !view.python) await install('python', 'Python.Python.3.13', 'Python');
    if (view.python && (options.context || view.missing!.includes('python'))) {
      progress('python', 'Настраиваю общий запуск Python для хуков…');
      await writeWindowsPythonLaunchers(root, view.python);
      view = await inspect();
    }
    if (view.missing!.includes('bash') || view.missing!.includes('git')) await install('git', 'Git.Git', 'Git for Windows с Git Bash');
    let node: WindowsNode | null = null;
    if (view.missing!.includes('node') || view.missing!.includes('npm')) {
      progress('node', 'Устанавливаю Node.js и npm. Если Windows покажет системный запрос, подтверди его.');
      node = options.portableNode
        ? await (options.portable ?? (signal => ensureKimiRuntime(join(root, 'portable', 'runtime'), signal, { forceManaged: true })))(signal)
        : await (options.node ?? (signal => ensureWindowsNode(signal)))(signal);
      if (!node) throw new Error('Нужен Node.js 22+ с npm. Установи его и проверь компоненты снова.');
    }
    signal.throwIfAborted();
    progress('verify', 'Повторно проверяю компоненты…');
    return await inspect(node ? { discoverNode: async () => node } : {});
  } catch (error) {
    return { ...view, status: 'failed', ...(signal.aborted ? { step: 'cancelled' } : {}), message: signal.aborted ? 'Подготовка остановлена. Можно проверить компоненты снова.'
      : error instanceof Error ? error.message : 'Не удалось подготовить компьютер. Проверь компоненты и повтори.' };
  }
}

async function writeWindowsPythonLaunchers(root: string, python: string) {
  if (!isAbsolute(root)) throw new Error('Нужна абсолютная папка подготовки компьютера.');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const bin = join(root, 'bin');
  for (const path of [root, bin, join(bin, 'python3'), join(bin, 'python3.cmd')]) {
    const info = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    if (info?.isSymbolicLink()) throw new Error('Путь запуска Python стал ссылкой. Файлы не изменены.');
  }
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const quoted = python.replaceAll('\\', '/').replaceAll("'", "'\\''");
  await writeFile(join(bin, 'python3'), `#!/bin/sh\nexec '${quoted}' "$@"\n`, { mode: 0o700 });
  // With CREATE_NO_WINDOW, set UTF-8 before cmd reads a Unicode executable path.
  await writeFile(join(bin, 'python3.cmd'),
    '@chcp 65001 >nul\r\n@setlocal DisableDelayedExpansion\r\n@"' + python.replaceAll('%', '%%') + '" %*\r\n');
}
