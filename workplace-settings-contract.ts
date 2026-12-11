import { z } from 'zod';
import { DEFAULT_PROJECT_THREAD_LIMIT } from './project-thread-limit';

const threadLimit = z.number().int().positive();
const optionValues = z.object({
  projectThreadListEnabled: z.boolean(),
  projectThreadLimit: threadLimit,
  autoUpdateHarness: z.boolean(),
  autoUpdateWorkplace: z.boolean(),
  autoTrustCodexHooks: z.boolean(),
  autoTrustPiWorkspaces: z.boolean(),
  configPath: z.string(),
  openRouterTranscription: z.boolean(),
  openRouterImages: z.boolean(),
}).strict();

export const workplaceSettingsDefaults: z.infer<typeof optionValues> = {
  projectThreadListEnabled: false,
  projectThreadLimit: DEFAULT_PROJECT_THREAD_LIMIT,
  autoUpdateHarness: true,
  autoUpdateWorkplace: false,
  autoTrustCodexHooks: true,
  autoTrustPiWorkspaces: false,
  configPath: '',
  openRouterTranscription: false,
  openRouterImages: false,
};

export const storedWorkplaceSettings = optionValues.extend({
  openRouterApiKey: z.string().optional(),
  productionOAuthSession: z.string().optional(),
}).strict();
export type WorkplaceSettingsValues = z.infer<typeof storedWorkplaceSettings>;

const configuredView = optionValues.extend({
  kind: z.literal('custom'),
  shortListSupported: z.boolean(),
  pluginAutoUpdateSupported: z.boolean(),
  hasOpenRouterKey: z.boolean(),
}).strict();
export type WorkplaceSettingsView = z.infer<typeof configuredView>;
const settingsView = z.discriminatedUnion('kind', [configuredView, z.object({
  kind: z.literal('native'), upgradeReady: z.boolean(),
}).strict()]);

export const workplaceSettingsPatch = optionValues.partial().extend({
  configPath: z.string().trim().max(4096).optional(),
  openRouterApiKey: z.string().trim().min(1).max(4096).nullable().optional(),
}).strict().refine(value => Object.keys(value).length > 0);
export type WorkplaceSettingsPatch = z.infer<typeof workplaceSettingsPatch>;
export const WORKPLACE_SETTINGS_CHANGED = 'workplace-settings-changed';
export const workplaceSettingsRpc = {
  workplaceSettings: { input: z.null(), output: settingsView },
  updateWorkplaceSettings: { input: workplaceSettingsPatch, output: configuredView },
} as const;
export type WorkplaceSettingsDisplay = z.infer<typeof settingsView>;
