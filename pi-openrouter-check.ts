import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { piAutoRouterId, piAutoRouterModel, type PiOpenRouterCheck } from './pi-openrouter-contract';
import { matchesAutoRouterModes, readPiOpenRouterCheck, type PiOpenRouterOptions } from './pi-openrouter-profile';
import { isPiProbeObject as isObject, piProbeCredential, runPiProbe } from './pi-openrouter-probe';

const stateId = 'svaib-auto-state';

export function piLoadedAutoModes(line: string): boolean | undefined {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return undefined; }
  if (!isObject(event) || event.type !== 'response' || event.command !== 'get_state' || event.id !== stateId) return undefined;
  const model = isObject(event.data) ? event.data.model : null;
  return event.success === true && isObject(model) && model.provider === 'openrouter' && model.id === piAutoRouterId
    && model.api === 'openai-completions' && matchesAutoRouterModes(model);
}

/** Verify the saved route locally. OpenRouter access is checked in a real user chat. */
export async function verifyPiOpenRouter(tempDir: string, signal: AbortSignal, options: PiOpenRouterOptions = {}): Promise<PiOpenRouterCheck> {
  const check = await readPiOpenRouterCheck(signal, options);
  if (!check) return 'configuration';
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tempDir, 'pi-auto-check-'));
  try {
    await writeFile(join(cwd, 'models.json'), check.models, { mode: 0o600, flag: 'wx' });
    await writeFile(join(cwd, 'auth.json'), JSON.stringify({ openrouter: { type: 'api_key', key: piProbeCredential } }),
      { mode: 0o600, flag: 'wx' });
    const loaded = await runPiProbe(check.launch, cwd, signal, {
      args: ['--model', piAutoRouterModel, '--thinking', 'medium'],
      request: { id: stateId, type: 'get_state' }, read: piLoadedAutoModes,
    });
    signal.throwIfAborted();
    if (loaded === null) return 'failed';
    return loaded ? 'loaded' : 'configuration';
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
