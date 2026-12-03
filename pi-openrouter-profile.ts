import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import lockfile from 'proper-lockfile';
import { discoverNativePi, nativePiDirectory, probeNativePiVersion, type NativePiOptions } from './kimi-pi-native';
import { autoRouterModel, autoRouterEffortMap, autoRouterTiers, autoRouterTierSchema, minimumAutoRouterPiVersion, piAutoOverrideNames, piOpenRouterInput, piAutoRouterId } from './pi-openrouter-contract';
import type { AutoRouterTier, PiOpenRouterInput, PiOpenRouterStatus } from './pi-openrouter-contract';
import { redactPiModels } from './pi-openrouter-probe';
import { openRouterAutoScope, readNativePiScope } from './pi-openrouter-scope';

type Json = Record<string, unknown>;
type Snapshot = { path: string; raw: Buffer | null; data: Json };
type ProfileFile = 'models' | 'auth' | 'settings';
export type PiOpenRouterOptions = Pick<NativePiOptions, 'agentDir' | 'env' | 'resolveRegistration' | 'probeVersion'> & {
  environmentCredential?: boolean;
  beforeWrite?: (file: ProfileFile) => void | Promise<void>;
};
type PiOpenRouterApplyOptions = PiOpenRouterOptions & {
  tempDir: string;
  credentialNames?: readonly string[];
  resolveScope?: typeof readNativePiScope;
};
const problem = () => new Error('PI_AUTO_PROFILE');
const routerPluginId = 'auto-router';
const defaultBaseUrl = 'https://openrouter.ai/api/v1';
// Pi exposes the picker via thinking levels. Its OpenRouter serializer would
// also send reasoning, even with supportsReasoningEffort disabled, unless the
// generic format is used for this particular model.
const autoCompat = { thinkingFormat: 'openai', supportsReasoningEffort: false } as const;
const owns = (object: Json, key: string) => Object.hasOwn(object, key);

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
  const effort = object(model.thinkingLevelMap), compat = object(model.compat);
  const byLevel = object(model.samplingParamsByThinkingLevel);
  // Do not silently displace a hand-configured transport or request routing.
  if ('model' in sampling && sampling.model !== autoRouterModel
    || ['reasoning', 'reasoning_effort'].some(key => key in sampling)
    || Object.entries(autoRouterEffortMap).some(([key, value]) => owns(effort, key) && effort[key] !== value
      && !(key === 'minimal' && effort[key] === null))
    || Object.entries(autoCompat).some(([key, value]) => owns(compat, key) && compat[key] !== value)) throw problem();
  if (sampling.plugins !== undefined && !Array.isArray(sampling.plugins)) throw problem();
  const plugins = (sampling.plugins ?? []) as unknown[];
  const configured = plugins.map(object).filter(item => item.id === routerPluginId);
  if (configured.length > 1) throw problem();
  const tier = autoRouterTierSchema.safeParse(configured[0]?.cost_tier);
  if (configured[0] && owns(configured[0], 'cost_tier') && !tier.success) throw problem();
  const fallback = tier.success ? tier.data : 'medium';
  const pluginsFor = (cost_tier: AutoRouterTier) => {
    const route = { ...configured[0], id: routerPluginId, cost_tier };
    return configured.length ? plugins.map(item => object(item).id === routerPluginId ? route : item) : [...plugins, route];
  };
  for (const [level, value] of Object.entries(byLevel)) {
    const params = object(value), parsed = autoRouterTierSchema.safeParse(level);
    const route = parsed.success ? parsed.data : level === 'minimal' ? fallback : null;
    if (['model', 'reasoning', 'reasoning_effort'].some(key => key in params)
      || (owns(params, 'plugins') && (!route || !isDeepStrictEqual(params.plugins, pluginsFor(route))))) throw problem();
  }
  const next = { ...model, reasoning: true,
    compat: { ...compat, ...autoCompat }, thinkingLevelMap: { ...effort, ...autoRouterEffortMap },
    samplingParams: { ...sampling, model: autoRouterModel, plugins: pluginsFor(fallback) },
    samplingParamsByThinkingLevel: { ...byLevel, minimal: { ...object(byLevel.minimal), plugins: pluginsFor(fallback) },
      ...Object.fromEntries(autoRouterTiers.map(level =>
      [level, { ...object(byLevel[level]), plugins: pluginsFor(level) }])) },
  };
  return { providers, provider, overrides, model, next };
}

/** Check the Auto-specific fields actually loaded by Pi, not just the advertised picker. */
export function matchesAutoRouterModes(raw: unknown): boolean {
  try {
    const loaded = object(raw);
    const { next } = router({ providers: { openrouter: { modelOverrides: { [piAutoRouterId]: loaded } } } });
    return (['reasoning', 'compat', 'thinkingLevelMap', 'samplingParams', 'samplingParamsByThinkingLevel'] as const)
      .every(key => isDeepStrictEqual(loaded[key], next[key]));
  } catch { return false; }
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
  return { pi, credential: current.credential };
}

export async function applyPiOpenRouter(input: PiOpenRouterInput, signal: AbortSignal, options: PiOpenRouterApplyOptions): Promise<PiOpenRouterStatus> {
  const setup = piOpenRouterInput.parse(input);
  const directory = directoryFor(options);
  await profile(directory, options); // Fail before creating files on malformed or unsupported profiles.
  const { launch, pi } = await registration(directory, signal, options);
  if (pi !== 'ready' || !launch) throw new Error('PI_AUTO_VERSION');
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
    const scope = await (options.resolveScope ?? readNativePiScope)(launch, options.tempDir, {
      auth: current.auth.data, models: current.models.data, settings: current.settings.data,
      credentialNames: [...Object.keys(options.env ?? process.env), ...options.credentialNames ?? []],
    }, signal);
    checked();
    const { auto } = current;
    const models = { ...current.models.data, providers: { ...auto.providers, openrouter: { ...auto.provider, modelOverrides: {
      ...auto.overrides, [piAutoRouterId]: auto.next,
    } } } };
    const settings: Json = { ...current.settings.data, enabledModels: openRouterAutoScope(scope) };
    // The OpenRouter catalog has two Auto IDs. A saved default for the removed
    // entry must follow Auto, or Pi would pick the first unrelated model.
    if (settings.defaultProvider === 'openrouter' && settings.defaultModel === autoRouterModel) settings.defaultModel = piAutoRouterId;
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
    await commit('settings', settings);
    return { pi, credential: access };
  } finally {
    for (const release of releases.reverse()) await release().catch(() => {});
  }
}

/** Only the model configuration, with credentials redacted, reaches the offline resolver. */
export async function readPiOpenRouterCheck(signal: AbortSignal, options: PiOpenRouterOptions = {}) {
  const directory = directoryFor(options);
  await regular(directory, true);
  const models = await snapshot(join(directory, 'models.json'));
  const auto = router(models.data);
  if (!models.raw || !matchesAutoRouterModes(auto.model)) return null;
  const { launch, pi } = await registration(directory, signal, options);
  if (!launch || pi !== 'ready') throw new Error('PI_AUTO_VERSION');
  // Retain the structure Pi validates, including malformed entries, without
  // carrying real keys, secret headers or shell-backed credentials to the child.
  return { launch, models: redactPiModels(models.data) };
}
