import { experimental_spawnPortableProcess as spawnPortable, experimental_killPortableProcess as killPortable } from '@get-bb/plugin-sdk/provider-bridge';
import type { NativePiRegistration } from './kimi-pi-contract';

const platformVariables = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT']);
export const piProbeCredential = 'svaib-offline-probe';
export const isPiProbeObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function redactPiModels(models: Record<string, unknown>) {
  return JSON.stringify(models, (key, value: unknown) => {
    if (key === 'apiKey' && typeof value === 'string') return piProbeCredential;
    if (key === 'headers' && isPiProbeObject(value))
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, typeof item === 'string' ? piProbeCredential : item]));
    return value;
  });
}

/** A disposable RPC process. The caller supplies only the configuration needed for the probe. */
export async function runPiProbe<T>(pi: NativePiRegistration, cwd: string, signal: AbortSignal, probe: {
  args: string[];
  request?: Record<string, unknown>;
  credentialEnv?: Record<string, string>;
  read: (line: string) => T | undefined;
}): Promise<T | null> {
  signal.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => platformVariables.has(key.toUpperCase())));
  return new Promise<T | null>(resolve => {
    const child = spawnPortable({ command: pi.command, args: [...pi.args, '--mode', 'rpc', '--no-session', '--no-extensions',
      '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-tools', ...probe.args],
    cwd, env: { ...env, ...probe.credentialEnv, HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, TMPDIR: cwd,
      PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let result: T | null = null, buffer = '', total = 0, stopping = false, settled = false;
    let cleanup: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(cleanup); signal.removeEventListener('abort', stop);
      resolve(result);
    };
    const stop = () => {
      if (settled || stopping) return;
      stopping = true;
      child.stdin?.destroy();
      try {
        if (process.platform !== 'win32' && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        } else killPortable(child, 'SIGKILL');
      } catch { /* Bounded close below. */ }
      cleanup = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); finish(); }, 750);
    };
    const timer = setTimeout(stop, 10_000);
    child.stderr?.on('data', () => {}); // Do not log model metadata or profile errors.
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopping) return;
      total += chunk.length;
      if (total > 128 * 1024) { stop(); return; }
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const parsed = probe.read(line);
        if (parsed === undefined) continue;
        result = parsed;
        stop();
        break;
      }
    });
    child.once('error', finish);
    child.once('close', finish);
    child.stdin?.on('error', stop);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    else if (probe.request) child.stdin?.write(JSON.stringify(probe.request) + '\n');
  });
}
