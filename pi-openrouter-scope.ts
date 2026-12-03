import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { NativePiRegistration } from './kimi-pi-contract';
import { isPiModelCredentialName } from './kimi-pi-contract';
import { autoRouterTierSchema, piAutoRouterId, piAutoRouterModel } from './pi-openrouter-contract';
import { isPiProbeObject, piProbeCredential, redactPiModels, runPiProbe } from './pi-openrouter-probe';

const thinkingLevel = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const choice = z.object({ provider: z.string().min(1), id: z.string().min(1), thinkingLevel: thinkingLevel.optional() });
const resolvedScope = z.object({ type: z.literal('svaib-model-scope'), models: z.array(choice), scoped: z.boolean(), current: choice.optional() });
export type PiScope = z.infer<typeof resolvedScope>;

// Pi resolves aliases, globs, precedence and Effort before session_start.
// The sole loaded extension returns that selection; it never streams a model.
const scopeExtension = `
import { writeFileSync } from 'node:fs';
const item = (model, thinkingLevel) => model && ({ provider: model.provider, id: model.id, thinkingLevel });
export default function (pi) {
  pi.on("session_start", (_, ctx) => {
    if (ctx.modelRegistry.getError()) throw new Error("Invalid native Pi catalog");
    const scope = ctx.scopedModels;
    const models = scope.length ? scope.map(row => item(row.model, row.thinkingLevel))
      : ctx.modelRegistry.getAvailable().map(model => item(model));
    writeFileSync("scope-result.json", JSON.stringify({type: "svaib-model-scope", models, scoped: scope.length > 0,
      current: item(ctx.model)}), { mode: 0o600, flag: "wx" });
  });
}
`;

type ScopeInput = {
  auth: Record<string, unknown>;
  models: Record<string, unknown>;
  settings: Record<string, unknown>;
  credentialNames: readonly string[];
};

export async function readNativePiScope(launch: NativePiRegistration, tempDir: string, input: ScopeInput, signal: AbortSignal): Promise<PiScope> {
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tempDir, 'pi-auto-scope-'));
  try {
    const auth = Object.fromEntries(Object.entries(input.auth).flatMap<[string, Record<string, unknown>]>(([provider, data]) => {
      if (!isPiProbeObject(data)) return [];
      if (data.type === 'api_key' && typeof data.key === 'string' && data.key.trim())
        return [[provider, { type: 'api_key', key: piProbeCredential }]];
      if (data.type === 'oauth') {
        // Pi uses this non-secret account allowlist to resolve Copilot aliases.
        const availableModelIds = provider === 'github-copilot' && Array.isArray(data.availableModelIds)
          ? data.availableModelIds.filter((id): id is string => typeof id === 'string') : undefined;
        return [[provider, { type: 'oauth', access: piProbeCredential, refresh: piProbeCredential, expires: 4_102_444_800_000, availableModelIds }]];
      }
      return [];
    }));
    const settings = Object.fromEntries(['enabledModels', 'defaultProvider', 'defaultModel', 'defaultThinkingLevel']
      .filter(key => Object.hasOwn(input.settings, key)).map(key => [key, input.settings[key]]));
    const credentialEnv = Object.fromEntries(input.credentialNames
      .filter(name => isPiModelCredentialName(name) || /^(?:[A-Z][A-Z0-9]*_)+(?:API_KEY|TOKEN)$/.test(name))
      .map(name => [name, piProbeCredential]));
    const extension = join(cwd, 'scope.mjs');
    await Promise.all([
      writeFile(join(cwd, 'auth.json'), JSON.stringify(auth), { mode: 0o600, flag: 'wx' }),
      writeFile(join(cwd, 'models.json'), redactPiModels({ providers: {}, ...input.models }), { mode: 0o600, flag: 'wx' }),
      writeFile(join(cwd, 'settings.json'), JSON.stringify(settings), { mode: 0o600, flag: 'wx' }),
      writeFile(extension, scopeExtension, { mode: 0o600, flag: 'wx' }),
    ]);
    const id = 'svaib-scope-ready';
    const loaded = await runPiProbe(launch, cwd, signal, { args: ['--extension', extension], credentialEnv,
      request: { type: 'get_state', id }, read(line) {
      try {
        const event = JSON.parse(line);
        return event.type === 'response' && event.id === id && event.command === 'get_state' ? event.success === true : undefined;
      } catch { return undefined; }
    } });
    signal.throwIfAborted();
    if (!loaded) throw new Error('PI_AUTO_CATALOG');
    const result = join(cwd, 'scope-result.json');
    try {
      if ((await stat(result)).size > 512 * 1024) throw new Error('Scope result is too large');
      return resolvedScope.parse(JSON.parse(await readFile(result, 'utf8')));
    } catch { throw new Error('PI_AUTO_CATALOG'); }
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}

export function openRouterAutoScope(scope: PiScope): string[] {
  const key = (row: { provider: string; id: string }) => `${row.provider}/${row.id}`;
  const isOpenRouter = (row: { provider: string }) => row.provider.toLowerCase() === 'openrouter';
  const isAuto = (row: { provider: string; id: string }) => isOpenRouter(row) && row.id === piAutoRouterId;
  const isOtherAuto = (row: { provider: string; id: string }) => isOpenRouter(row) && row.id === piAutoRouterModel;
  const native = scope.models.filter(model => !isOpenRouter(model));
  const nativeSelector = ({ provider, id, thinkingLevel }: PiScope['models'][number]) =>
    // Unlike a bare provider/id, a qualified selector with spaces cannot
    // match an OpenRouter model's raw id if the named provider loses auth.
    `${provider} / ${id}${thinkingLevel ? ':' + thinkingLevel : ''}`;
  const current = scope.current && key(scope.current);
  if (scope.scoped) {
    const activeAuto = scope.models.find(row => key(row) === current && (isAuto(row) || isOtherAuto(row)));
    const auto = activeAuto ?? scope.models.find(isAuto) ?? scope.models.find(isOtherAuto);
    const tier = autoRouterTierSchema.safeParse(auto?.thinkingLevel);
    const selector = piAutoRouterModel + (tier.success ? ':' + tier.data : '');
    const resolved = scope.models.flatMap(row => row === auto ? [selector] : isOpenRouter(row) ? [] : [nativeSelector(row)]);
    return auto ? resolved : [...resolved, selector];
  }
  const preferred = current && native.find(model => key(model) === current);
  // Once a scope exists Pi uses its order. Without a scope preserve the real
  // startup default and leave dated versions out, as BB did before setup.
  const models = [
    ...(preferred ? [preferred] : []),
    ...native.filter(model => model !== preferred && !/-\d{8}$/.test(model.id)),
  ].map(nativeSelector);
  return scope.current && (isAuto(scope.current) || isOtherAuto(scope.current))
    ? [piAutoRouterModel, ...models] : [...models, piAutoRouterModel];
}
