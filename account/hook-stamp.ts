import { createHash } from 'node:crypto';
import { lstat, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

// Metadata only. Codex fingerprints the whole installed bundle, including scripts
// edited in place. Like Codex, omit generated Python bytecode and environments.
export async function installedHookStamp(root: string, signal: AbortSignal) {
  const cache = join(root, 'plugins', 'cache', 'svaib', 'svaib');
  const hash = createHash('sha256').update(root);
  async function visit(path: string): Promise<void> {
    signal.throwIfAborted();
    const entry = await lstat(path, { bigint: true });
    hash.update(JSON.stringify([path, String(entry.dev), String(entry.ino), String(entry.size), String(entry.mtimeNs), String(entry.ctimeNs)]));
    if (!entry.isDirectory()) return;
    for (const name of (await readdir(path)).sort()) {
      if (name === '__pycache__' || name === '.venv' || name.endsWith('.pyc') || name.endsWith('.egg-info')) continue;
      await visit(join(path, name));
    }
  }
  try { await visit(cache); } catch (error) {
    if (!missing(error)) throw error;
    // Bind absence to an existing directory on this filesystem. A hidden or
    // different host mount must not look identical just because both say ENOENT.
    let parent = cache;
    while (true) {
      signal.throwIfAborted();
      try {
        const dir = await stat(parent, { bigint: true });
        return { installed: false, stamp: createHash('sha256').update(JSON.stringify(
          [root, parent, String(dir.dev), String(dir.ino)])).digest('hex') };
      } catch (err) {
        if (!missing(err) || dirname(parent) === parent) throw err;
        parent = dirname(parent);
      }
    }
  }
  try {
    const file = await stat(join(root, 'config.toml'), { bigint: true });
    hash.update(JSON.stringify([String(file.dev), String(file.ino), String(file.size), String(file.mtimeNs), String(file.ctimeNs)]));
  } catch (error) { if (!missing(error)) throw error; }
  return { installed: true, stamp: hash.digest('hex') };
}
