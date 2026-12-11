import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { access, open, readFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  storedWorkplaceSettings, workplaceSettingsDefaults, workplaceSettingsRpc, WORKPLACE_SETTINGS_CHANGED,
  type WorkplaceSettingsPatch, type WorkplaceSettingsValues, type WorkplaceSettingsView,
} from './workplace-settings-contract';

type Listener = (next: WorkplaceSettingsValues, previous: WorkplaceSettingsValues) => void;
type Change = Partial<{ [Key in keyof WorkplaceSettingsValues]: WorkplaceSettingsValues[Key] | null }>;
export type WorkplaceSettingsHandle = {
  get(): Promise<WorkplaceSettingsValues>;
  experimental_set(values: Change): Promise<WorkplaceSettingsValues>;
  onChange(listener: Listener): void;
};
const fileName = 'workplace-settings-v1.json';
const pendingMigration = (path: string) => path + '.pending';
const envelope = z.object({ version: z.literal(1), values: storedWorkplaceSettings }).strict();

function settingsPath(bb: BbPluginApi) {
  // This official SDK storage method was added after the oldest supported BB.
  const storage = bb.storage as typeof bb.storage & { experimental_directory?: () => string };
  return typeof storage.experimental_directory === 'function' ? join(storage.experimental_directory(), fileName) : null;
}

async function readSettings(path: string) {
  try {
    // A failed mirror leaves the native form authoritative until copying succeeds.
    const pending = await access(pendingMigration(path)).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    });
    return pending ? null : envelope.parse(JSON.parse(await readFile(path, 'utf8'))).values;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    // Parsing or filesystem errors must never include bytes from the credential file.
    throw new Error('Не удалось прочитать сохранённые настройки svaib.');
  }
}

async function writeSettings(path: string, values: WorkplaceSettingsValues) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify({ version: 1, values }), 'utf8');
      await file.sync();
    } finally { await file.close(); }
    await rename(temp, path);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    throw new Error('Не удалось сохранить настройки svaib.');
  }
}

function mirrorBeforeNativeSaveReturns(path: string, values: WorkplaceSettingsValues) {
  // BB does not await onChange, and a new instance can read the snapshot before
  // the previous one is disposed. The native Save must not acknowledge first.
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(pendingMigration(path), '', { mode: 0o600 });
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, values }), 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    rmSync(pendingMigration(path));
  } catch {
    try { rmSync(temp, { force: true }); } catch {}
    throw new Error('Не удалось сохранить настройки svaib.');
  }
}

type Opened = { handle: WorkplaceSettingsHandle; custom: boolean; upgradeReady: boolean };

export async function openWorkplaceSettings(bb: BbPluginApi, openNative: () => WorkplaceSettingsHandle): Promise<Opened> {
  const path = settingsPath(bb);
  if (!path) return { handle: openNative(), custom: false, upgradeReady: false };
  const snapshot = await readSettings(path);
  if (!snapshot) {
    // This load still serves the native form. The next load registers no native
    // descriptors. Until then, keep changes made in the native form in the copy.
    const native = openNative();
    let latest = await native.get();
    const seed = async () => {
      await writeSettings(path, latest);
      await rm(pendingMigration(path), { force: true });
    };
    try { await seed(); }
    catch {
      bb.log.warn('Перенос настроек svaib не завершён. Действует штатная форма BB.');
      return { handle: native, custom: false, upgradeReady: false };
    }
    let mirrorFailed = false;
    native.onChange(next => {
      latest = next;
      try { mirrorBeforeNativeSaveReturns(path, next); mirrorFailed = false; }
      catch {
        mirrorFailed = true;
        bb.log.warn('Не удалось перенести последнее изменение настроек svaib.');
      }
    });
    bb.onDispose(async () => { if (mirrorFailed) await seed(); });
    return {
      custom: false, upgradeReady: true,
      handle: { ...native, async experimental_set(patch) {
        const result = await native.experimental_set(patch);
        if (mirrorFailed) { await seed(); mirrorFailed = false; }
        return result;
      } },
    };
  }
  let current = snapshot;
  let pending = Promise.resolve();
  const listeners: Listener[] = [];
  bb.onDispose(() => pending);
  return { custom: true, upgradeReady: false, handle: {
    async get() { return { ...current }; },
    async experimental_set(patch) {
      const update = pending.then(async () => {
        const before = current;
        const next = { ...before };
        for (const [field, value] of Object.entries(patch)) {
          if (value === null) {
            if (field === 'productionOAuthSession' || field === 'openRouterApiKey') delete next[field];
          } else Reflect.set(next, field, value);
        }
        if (JSON.stringify(before) === JSON.stringify(next)) return { ...before };
        await writeSettings(path, storedWorkplaceSettings.parse(next));
        current = next;
        for (const listener of listeners) {
          try { listener({ ...next }, { ...before }); }
          catch { bb.log.warn('Не удалось применить изменение настройки svaib.'); }
        }
        return { ...next };
      });
      pending = update.then(() => {}, () => {});
      return update;
    },
    onChange(listener) { listeners.push(listener); },
  } };
}

export function registerWorkplaceSettingsRpc(
  bb: BbPluginApi, { handle, custom, upgradeReady }: Opened,
  capabilities: { shortListSupported: boolean; pluginAutoUpdateSupported: () => Promise<boolean> },
) {
  async function view(values: WorkplaceSettingsValues): Promise<WorkplaceSettingsView> {
    const { productionOAuthSession: _session, openRouterApiKey, ...options } = values;
    // The response includes only the presence of the key, not its value.
    return { kind: 'custom', ...options, hasOpenRouterKey: Boolean(openRouterApiKey?.trim()),
      shortListSupported: capabilities.shortListSupported, pluginAutoUpdateSupported: await capabilities.pluginAutoUpdateSupported() };
  }
  if (custom) handle.onChange((next, previous) => {
    if (Object.keys(workplaceSettingsDefaults).some(key => next[key as keyof WorkplaceSettingsValues] !== previous[key as keyof WorkplaceSettingsValues])
      || Boolean(next.openRouterApiKey?.trim()) !== Boolean(previous.openRouterApiKey?.trim())) {
      void bb.realtime.publish(WORKPLACE_SETTINGS_CHANGED, null);
    }
  });
  bb.rpc.register(workplaceSettingsRpc, {
    async workplaceSettings() {
      return custom ? view(await handle.get()) : { kind: 'native' as const, upgradeReady };
    },
    async updateWorkplaceSettings(patch: WorkplaceSettingsPatch) {
      if (!custom) throw new Error('Эти настройки редактируются в штатной форме BB.');
      if (patch.configPath && !isAbsolute(patch.configPath)) throw new Error('Укажи абсолютный путь на компьютере BB.');
      if (!capabilities.shortListSupported && (patch.projectThreadListEnabled !== undefined || patch.projectThreadLimit !== undefined)) {
        throw new Error('Короткий список тредов недоступен в этой версии BB.');
      }
      if (patch.autoUpdateWorkplace === true && !(await capabilities.pluginAutoUpdateSupported())) {
        throw new Error('Автообновление доступно для npm-установки на BB 0.50 и новее.');
      }
      return view(await handle.experimental_set(patch));
    },
  });
}
