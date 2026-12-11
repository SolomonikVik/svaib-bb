import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const DEFAULT_IMAGE_MODEL = 'openai/gpt-image-2.6-sunburst';
const FLARE = 'openai/gpt-image-2.6-flare';
// Its published 7680×3840 PNGs exceed BB's attachment limit, and no size/format controls are advertised.
// https://openrouter.ai/tencent/hy-world-2.1-panorama
const OVERSIZED_PANORAMA = 'tencent/hy-world-2.1-panorama';
const rasterFormats = ['png', 'jpeg', 'webp', 'gif'] as const;
export const imageQuality = z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);
export const imageModelId = z.string().trim().max(160).regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.:-]+$/);
const choice = z.object({ id: imageModelId, name: z.string() });
const catalogView = z.object({
  model: imageModelId,
  models: z.array(choice),
  status: z.enum(['live', 'cached', 'unavailable']),
});
export type ImageCatalogView = z.infer<typeof catalogView>;
export const openRouterImageRpc = defineRpcContract({
  openRouterMediaHasKey: { input: z.null(), output: z.boolean() },
  openRouterImageCatalog: { input: z.null(), output: catalogView },
  openRouterImageSetDefault: { input: choice.pick({ id: true }).strict(), output: choice.pick({ id: true }) },
});

const enumValues = z.object({ values: z.array(z.string()).optional() }).optional();
const minimum = z.object({ min: z.number().optional() }).optional();
const catalogEntry = choice.extend({
  input_modalities: z.array(z.object({
    type: z.string(),
    supported_inputs: z.object({ references: minimum }).optional(),
  })),
  output_modalities: z.array(z.object({ type: z.string() })),
  supported_parameters: z.object({ quality: enumValues, output_format: enumValues, input_references: minimum }).optional(),
});
const catalogResponse = z.object({ data: z.array(z.unknown()).max(1000) });
type RasterFormat = typeof rasterFormats[number];
type Model = z.infer<typeof choice> & { qualities: string[]; format?: RasterFormat };

// Keep the built-in preset usable when the discovery API is briefly unreachable.
const known = [
  { id: DEFAULT_IMAGE_MODEL, name: 'OpenAI: GPT Image 2.6 Sunburst' },
  { id: FLARE, name: 'OpenAI: GPT Image 2.6 Flare' },
].map((entry): Model => ({ ...entry, qualities: imageQuality.options, format: 'png' }));

function parseCatalog(raw: unknown) {
  const sources = catalogResponse.parse(raw).data;
  const models = new Map<string, Model>();
  for (const source of sources) {
    const parsed = catalogEntry.safeParse(source);
    if (!parsed.success) continue;
    const { id, name, input_modalities, output_modalities, supported_parameters: params } = parsed.data;
    if (id === OVERSIZED_PANORAMA) continue;
    if (!input_modalities.some(item => item.type === 'text') || !output_modalities.some(item => item.type === 'image')) continue;
    if ((params?.input_references?.min ?? 0) > 0 ||
        input_modalities.some(item => (item.supported_inputs?.references?.min ?? 0) > 0)) continue;
    const formats = params?.output_format?.values;
    const format = rasterFormats.find(value => formats?.includes(value));
    if (formats?.length && !format) continue; // e.g. an SVG-only model
    models.set(id, { id, name: name.slice(0, 180), qualities: params?.quality?.values ?? [], format });
  }
  if (!models.size) throw new Error('OpenRouter не вернул каталог моделей для генерации изображений.');
  return [...models.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function createOpenRouterImageCatalog() {
  let last: { models: Model[]; status: ImageCatalogView['status']; expires: number } | undefined;
  let pending: Promise<NonNullable<typeof last>> | undefined;
  async function load() {
    if (last && Date.now() < last.expires) return last;
    return pending ??= (async () => {
      try {
        const response = await fetch('https://openrouter.ai/api/v1/images/models', {
          redirect: 'error', signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('Не удалось загрузить каталог OpenRouter.');
        }
        const models = parseCatalog(await response.json());
        return last = { models, status: 'live' as const, expires: Date.now() + 15 * 60_000 };
      } catch {
        const status = !last || last.status === 'unavailable' ? 'unavailable' : 'cached';
        return last = { models: last?.models ?? known, status, expires: Date.now() + 30_000 };
      }
    })().finally(() => { pending = undefined; });
  }

  async function requireModel(id: string) {
    if (id === OVERSIZED_PANORAMA) throw new Error('Панорамы HY-World 2.1 превышают лимит вложений BB в 35 МиБ. Выбери другую модель.');
    const { models, status } = await load();
    const model = models.find(item => item.id === id);
    if (model) return model;
    if (status !== 'live') throw new Error(`Не удалось проверить модель ${id}: каталог OpenRouter временно недоступен.`);
    throw new Error(`Модель ${id} не найдена в каталоге OpenRouter или не генерирует растровые изображения из текста.`);
  }

  return { load, requireModel };
}

export function openRouterImageParameters(model: Model, quality?: z.infer<typeof imageQuality>) {
  if (quality && !model.qualities.includes(quality)) {
    const supported = model.qualities.length ? `Доступные значения: ${model.qualities.join(', ')}.` : 'Вызови инструмент без quality.';
    throw new Error(`Модель ${model.id} не поддерживает quality=${quality}. ${supported}`);
  }
  return { ...(model.format ? { output_format: model.format } : {}), ...(quality ? { quality } : {}) };
}
