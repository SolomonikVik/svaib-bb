import { join, win32 } from 'node:path';
import { spawnNativeCommand } from './native-command';
import type { RuntimeView } from './runtime-contract';

/** User environment persists independently of BB; the machine PATH is untouched. */
export async function persistHookEnvironment(root: string, view: RuntimeView, signal: AbortSignal,
  options: { env?: NodeJS.ProcessEnv } = {}) {
  if (process.platform !== 'win32' || view.step === 'cancelled') return;
  const python = view.missing?.includes('python') ? undefined : view.python;
  const bash = view.missing?.includes('bash') ? undefined : view.bash;
  if (!python && !bash) return;
  const env = options.env ?? process.env;
  const powershell = win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
    $ErrorActionPreference = 'Stop'
    if ($env:SVAIB_RUNTIME_PYTHON) {
      $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
      try {
        $bin = $env:SVAIB_RUNTIME_BIN
        $old = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
        $paths = @($old -split ';' | Where-Object { $_ -and $_ -ne $bin })
        $key.SetValue('Path', (@($bin) + $paths -join ';'), $kind)
      } finally { $key.Dispose() }
      [Environment]::SetEnvironmentVariable('SVAIB_PYTHON', $env:SVAIB_RUNTIME_PYTHON, 'User')
    }
    if ($env:SVAIB_RUNTIME_BASH) {
      [Environment]::SetEnvironmentVariable('CLAUDE_CODE_GIT_BASH_PATH', $env:SVAIB_RUNTIME_BASH, 'User')
    }
  `;
  await new Promise<void>((resolve, reject) => {
    const child = spawnNativeCommand(powershell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: { ...env, SVAIB_RUNTIME_BIN: join(root, 'bin'), SVAIB_RUNTIME_PYTHON: python ?? '',
        SVAIB_RUNTIME_BASH: bash ?? '' }, signal, shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    child.stdin.end(); child.stdout.resume();
    const timer = setTimeout(() => child.kill(), 15_000);
    child.once('error', () => { clearTimeout(timer); reject(new Error('Не удалось сохранить пользовательское окружение хуков.')); });
    child.once('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('Не удалось сохранить пользовательское окружение хуков.')); });
  });
}
