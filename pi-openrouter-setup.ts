import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { browserContract } from './account/browser-contract';
import { autoRouterTiers, isPiOpenRouterModel, minimumAutoRouterPiVersion, piAutoOverrideNames, piAutoRouterModel, piOpenRouterRpc, type PiOpenRouterInput, type PiOpenRouterView } from './pi-openrouter-contract';

const overrideNames = new Set<string>(piAutoOverrideNames);
const unavailable = 'Проверь, что основной компьютер BB подключён, и повтори настройку.';
const blocked = (message: string): PiOpenRouterView => ({ state: 'blocked', message });
const working = (operationId: string) => ({ state: 'working' as const, operationId });
const wait = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});
function describe(error: unknown) {
  switch ((error as Error | undefined)?.message?.match(/\bPI_AUTO_[A-Z_]+\b/)?.[0]) {
    case 'PI_AUTO_HOST': return unavailable;
    case 'PI_AUTO_OVERRIDE': return 'BB запускает Pi с отдельным профилем или командой. Мастер не меняет этот запуск. Для автоматической настройки нужен штатный профиль Pi.';
    case 'PI_AUTO_VERSION': return `Нужен штатный Pi ${minimumAutoRouterPiVersion} или новее. Проверь установку Pi в BB и повтори настройку.`;
    case 'PI_AUTO_EXECUTABLE': return 'BB нашёл Pi, но не смог запустить его для проверки версии. Проверь запуск Pi на основном компьютере.';
    case 'PI_AUTO_INSTALLER': return 'Эта версия BB не может установить или обновить Pi из карточки. Установи Pi в BB вручную, затем повтори настройку.';
    case 'PI_AUTO_INSTALL': return 'После установки или обновления BB ещё не обнаружил подходящий Pi. Проверь состояние установки и повтори настройку.';
    case 'PI_AUTO_LOCKED': return 'Не удалось заблокировать профиль Pi для записи. Дождись завершения другой настройки и повтори.';
    case 'PI_AUTO_KEY': return 'Доступ к OpenRouter в профиле изменился. Открой карточку заново и проверь ключ.';
    case 'PI_AUTO_KEY_EXISTS': return 'В профиле Pi уже настроен доступ к OpenRouter. Введённый ключ не сохранён. Обнови статус карточки.';
    case 'PI_AUTO_LINK': return 'Профиль Pi или один из его файлов находится по символической ссылке. Мастер не меняет такой профиль. Настрой Auto Router напрямую в Pi.';
    case 'PI_AUTO_PROFILE': return 'В настройках профиля Pi есть некорректные или несовместимые параметры. Проверь профиль и повтори.';
    case 'PI_AUTO_CATALOG': return 'Не удалось проверить модели в профиле Pi. Настройки OpenRouter не изменены.';
    default: return 'Не удалось выполнить настройку на основном компьютере BB. Проверь подключение к нему и повтори.';
  }
}

export function registerPiOpenRouterSetup(bb: BbPluginApi, hostId: string | null) {
  const client = bb.hosts.experimental_client({ contract: browserContract });
  const abort = new AbortController();
  bb.onDispose(() => abort.abort());
  let job: { id: string; done: Promise<void> } | undefined;
  const outcomes = new Map<string, PiOpenRouterView>();
  const target = () => {
    if (!hostId) throw new Error('PI_AUTO_HOST');
    abort.signal.throwIfAborted();
    return { hostId, signal: abort.signal };
  };
  async function preferences() {
    if (!hostId || (await bb.sdk.system.config()).primaryHostId !== hostId) throw new Error('PI_AUTO_HOST');
    const vars = (await bb.sdk.system.machineEnvironment()).variables;
    if (vars.some(variable => overrideNames.has(variable.name))) throw new Error('PI_AUTO_OVERRIDE');
    const credentialNames = vars.map(variable => variable.name);
    return { environmentCredential: credentialNames.includes('OPENROUTER_API_KEY'), credentialNames };
  }
  async function inspectProfile(host: ReturnType<typeof target>, { environmentCredential }: Awaited<ReturnType<typeof preferences>>) {
    return client.call('piOpenRouterInspect', { environmentCredential }, host);
  }
  async function status(operationId?: string): Promise<PiOpenRouterView> {
    if (operationId) {
      if (job?.id === operationId) return working(operationId);
      return outcomes.get(operationId) ?? blocked('Статус этой настройки больше недоступен. Обнови профиль перед повтором.');
    }
    if (job) return working(job.id);
    try { return { state: 'ready', profile: await inspectProfile(target(), await preferences()) }; }
    catch (error) { return blocked(describe(error)); }
  }
  async function run(setup: PiOpenRouterInput): Promise<PiOpenRouterView> {
    const host = target();
    let options = await preferences();
    let profile = await inspectProfile(host, options);
    if (profile.pi !== 'ready') {
      if (typeof bb.sdk.hosts.installProviderCli !== 'function') throw new Error('PI_AUTO_INSTALLER');
      if (profile.pi === 'missing') await client.call('kimiPiNativePrerequisites', {}, { ...host, timeoutMs: 35 * 60_000 });
      // As in the Kimi setup, verify the executable even when BB's installer returns an ambiguous result.
      try { await bb.sdk.hosts.installProviderCli({ hostId: host.hostId, provider: 'pi', actionKind: profile.pi === 'missing' ? 'install' : 'update' }); }
      catch { /* The probe below decides. */ }
      const deadline = Date.now() + 60_000;
      while (!abort.signal.aborted && Date.now() < deadline) {
        options = await preferences();
        profile = await inspectProfile(host, options);
        if (profile.pi === 'ready') break;
        await wait(1000, abort.signal);
      }
      if (profile.pi !== 'ready') throw new Error('PI_AUTO_INSTALL');
    }
    options = await preferences();
    profile = await client.call('piOpenRouterApply', { setup, ...options }, host);
    // Newer BB can request a fresh catalog. SDK 0.6.104 ignores preferCached.
    const catalogQuery = { hostId: host.hostId, providerId: 'pi', preferCached: false,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]) };
    const [check, catalogReady] = await Promise.all([
      client.call('piOpenRouterVerify', {}, host).catch(() => 'failed' as const),
      bb.sdk.providers.models(catalogQuery).then(result => {
        const openRouter = result.models.filter(model => isPiOpenRouterModel(model.id));
        const [auto] = openRouter;
        return !result.modelLoadError && openRouter.length === 1 && auto?.id === piAutoRouterModel
          && auto.supportedReasoningEfforts?.length === autoRouterTiers.length
          && autoRouterTiers.every(level => auto.supportedReasoningEfforts.some(option => option.reasoningEffort === level));
      }).catch(() => false),
    ]);
    return { state: 'saved', profile, check, catalogReady };
  }
  bb.rpc.register(piOpenRouterRpc, {
    piOpenRouterStatus: input => status(input && 'operationId' in input ? input.operationId : undefined),
    piOpenRouterSave: input => {
      if (job) return { state: 'busy' as const };
      const id = randomUUID();
      const done = run(input).catch(error => blocked(describe(error))).then(result => {
        outcomes.set(id, result);
        if (outcomes.size > 8) outcomes.delete(outcomes.keys().next().value!);
      }).finally(() => { job = undefined; });
      job = { id, done };
      return working(id);
    },
  });
  return { settled: async () => { await job?.done; } };
}
