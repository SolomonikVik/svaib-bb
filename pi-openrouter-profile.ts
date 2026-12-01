import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { discoverNativePi, nativePiDirectory, probeNativePiVersion, type NativePiOptions } from './kimi-pi-native';
import { autoRouterModel, autoRouterTierSchema, minimumAutoRouterPiVersion, piAutoOverrideNames, piOpenRouterInput, piAutoRouterId, piAutoRouterModel } from './pi-openrouter-contract';
import type { AutoRouterTier, PiOpenRouterInput, PiOpenRouterStatus } from './pi-openrouter-contract';

type Json = Record<string, unknown>;
type Snapshot = { path: string; raw: Buffer | null; data: Json };
type ProfileFile = 'models' | 'auth' | 'settings';
export type PiOpenRouterOptions = Pick<NativePiOptions, 'agentDir' | 'env' | 'resolveRegistration' | 'probeVersion'> & {
  environmentCredential?: boolean;
  beforeWrite?: (file: ProfileFile) => void | Promise<void>;
};
const problem = () => new Error('PI_AUTO_PROFILE');
const routerPluginId = 'auto-router';
const defaultBaseUrl = 'https://openrouter.ai/api/v1';

function directoryFor(options: PiOpenRouterOptions) {
  const env = options.env ?? process.env;
  if (piAutoOverrideNames.some(name => env[name])) throw new Error('PI_AUTO_OVERRIDE');
  return nativePiDirectory(options);
}

function object(value: unknown): Json {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem();
  return value as Json;
}

async function regular(path: string, directory = false) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('PI_AUTO_LINK');
    if (directory ? !info.isDirectory() : !info.isFile() || info.size > 1024 * 1024) throw problem();
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function snapshot(path: string): Promise<Snapshot> {
  const raw = await regular(path) ? await readFile(path) : null;
  try { return { path, raw, data: raw ? object(JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))) : {} }; }
  catch { throw problem(); }
}
async function publish(before: Snapshot, next: Json, signal: AbortSignal) {
  if (JSON.stringify(before.data) === JSON.stringify(next)) return;
  const temporary = before.path + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    const current = await snapshot(before.path);
    signal.throwIfAborted();
    if (before.raw === null ? current.raw !== null : !current.raw?.equals(before.raw)) throw problem();
    await rename(temporary, before.path);
  } finally { await rm(temporary, { force: true }); }
}

function router(models: Json) {
  const providers = object(models.providers), provider = object(providers.openrouter);
  const baseUrls = [defaultBaseUrl, 'https://eu.openrouter.ai/api/v1'];
  if (provider.baseUrl !== undefined && (typeof provider.baseUrl !== 'string' || !baseUrls.includes(provider.baseUrl.replace(/\/$/, '')))
    || provider.api !== undefined && provider.api !== 'openai-completions'
    || provider.models !== undefined && (!Array.isArray(provider.models) || provider.models.some(model => object(model).id === piAutoRouterId))) throw problem();
  const overrides = object(provider.modelOverrides), model = object(overrides[piAutoRouterId]);
  const sampling = object(model.samplingParams);
  const off = object(object(model.samplingParamsByThinkingLevel).off);
  // Do not silently displace a hand-configured transport or request routing.
  if ('model' in sampling && sampling.model !== autoRouterModel
    || ['reasoning', 'reasoning_effort'].some(key => key in sampling)
    || ['model', 'reasoning', 'reasoning_effort', 'plugins'].some(key => key in off)) throw problem();
  if (sampling.plugins !== undefined && !Array.isArray(sampling.plugins)) throw problem();
  const plugins = (sampling.plugins ?? []) as unknown[];
  const configured = plugins.map(object).filter(item => item.id === routerPluginId);
  if (configured.length > 1) throw problem();
  const tier = autoRouterTierSchema.safeParse(configured[0]?.cost_tier);
  return { providers, provider, overrides, model, sampling, plugins, configured: configured[0], tier: tier.success ? tier.data : null };
}

function credential(auth: Json, provider: Json, options: PiOpenRouterOptions): PiOpenRouterStatus['credential'] {
  const found = object(auth.openrouter);
  if (found.type === 'api_key' && typeof found.key === 'string' && found.key.trim()) {
    return found.key.startsWith('!') || found.key.startsWith('$') ? 'external' : 'key';
  }
  if (found.type === 'oauth' || options.environmentCredential || (options.env ?? process.env).OPENROUTER_API_KEY
    || typeof provider.apiKey === 'string' && provider.apiKey.trim()) return 'external';
  if (auth.openrouter !== undefined) throw problem();
  return 'missing';
}

async function registration(directory: string, signal: AbortSignal, options: PiOpenRouterOptions) {
  const launch = await (options.resolveRegistration ?? discoverNativePi)(directory, signal);
  if (!launch) return { launch, pi: 'missing' } as const;
  const version = await (options.probeVersion ?? probeNativePiVersion)(launch, signal).catch(() => {
    signal.throwIfAborted();
    throw new Error('PI_AUTO_EXECUTABLE');
  });
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const expected = minimumAutoRouterPiVersion.split('.').map(Number);
  const difference = match?.slice(1).map((value, index) => Number(value) - expected[index]).find(value => value !== 0) ?? 0;
  const pi = match && difference >= 0 ? 'ready' : 'update';
  return { launch, pi } as const;
}
async function profile(directory: string, options: PiOpenRouterOptions) {
  await regular(directory, true);
  const auth = await snapshot(join(directory, 'auth.json'));
  const models = await snapshot(join(directory, 'models.json'));
  const settings = await snapshot(join(directory, 'settings.json'));
  if (settings.data.enabledModels !== undefined && (!Array.isArray(settings.data.enabledModels)
    || !settings.data.enabledModels.every(model => typeof model === 'string'))) throw problem();
  const auto = router(models.data);
  return { auth, models, settings, auto, credential: credential(auth.data, auto.provider, options) };
}

export async function inspectPiOpenRouter(signal: AbortSignal, options: PiOpenRouterOptions = {}): Promise<PiOpenRouterStatus> {
  const directory = directoryFor(options);
  const current = await profile(directory, options);
  const { pi } = await registration(directory, signal, options);
  return { pi, credential: current.credential, tier: current.auto.tier };
}

export async function applyPiOpenRouter(input: PiOpenRouterInput, signal: AbortSignal, options: PiOpenRouterOptions = {}): Promise<PiOpenRouterStatus> {
  const setup = piOpenRouterInput.parse(input);
  const directory = directoryFor(options);
  await profile(directory, options); // Fail before creating files on malformed or unsupported profiles.
  const { pi } = await registration(directory, signal, options);
  if (pi !== 'ready') throw new Error('PI_AUTO_VERSION');
  signal.throwIfAborted();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await regular(directory, true);
  const releases: Array<() => Promise<void>> = [];
  let compromised = false;
  const checked = () => {
    signal.throwIfAborted();
    if (compromised) throw new Error('PI_AUTO_LOCKED');
  };
  try {
    // Match the auth/models lock paths used by the native Pi/Kimi setup.
    for (const name of ['auth.json', 'models.json', 'settings.json']) {
      try {
        releases.push(await lockfile.lock(join(directory, name), { realpath: false, retries: 0, stale: 30_000, update: 5_000,
          onCompromised: () => { compromised = true; } }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ELOCKED') throw new Error('PI_AUTO_LOCKED');
        throw error;
      }
    }
    const current = await profile(directory, options);
    if (current.credential === 'missing' && !setup.apiKey) throw new Error('PI_AUTO_KEY');
    if (setup.replaceKey && current.credential !== 'key') throw new Error('PI_AUTO_KEY');
    if (setup.apiKey && current.credential !== 'missing' && !setup.replaceKey) throw new Error('PI_AUTO_KEY_EXISTS');
    const { auto } = current;
    const nextPlugin = { ...auto.configured, id: routerPluginId, cost_tier: setup.tier };
    const plugins = auto.configured ? auto.plugins.map(item => object(item).id === routerPluginId ? nextPlugin : item) : [...auto.plugins, nextPlugin];
    const models = { ...current.models.data, providers: { ...auto.providers, openrouter: { ...auto.provider, modelOverrides: {
      ...auto.overrides, [piAutoRouterId]: { ...auto.model, reasoning: false, samplingParams: { ...auto.sampling, model: autoRouterModel, plugins } },
    } } } };
    const settings = { ...current.settings.data };
    if (setup.makeDefault) {
      settings.defaultProvider = 'openrouter';
      settings.defaultModel = piAutoRouterId;
    }
    if (Array.isArray(settings.enabledModels) && settings.enabledModels.length && !settings.enabledModels.includes(piAutoRouterModel)) {
      settings.enabledModels = [...settings.enabledModels, piAutoRouterModel];
    }
    async function commit(file: ProfileFile, next: Json) {
      await options.beforeWrite?.(file);
      checked();
      await publish(current[file], next, signal);
    }
    await commit('models', models);
    let access = current.credential;
    if (setup.apiKey && (access === 'missing' || setup.replaceKey)) {
      // New credentials are scoped to the Pi profile, not the media plugin.
      const openrouter = { type: 'api_key', key: setup.apiKey };
      await commit('auth', { ...current.auth.data, openrouter });
      access = 'key';
    }
    // Do not switch new chats to Auto before its credential has been saved.
    await commit('settings', settings);
    return { pi, credential: access, tier: setup.tier };
  } finally {
    for (const release of releases.reverse()) await release().catch(() => {});
  }
}

/** Only the model configuration, with credentials redacted, reaches the offline resolver. */
export async function readPiOpenRouterCheck(tier: AutoRouterTier, signal: AbortSignal, options: PiOpenRouterOptions = {}) {
  const directory = directoryFor(options);
  await regular(directory, true);
  const models = await snapshot(join(directory, 'models.json'));
  const auto = router(models.data);
  if (!models.raw || auto.tier !== tier || auto.model.reasoning !== false || auto.sampling.model !== autoRouterModel) return null;
  const { launch, pi } = await registration(directory, signal, options);
  if (!launch || pi !== 'ready') throw new Error('PI_AUTO_VERSION');
  // Retain the structure Pi validates, including malformed entries, without
  // carrying real keys, secret headers or shell-backed credentials to the child.
  const offlineModels = JSON.stringify(models.data, (key, value: unknown) => {
    if (key === 'apiKey' && typeof value === 'string') return 'svaib-offline-probe';
    if (key === 'headers' && value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, typeof item === 'string' ? 'svaib-offline-probe' : item]));
    }
    return value;
  });
  return { launch, models: offlineModels };
}
