import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const serviceId = 'openrouter-whisper';
const previousVoiceKey = 'openrouter-media.previous-voice';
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
const imageModel = 'openai/gpt-image-2.6-flare';
const audioFormats = new Map([
  ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'],
  ['audio/flac', 'flac'], ['audio/mp4', 'm4a'], ['audio/x-m4a', 'm4a'], ['audio/aac', 'aac'],
  ['audio/ogg', 'ogg'], ['application/ogg', 'ogg'], ['audio/webm', 'webm'], ['video/webm', 'webm'],
]);
const transcript = z.object({ text: z.string() });
const image = z.object({ data: z.array(z.object({ b64_json: z.string().min(1).max(16_000_000) })).length(1) });
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngHeader = Buffer.from([0, 0, 0, 13, 73, 72, 68, 82]); // IHDR length and type
const pngEnd = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]); // IEND chunk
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
  return response.json();
}

export function registerOpenRouterMedia(bb: BbPluginApi, read: () => Promise<MediaSettings>) {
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
    description: 'Сгенерировать растровое PNG-изображение через OpenRouter и сохранить его в BB.',
    instructions: `Если пользователь просит сгенерировать фото или растровое изображение, вызови ${OPENROUTER_IMAGE_TOOL} и вставь возвращённый Markdown в ответ.`,
    presentation: { label: { pending: 'Генерирую изображение', completed: 'Изображение готово' } },
    parameters: z.object({ prompt: z.string().trim().min(1).max(4000) }),
    async execute({ prompt }, { projectId, signal }) {
      const settings = await read();
      if (!settings.openRouterImages) throw new Error(imageOff);
      const key = settings.openRouterApiKey?.trim();
      if (!key) throw new Error(missingKey);
      const result = image.safeParse(await request('images', key, {
        model: imageModel, prompt, n: 1, output_format: 'png', quality: 'medium',
      }, AbortSignal.any([signal, AbortSignal.timeout(90_000)])));
      if (!result.success) throw new Error('OpenRouter не вернул PNG');
      const png = Buffer.from(result.data.data[0]!.b64_json, 'base64');
      if (png.length <= 33 + pngEnd.length || !png.subarray(0, 8).equals(pngSignature) ||
          !png.subarray(8, 16).equals(pngHeader) || !png.readUInt32BE(16) || !png.readUInt32BE(20) ||
          !png.subarray(-pngEnd.length).equals(pngEnd)) throw new Error('OpenRouter вернул повреждённый PNG или файл другого формата');
      signal.throwIfAborted();
      const attachment = await bb.sdk.projects.attachments.upload({
        projectId, clientFile: new Uint8Array(png), filename: 'openrouter-image.png', mimeType: 'image/png',
      });
      const url = `/api/v1/projects/${encodeURIComponent(projectId)}/attachments/content?${new URLSearchParams({ path: attachment.path })}`;
      return `![Сгенерированное изображение](${url})\n\n[Скачать PNG](${url})`;
    },
  });

  return { syncVoice };
}
