import { z } from 'zod';

export const piTrustStateSchema = z.enum(['ready', 'denied', 'untrusted', 'unsupported', 'failed']);
export type PiTrustState = z.infer<typeof piTrustStateSchema>;
export const piTrustStoreVersions: ReadonlySet<string> = new Set(['1.6.1', '1.8.0']);
const overrides = ['BB_PI_BRIDGE_COMMAND', 'BB_PI_BRIDGE_ARGS', 'PI_CODING_AGENT_DIR'];
export const hasPiTrustOverrides = (names: readonly string[]) => names.some(name => overrides.includes(name.toUpperCase()));
const launchEnvironment = ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'SHELL'];
export const hasPiTrustConfiguredOverrides = (names: readonly string[]) => hasPiTrustOverrides(names) ||
  names.some(name => launchEnvironment.includes(name.toUpperCase()));
export const piTrustNotice: Record<Exclude<PiTrustState, 'ready'>, string> = {
  denied: 'Pi не получил доверие к папке: действует запрет в профиле Pi.',
  untrusted: 'В профиле Pi больше нет доверия к папке. Плагин не выдаёт его повторно автоматически.',
  unsupported: 'Доверие к папке в Pi не настроено: автоматическая настройка не поддерживает этот профиль или версию Pi.',
  failed: 'Доверие к папке в Pi не настроено. Чтобы повторить проверку, выбери эту папку снова.',
};
