import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { browserContract } from './account/browser-contract';
import type { KimiPiSupport } from './kimi-pi-support';
import { piOpenRouterRpc, type PiOpenRouterInput, type PiOpenRouterView } from './pi-openrouter-contract';

export function registerPiOpenRouterSetup(bb: BbPluginApi, hostId: string | null, pi: KimiPiSupport) {
  const client = bb.hosts.experimental_client({ contract: browserContract });
  const abort = new AbortController();
  bb.onDispose(() => abort.abort());

  async function setup(input?: PiOpenRouterInput): Promise<PiOpenRouterView> {
    try {
      if (!hostId) throw new Error('PI_AUTO_HOST');
      const variables = await pi.nativePreflight();
      const environmentCredential = variables.some(item => item.name === 'OPENROUTER_API_KEY');
      const host = { hostId, signal: abort.signal, timeoutMs: 45_000 };
      const profile = input ? await client.call('piOpenRouterApply', { setup: input, environmentCredential }, host)
        : await client.call('piOpenRouterInspect', { environmentCredential }, host);
      return { state: 'profile', profile };
    } catch (error) {
      const code = error instanceof Error ? error.message.match(/PI_[A-Z_]+/)?.[0] : undefined;
      const message = code === 'PI_RESTART_REQUIRED' ? 'BB вернулся к штатному Pi. Перезапусти BB, чтобы продолжить. Старый профиль сохранён.'
        : code === 'PI_RESTORE_FAILED' ? 'Не удалось отключить прежний запуск Pi. Нажми «Обновить статус», чтобы повторить. Старый профиль сохранён.'
        : code === 'PI_AUTO_OVERRIDE' || code === 'PI_FOREIGN_ENV' ? 'Для OpenRouter Auto нужен штатный Pi. Пользовательские настройки запуска не менялись. Если BB недавно вернулся к штатному Pi, перезапусти его.'
        : code === 'PI_AUTO_VERSION' ? 'Установи или обнови штатный Pi в разделе «Пакет svaib».'
          : code === 'PI_AUTO_KEY_EXISTS' ? 'В Pi уже есть ключ. Открой карточку заново.'
            : code === 'PI_AUTO_LINK' || code === 'PI_AUTO_PROFILE' ? 'У Pi свои настройки профиля. Мастер их не перезаписал.'
              : 'Не удалось прочитать или сохранить профиль OpenRouter. Проверь Pi и повтори.';
      return { state: 'blocked', message };
    }
  }

  bb.rpc.register(piOpenRouterRpc, {
    piOpenRouterStatus: () => setup(),
    piOpenRouterSave: input => setup(input),
  });
}
