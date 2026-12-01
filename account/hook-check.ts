import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { experimental_hostToolchain as toolchain } from '@get-bb/plugin-sdk/process';
import { installedHookStamp } from './hook-stamp';
import { officialGit } from '../harness-source';
import { ownedLegacyMarketplace } from '../legacy-source-relocation';
import { standaloneRoot } from '../standalone-paths';
import { hostCodexRoot, nativeHookAutomaticForProfile, withCodexProfileWriter } from './hook-native';

export async function checkInstalledCodexHooks(previous: string | null, signal: AbortSignal, legacyRoot: string,
  root = hostCodexRoot(), cwd = homedir()) {
  if (!isAbsolute(root)) throw new Error('Не удалось определить профиль Codex.');
  const { installed, stamp } = await installedHookStamp(root, signal);
  if (!installed || stamp === previous) return { root, stamp };
  const executable = toolchain.resolve('codex');
  if (!executable) return null;
  await withCodexProfileWriter(root, () => nativeHookAutomaticForProfile({ executable, cwd }, signal, root, async config => {
    if (config?.plugins?.['svaib@svaib']?.enabled !== true) return false;
    const market = config.marketplaces?.svaib;
    if (market?.source_type === 'git') return officialGit(market.source);
    return market?.source_type === 'local' && typeof market.source === 'string'
      && await ownedLegacyMarketplace(market.source, 'codex', legacyRoot, standaloneRoot());
  }));
  // Keep the BEFORE stamp. A concurrent update or our own config write must be
  // rechecked on the next pass before the new metadata can suppress native checks.
  return { root, stamp };
}
