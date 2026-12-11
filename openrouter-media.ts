import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { createOpenRouterImageCatalog, DEFAULT_IMAGE_MODEL, imageModelId, imageQuality, openRouterImageParameters, openRouterImageRpc } from './openrouter-image-catalog';
import { decodeImageResult, rasterFormat, readBoundedImageJson } from './openrouter-image-result';

const serviceId = 'openrouter-whisper';
const previousVoiceKey = 'openrouter-media.previous-voice';
const defaultImageKey = 'openrouter-media.default-image-model';
export const OPENROUTER_IMAGE_TOOL = 'svaib_generate_raster_image';
export const openRouterMediaSettings = {
  openRouterTranscription: { type: 'boolean', label: 'Транскрибация через OpenRouter', default: false },
  openRouterImages: { type: 'boolean', label: 'Генерация изображений через OpenRouter', default: false },
  openRouterApiKey: { type: 'string', label: 'Ключ API OpenRouter', secret: true },
} as const;

type MediaSettings = {
  openRouterTranscription: boolean;
  openRouterImages: boolean;
  openRouterApiKey?: string;
};
export function openRouterImageTools(settings: MediaSettings) {
  return settings.openRouterImages && settings.openRouterApiKey?.trim() ? [OPENROUTER_IMAGE_TOOL] : [];
}
type VoiceSelection = Awaited<ReturnType<BbPluginApi['sdk']['system']['aiServices']>>['selections']['voice'];

const speechModel = 'openai/whisper-large-v3';
const IMAGE_TIMEOUT_MS = 180_000;
const audioFormats = new Map([
  ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'],
  ['audio/flac', 'flac'], ['audio/mp4', 'm4a'], ['audio/x-m4a', 'm4a'], ['audio/aac', 'aac'],
  ['audio/ogg', 'ogg'], ['application/ogg', 'ogg'], ['audio/webm', 'webm'], ['video/webm', 'webm'],
]);
const transcript = z.object({ text: z.string() });
const missingKey = 'Добавь ключ API OpenRouter в настройках плагина svaib';
const voiceOff = 'Транскрибация через OpenRouter выключена в настройках плагина svaib';
const imageOff = 'Генерация изображений через OpenRouter выключена в настройках плагина svaib';

async function request(path: 'audio/transcriptions' | 'images', key: string, body: object, signal: AbortSignal) {
  const response = await fetch(`https://openrouter.ai/api/v1/${path}`, {
    method: 'POST', redirect: 'error', signal,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`OpenRouter вернул HTTP ${response.status}`);
  }
  return path === 'images' ? readBoundedImageJson(response) : response.json();
}

export function registerOpenRouterMedia(bb: BbPluginApi, read: () => Promise<MediaSettings>) {
  const catalog = createOpenRouterImageCatalog();
  async function requireImageKey() {
    const settings = await read();
    if (!settings.openRouterImages) throw new Error(imageOff);
    const key = settings.openRouterApiKey?.trim();
    if (!key) throw new Error(missingKey);
    return key;
  }
  async function defaultImageModel() {
    const saved = imageModelId.safeParse(await bb.storage.kv.get(defaultImageKey));
    return saved.success ? saved.data : DEFAULT_IMAGE_MODEL;
  }
  bb.rpc.register(openRouterImageRpc, {
    async openRouterMediaHasKey() {
      return Boolean((await read()).openRouterApiKey?.trim());
    },
    async openRouterImageCatalog() {
      const [model, { models, status }] = await Promise.all([defaultImageModel(), catalog.load()]);
      return { model, status, models: models.map(({ id, name }) => ({ id, name })) };
    },
    async openRouterImageSetDefault({ id }) {
      await catalog.requireModel(id);
      await bb.storage.kv.set(defaultImageKey, id);
      return { id };
    },
  });

  const ownVoice = (voice: VoiceSelection): boolean =>
    voice.mode === 'service' && voice.pluginId === bb.pluginId && voice.serviceId === serviceId;
  let sync: Promise<void> = Promise.resolve();
  let disposed = false;
  bb.onDispose(() => { disposed = true; });

  // The factory registers the service before BB commits the registration. Select it only after activation.
  async function reconcileVoice() {
    const settings = await read();
    const enabled = settings.openRouterTranscription && !!settings.openRouterApiKey?.trim();
    const previous = await bb.storage.kv.get<VoiceSelection>(previousVoiceKey);
    const { selections: { voice }, services } = await bb.sdk.system.aiServices();
    if (disposed) return;
    if (enabled && !ownVoice(voice)) {
      await bb.storage.kv.set(previousVoiceKey, voice);
      if (disposed) return;
      await bb.sdk.system.setAiServiceSelection({ task: 'voice', selection: { mode: 'service', pluginId: bb.pluginId, serviceId } });
    } else if (!enabled) {
      if (ownVoice(voice)) {
        const available = previous?.mode !== 'service' || services.some(service =>
          service.pluginId === previous.pluginId && service.id === previous.serviceId && service.tasks.includes('voice'));
        const selection = previous && available ? previous : { mode: 'automatic' } as const;
        await bb.sdk.system.setAiServiceSelection({ task: 'voice', selection });
      }
      if (previous && !disposed) await bb.storage.kv.delete(previousVoiceKey);
    }
  }

  function syncVoice() {
    sync = sync.then(() => disposed ? undefined : reconcileVoice()).catch(() => {
      if (!disposed) bb.log.warn('Не удалось переключить диктовку OpenRouter в BB. Проверь выбор в «AI services».');
    });
    return sync;
  }

  async function requireSpeechKey() {
    const settings = await read();
    if (!settings.openRouterTranscription) throw new Error(voiceOff);
    const key = settings.openRouterApiKey?.trim();
    if (!key) throw new Error(missingKey);
    return key;
  }

  bb.experimental_aiServices.register({
    id: serviceId,
    displayName: 'OpenRouter · Whisper (svaib)',
    async status() {
      const settings = await read();
      if (!settings.openRouterTranscription) return { ready: false, message: voiceOff };
      if (!settings.openRouterApiKey?.trim()) return { ready: false, message: missingKey };
      return { ready: true };
    },
    async transcribe(audio, { signal }) {
      await requireSpeechKey();
      if (!audio.size || audio.size > 10 * 1024 * 1024) throw new Error('Нужна аудиозапись размером до 10 МБ');
      const format = audioFormats.get(audio.type.split(';')[0].trim().toLowerCase());
      if (!format) throw new Error('Этот формат аудио не поддерживается');
      const data = Buffer.from(await audio.arrayBuffer()).toString('base64');
      // Settings and the key can change while BB reads the recording.
      const key = await requireSpeechKey();
      signal.throwIfAborted();
      const result = transcript.safeParse(await request('audio/transcriptions', key, {
        model: speechModel, input_audio: { data, format },
      }, signal));
      if (!result.success) throw new Error('OpenRouter не вернул текст транскрибации');
      return result.data.text.trim();
    },
  });
  bb.background.service('openrouter-voice-selection', { start: syncVoice });

  bb.agents.registerTool({
    name: OPENROUTER_IMAGE_TOOL,
    description: 'Сгенерировать растровое изображение через OpenRouter и сохранить его в BB.',
    instructions: `Если пользователь просит сгенерировать фото или растровое изображение, вызови ${OPENROUTER_IMAGE_TOOL} и вставь возвращённый Markdown в ответ. Без model используется выбор пользователя в BB. Для явного запроса на быстрый черновик можно передать openai/gpt-image-2.6-flare, для детального финала — openai/gpt-image-2.6-sunburst, если пользователь не указал другую модель. Для моделей GPT Image можно выбрать quality: low для черновика, high для детального финала. Если модель не поддерживает quality, убери этот параметр или выбери одно из значений, предложенных инструментом, оставив ту же модель.`,
    presentation: { label: { pending: 'Генерирую изображение', completed: 'Изображение готово' } },
    parameters: z.object({
      prompt: z.string().trim().min(1).max(4000),
      model: imageModelId.optional().describe('ID модели растровой генерации в OpenRouter. Если не указан, используется модель из настроек BB.'),
      quality: imageQuality.optional().describe('Качество на один вызов. Передавай, только если модель поддерживает это значение. Если не указано, OpenRouter использует своё умолчание.'),
    }),
    async execute({ prompt, model, quality }, { projectId, signal }) {
      await requireImageKey();
      signal.throwIfAborted();
      const selected = await catalog.requireModel(model ?? await defaultImageModel());
      const key = await requireImageKey();
      signal.throwIfAborted();
      const body = { model: selected.id, prompt, ...openRouterImageParameters(selected, quality) };
      const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
      const requestSignal = AbortSignal.any([signal, timeout]);
      let raw: unknown;
      try {
        raw = await request('images', key, body, requestSignal);
      } catch (error) {
        if (requestSignal.aborted && requestSignal.reason === timeout.reason && timeout.aborted) {
          throw new Error('OpenRouter не завершил генерацию за 3 минуты. Запрос не повторён.');
        }
        throw error;
      }
      signal.throwIfAborted();
      const bytes = decodeImageResult(raw);
      const { ext, mimeType, label } = rasterFormat(bytes);
      signal.throwIfAborted();
      const attachment = await bb.sdk.projects.attachments.upload({
        projectId, clientFile: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), filename: `openrouter-image.${ext}`, mimeType,
      });
      const url = `/api/v1/projects/${encodeURIComponent(projectId)}/attachments/content?${new URLSearchParams({ path: attachment.path })}`;
      return `![Сгенерированное изображение](${url})\n\n[Скачать ${label}](${url})`;
    },
  });

  return { syncVoice };
}
