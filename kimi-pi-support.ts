import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { piAutoOverrideNames as names } from './pi-openrouter-contract';

const legacyLaunch = z.object({ command: z.string(), args: z.tuple([z.string(), z.uuid()]), agentDir: z.string() });
export type KimiPiSupport = Awaited<ReturnType<typeof createKimiPiSupport>>;

export async function createKimiPiSupport(bb: BbPluginApi, hostId: string | null) {
  const saved = legacyLaunch.safeParse(await bb.storage.kv.get('kimi-pi-launch:v1:' + (hostId ?? 'unavailable')));
  const owned = saved.success ? {
    note: 'svaib Kimi/Pi ' + saved.data.args[1],
    values: { PI_CODING_AGENT_DIR: saved.data.agentDir, BB_PI_BRIDGE_ARGS: JSON.stringify(saved.data.args), BB_PI_BRIDGE_COMMAND: saved.data.command },
  } : null;
  let restartRequired = false;
  let migrating: Promise<boolean> | undefined;

  async function environment() {
    if (!hostId || (await bb.sdk.system.config()).primaryHostId !== hostId) throw new Error('PI_WRONG_HOST');
    if (typeof bb.sdk.system.machineEnvironment !== 'function') throw new Error('PI_UNSUPPORTED');
    return (await bb.sdk.system.machineEnvironment()).variables;
  }
  function overrides(variables: Awaited<ReturnType<typeof environment>>) {
    return variables.flatMap(variable => {
      const name = names.find(key => key === variable.name);
      if (!name) return [];
      const ours = !!owned && variable.note === owned.note && (variable.value == null || variable.value === owned.values[name]);
      return [{ name, ours }];
    });
  }
  async function detachLegacy() {
    let current = overrides(await environment());
    if (!current.length || current.some(variable => !variable.ours)) return false;
    if (typeof bb.sdk.system.deleteMachineEnvironmentVariable !== 'function') throw new Error('PI_UNSUPPORTED');
    // Detach only the old BB registration. The old profile and its files are never opened.
    for (const name of [...names].reverse()) {
      if (!current.some(variable => variable.name === name)) continue;
      try { await bb.sdk.system.deleteMachineEnvironmentVariable({ name }); }
      catch { throw new Error('PI_RESTORE_FAILED'); }
      current = overrides(await environment());
      if (current.some(variable => !variable.ours)) throw new Error('PI_FOREIGN_ENV');
    }
    if (current.length) throw new Error('PI_RESTORE_FAILED');
    restartRequired = true;
    return true;
  }

  function migrateLegacy() {
    if (!owned || restartRequired) return Promise.resolve(restartRequired);
    return migrating ??= detachLegacy().finally(() => { migrating = undefined; });
  }

  return { migrateLegacy, async nativePreflight() {
    if (await migrateLegacy()) throw new Error('PI_RESTART_REQUIRED');
    const variables = await environment();
    if (overrides(variables).length) throw new Error('PI_FOREIGN_ENV');
    return variables;
  } };
}
