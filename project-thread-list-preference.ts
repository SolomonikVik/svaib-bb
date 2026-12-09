import type { BbPluginApi } from '@get-bb/plugin-sdk';

export const PROJECT_THREAD_LIST_ID = 'project-threads';
const preferenceKey = 'sidebar.threadListProvider';
const nativeList = 'thread-list/thread-list';

// Keep the settings hidden on BB 0.48, even if the switch was saved on a newer version.
export async function projectThreadListSupported(bb: BbPluginApi) {
  try {
    const { currentVersion } = await bb.sdk.system.version();
    const version = /^v?(\d+)\.(\d+)\./.exec(currentVersion ?? '');
    return !!version && (Number(version[1]) > 0 || Number(version[2]) >= 49);
  } catch { return false; }
}

export function projectThreadListSwitcher(bb: BbPluginApi) {
  const preferences = bb.sdk.system.uiPreferences;
  const shortList = `${bb.pluginId}/${PROJECT_THREAD_LIST_ID}`;
  let pending = Promise.resolve();

  return (enabled: boolean, { automaticOnly = false } = {}) => {
    // Settings saves can overlap. Apply each change after the previous write settles.
    pending = pending.then(async () => {
      const current = (await preferences.list()).preferences[preferenceKey];
      if (!current || (automaticOnly && current.value !== '__automatic__')) return;
      const value = enabled ? shortList : nativeList;
      if (current.value === value) return;
      if (!enabled && current.value !== shortList && current.value !== '__automatic__') return;

      await preferences.set({ key: preferenceKey, value, expectedRevision: current.revision });
    }).catch(() => bb.log.warn('Не удалось переключить список тредов. Его можно выбрать в настройках внешнего вида BB.'));
    return pending;
  };
}
