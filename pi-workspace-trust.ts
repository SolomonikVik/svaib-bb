import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { experimental_hostToolchain as toolchain } from '@get-bb/plugin-sdk/process';
import lockfile from 'proper-lockfile';
import { discoverNativePi, nativePiDirectory } from './kimi-pi-native';
import { hasPiTrustOverrides, piTrustStoreVersions, type PiTrustState } from './pi-workspace-trust-contract';

async function entry(path: string, directory = false) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.size > 1024 * 1024))
      throw new Error('Unexpected Pi profile entry');
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

type TrustStore = new (agentDir: string) => { get(cwd: string): boolean | null; set(cwd: string, value: boolean): void };

export async function applyPiWorkspaceTrust(root: string, agentDir: string, ProjectTrustStore: TrustStore, signal: AbortSignal, allowGrant = true): Promise<PiTrustState> {
  signal.throwIfAborted();
  const folder = await lstat(root);
  if (await realpath(root) !== root || !folder.isDirectory()) return 'failed';
  await entry(dirname(agentDir), true);
  await entry(agentDir, true);
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  if (await realpath(agentDir) !== agentDir) return 'failed';
  const trust = join(agentDir, 'trust.json');
  const settings = join(agentDir, 'settings.json');
  // Supported Pi trust stores lock agentDir at trust.json.lock. Use that lock across the
  // whole conditional update: separate SDK get/set calls could erase a denial
  // added by Pi in between. Let the SDK interpret and update the staged copy.
  const release = await lockfile.lock(agentDir, { realpath: false, lockfilePath: trust + '.lock',
    retries: { retries: 4, minTimeout: 20, maxTimeout: 80 } });
  try {
    const staged = await mkdtemp(join(agentDir, '.svaib-pi-trust-'));
    try {
      const draft = join(staged, 'trust.json');
      if (await entry(trust)) await writeFile(draft, await readFile(trust), { mode: 0o600, flag: 'wx' });
      const store = new ProjectTrustStore(staged);
      const decision = store.get(root);
      if (decision !== null) return decision ? 'ready' : 'denied';
      if (await entry(settings)) {
        const profile: unknown = JSON.parse((await readFile(settings, 'utf8')).replace(/^\uFEFF/, ''));
        if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return 'failed';
        const fallback = (profile as { defaultProjectTrust?: unknown }).defaultProjectTrust;
        if (fallback === 'never') return 'denied';
        if (fallback === 'always') return 'ready';
        if (fallback !== undefined && fallback !== 'ask') return 'failed';
      }
      if (!allowGrant) return 'untrusted';
      store.set(root, true);
      const current = await lstat(root);
      if (await realpath(root) !== root || await realpath(agentDir) !== agentDir || !current.isDirectory() ||
          current.dev !== folder.dev || current.ino !== folder.ino) return 'failed';
      signal.throwIfAborted();
      await rename(draft, trust);
      return 'ready';
    } finally { await rm(staged, { recursive: true, force: true }); }
  } finally { await release(); }
}

export async function preparePiWorkspaceTrust(root: string, signal: AbortSignal, allowGrant: boolean): Promise<PiTrustState> {
  await toolchain.refresh();
  if (hasPiTrustOverrides(Object.keys(toolchain.environment()))) return 'unsupported';
  // Intentionally limited to the native npm install used on the pilot. An
  // opaque launcher must not make us write to a guessed profile.
  const agentDir = nativePiDirectory({ env: {} });
  const launch = await discoverNativePi(agentDir, signal);
  if (!launch) return 'unsupported';
  const cli = await realpath(launch.command);
  const dist = dirname(dirname(cli));
  if (cli !== join(dist, 'bundle', 'cli.js')) return 'unsupported';
  const metadata = JSON.parse(await readFile(join(dirname(dist), 'package.json'), 'utf8'));
  if (metadata.name !== '@earendil-works/pi-coding-agent' || !piTrustStoreVersions.has(metadata.version)) return 'unsupported';
  const sdk = await import(pathToFileURL(join(dist, 'index.js')).href);
  if (typeof sdk.ProjectTrustStore !== 'function' || typeof sdk.getAgentDir !== 'function' || sdk.getAgentDir() !== agentDir) return 'unsupported';
  return applyPiWorkspaceTrust(root, agentDir, sdk.ProjectTrustStore, signal, allowGrant);
}
