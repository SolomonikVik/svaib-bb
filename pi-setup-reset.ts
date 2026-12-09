import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import lockfile from 'proper-lockfile';
import { KIMI_PI_BASE_URL } from './kimi-pi-native';
import { defaultPiAutoOverride } from './pi-openrouter-profile';
import type { SetupResetResult } from './runtime-settings-contract';

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const names = ['auth.json', 'models.json', 'settings.json'] as const;

async function entry(path: string, directory = false) {
  const stat = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (stat && (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.size > 1024 * 1024)))
    throw new Error('Нештатный файл профиля.');
  return stat;
}

function resetModels(data: Json, savedKimi: boolean) {
  if (data.providers !== undefined && !object(data.providers)) return false;
  const providers = (data.providers ?? {}) as Json;
  const router = providers.openrouter;
  if (object(router) && object(router.modelOverrides) && isDeepStrictEqual(router.modelOverrides.auto, defaultPiAutoOverride())) {
    delete router.modelOverrides.auto;
    if (!Object.keys(router.modelOverrides).length) delete router.modelOverrides;
    if (!Object.keys(router).length) delete providers.openrouter;
    if (!Object.keys(providers).length) delete data.providers;
  }
  // Kimi's saved key needs the same endpoint after a missing/broken models file.
  if (savedKimi && providers['kimi-coding'] === undefined)
    data.providers = { ...providers, 'kimi-coding': { baseUrl: KIMI_PI_BASE_URL } };
  return true;
}

/** Never move a healthy shared file. A corrupt file is moved verbatim into a private directory. */
export async function resetPiConfiguration(directory: string, signal: AbortSignal, externalKimi = false): Promise<SetupResetResult[]> {
  if (!await entry(dirname(directory), true) || !await entry(directory, true))
    return [{ state: 'absent', message: 'Настройки Pi отсутствуют.' }];
  const results: SetupResetResult[] = [];
  let backup: string | undefined;
  let savedKimi = externalKimi;
  for (const name of names) {
    signal.throwIfAborted();
    const path = join(directory, name);
    try {
      if (!await entry(path) && !(name === 'models.json' && savedKimi)) continue;
      const unlock = await lockfile.lock(path, { realpath: false, retries: 0, stale: 30_000, update: 5_000 });
      try {
        let exists = !!await entry(path);
        const raw = exists ? await readFile(path) : null;
        let data: unknown = {};
        if (raw) {
          try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
          catch { data = null; }
        }
        signal.throwIfAborted();
        if (!object(data)) {
          backup ??= await mkdtemp(join(directory, 'svaib-reset-'));
          await rename(path, join(backup, name));
          results.push({ state: 'reset', message: `Повреждённый ${name} Pi сохранён в резерве — ${backup}.` });
          data = {};
          exists = false;
        }
        const profile = data as Json;
        if (name === 'auth.json') {
          const kimi = profile['kimi-coding'];
          savedKimi ||= object(kimi) && (kimi.type === 'oauth' || typeof kimi.key === 'string' && !!kimi.key.trim());
          // Never rewrite a readable auth file, even when it contains external key references.
          continue;
        }
        if (name === 'settings.json') {
          const selectors = profile.enabledModels;
          if (selectors !== undefined && (!Array.isArray(selectors) || !selectors.every(value => typeof value === 'string')))
            results.push({ state: 'skipped', message: 'В settings.json Pi повреждён список моделей. Файл не изменён.' });
          continue;
        }
        const before = JSON.stringify(profile);
        if (!resetModels(profile, savedKimi)) {
          results.push({ state: 'skipped', message: 'В models.json Pi повреждён список провайдеров. Файл не изменён.' });
          continue;
        }
        const after = JSON.stringify(profile, null, 2) + '\n';
        if (JSON.stringify(profile) === before) continue;
        if (!exists) {
          await writeFile(path, after, { mode: 0o600, flag: 'wx' });
          results.push({ state: 'reset', message: 'Настройки Kimi в Pi восстановлены с сохранённым ключом.' });
          continue;
        }
        const temporary = path + '.' + randomUUID();
        try {
          await writeFile(temporary, after, { mode: 0o600, flag: 'wx' });
          signal.throwIfAborted();
          await rename(temporary, path);
        } finally { await rm(temporary, { force: true }); }
        results.push({ state: 'reset', message: 'Настройки моделей в Pi обновлены. Сохранённые ключи не изменены.' });
      } finally { await unlock(); }
    } catch {
      signal.throwIfAborted();
      results.push({ state: 'skipped', message: `Не удалось сбросить ${name} Pi. Закрой работающий Pi и проверь файл.` });
    }
  }
  return results.length ? results : [{ state: 'absent', message: 'В Pi нет настроек моделей, которые нужно сбрасывать.' }];
}
