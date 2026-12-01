import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { experimental_spawnPortableProcess as spawnPortable, experimental_killPortableProcess as killPortable } from '@get-bb/plugin-sdk/provider-bridge';
import type { NativePiRegistration } from './kimi-pi-contract';
import { autoRouterModel, piAutoRouterId, piAutoRouterModel, type AutoRouterTier, type PiOpenRouterCheck } from './pi-openrouter-contract';
import { readPiOpenRouterCheck, type PiOpenRouterOptions } from './pi-openrouter-profile';

const stateId = 'svaib-auto-state';
const platformVariables = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT']);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function piLoadedAutoTier(line: string, tier: AutoRouterTier): boolean | undefined {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return undefined; }
  if (!isObject(event) || event.type !== 'response' || event.command !== 'get_state' || event.id !== stateId) return undefined;
  const model = isObject(event.data) ? event.data.model : null;
  if (event.success !== true || !isObject(model) || model.provider !== 'openrouter' || model.id !== piAutoRouterId
    || model.reasoning !== false || model.api !== 'openai-completions' || !isObject(model.samplingParams)
    || model.samplingParams.model !== autoRouterModel) return false;
  const plugins = model.samplingParams.plugins;
  if (!Array.isArray(plugins)) return false;
  const router = plugins.filter(item => isObject(item) && item.id === 'auto-router');
  return router.length === 1 && router[0].cost_tier === tier;
}

/** Run only get_state. This process never receives a prompt or any real credentials. */
async function inspectLoadedModel(pi: NativePiRegistration, tier: AutoRouterTier, cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => platformVariables.has(key.toUpperCase())));
  return new Promise<boolean | null>(resolve => {
    const child = spawnPortable({ command: pi.command, args: [...pi.args, '--mode', 'rpc', '--no-session', '--no-extensions',
      '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-tools', '--model', piAutoRouterModel, '--thinking', 'off'],
    cwd, env: { ...env, HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, TMPDIR: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let result: boolean | null = null, buffer = '', total = 0, stopping = false, settled = false;
    let cleanup: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(cleanup); signal.removeEventListener('abort', stop);
      resolve(result);
    };
    const stop = () => {
      if (settled || stopping) return;
      stopping = true;
      child.stdin?.destroy();
      try {
        if (process.platform !== 'win32' && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        } else killPortable(child, 'SIGKILL');
      } catch { /* Bounded close below. */ }
      cleanup = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); finish(); }, 750);
    };
    const timer = setTimeout(stop, 10_000);
    child.stderr?.on('data', () => {}); // Do not log model metadata or configuration errors.
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopping) return;
      total += chunk.length;
      if (total > 128 * 1024) { stop(); return; }
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const parsed = piLoadedAutoTier(line, tier);
        if (parsed === undefined) continue;
        result = parsed;
        stop();
        break;
      }
    });
    child.once('error', finish);
    child.once('close', finish);
    child.stdin?.on('error', stop);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    else child.stdin?.write(JSON.stringify({ id: stateId, type: 'get_state' }) + '\n');
  });
}

/** Verify the saved route locally. OpenRouter access is checked in a real user chat. */
export async function verifyPiOpenRouter(tempDir: string, tier: AutoRouterTier, signal: AbortSignal, options: PiOpenRouterOptions = {}): Promise<PiOpenRouterCheck> {
  const check = await readPiOpenRouterCheck(tier, signal, options);
  if (!check) return 'configuration';
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tempDir, 'pi-auto-check-'));
  try {
    await writeFile(join(cwd, 'models.json'), check.models, { mode: 0o600, flag: 'wx' });
    await writeFile(join(cwd, 'auth.json'), JSON.stringify({ openrouter: { type: 'api_key', key: 'svaib-offline-probe' } }),
      { mode: 0o600, flag: 'wx' });
    const loaded = await inspectLoadedModel(check.launch, tier, cwd, signal);
    signal.throwIfAborted();
    if (loaded === null) return 'failed';
    return loaded ? 'loaded' : 'configuration';
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
