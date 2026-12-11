import type { BbPluginApi } from '@get-bb/plugin-sdk';

export const pluginAutoUpdateSettings = {
  autoUpdateWorkplace: {
    type: 'boolean', label: 'Автоматически обновлять svaib-плагин (BB 0.50+)', default: false,
  },
} as const;

const packageSource = 'npm:bb-plugin-svaib-workplace';
const attemptKey = 'workplace-auto-update:last-attempt';
const retryDelayMs = 24 * 60 * 60 * 1000;

function supportsExpectedVersion(version: string) {
  const match = /^(\d+)\.(\d+)\.\d+(?:\+[a-z\d.-]+)?$/i.exec(version);
  return match !== null && (Number(match[1]) > 0 || Number(match[2]) >= 50);
}

function supportsSource(requested: string) {
  return requested === packageSource || requested.startsWith(packageSource + '@');
}

export async function supportsPluginAutoUpdate(bb: BbPluginApi) {
  try {
    const { currentVersion } = await bb.sdk.system.version();
    if (!supportsExpectedVersion(currentVersion)) return false;
    return supportsSource((await bb.sdk.plugins.getSource({ pluginId: bb.pluginId })).requested);
  } catch {
    return false;
  }
}

export function registerPluginAutoUpdate(
  bb: BbPluginApi, settings: () => Promise<{ autoUpdateWorkplace: boolean }>,
) {
  const { plugins, system } = bb.sdk;
  bb.background.schedule('workplace-auto-update', '*/30 * * * *', async () => {
    if (!(await settings()).autoUpdateWorkplace) return;
    try {
      const pluginId = bb.pluginId;
      const source = await plugins.getSource({ pluginId });
      if (!supportsSource(source.requested)) return;
      if ((await system.appUpdate()).runningThreadCount !== 0) return;
      // Before BB 0.50.0 the SDK silently sends an empty update request body.
      if (!supportsExpectedVersion((await system.version()).currentVersion)) return;

      const update = (await plugins.checkUpdates({ pluginId })).find(item => item.id === pluginId);
      if (update?.outcome !== 'update-available' || !update.candidate) return;
      const { version } = update.candidate;
      const attempt = await bb.storage.kv.get<{ version: string; at: number }>(attemptKey);
      if (attempt?.version === version && Date.now() - attempt.at < retryDelayMs) return;
      if ((await plugins.experimental_updateJobs.list()).some(job =>
        job.pluginId === pluginId && (job.state === 'queued' || job.state === 'running'),
      )) return;

      // Recheck after the network lookup. BB has no atomic idle-only plugin update.
      if (!(await settings()).autoUpdateWorkplace || (await system.appUpdate()).runningThreadCount !== 0) return;
      // Keep the attempt across a reload or rollback of this plugin.
      await bb.storage.kv.set(attemptKey, { version, at: Date.now() });
      // Return as soon as BB owns the job. Do not wait for our own replacement.
      // The BB 0.50 SDK sends expectedVersion even when older declarations omit it.
      const request = { pluginId, expectedVersion: version };
      await plugins.experimental_startUpdate(request);
    } catch {
      // Do not log private registry URLs or request details. BB records job results.
      throw new Error('Не удалось запустить автоматическое обновление svaib-плагина.');
    }
  });
}
