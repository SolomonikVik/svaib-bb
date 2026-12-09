import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { runtimeContextSchema, runtimeViewSchema } from './runtime-contract';

const selection = z.object({ hostId: z.string().min(1),
  context: runtimeContextSchema.extend({ provider: runtimeContextSchema.shape.provider.exclude(['pi']) }),
}).strict();
export const setupPackageInput = z.object({ provider: runtimeContextSchema.shape.provider, install: z.boolean() }).strict();
export const setupPackageResult = z.object({ state: z.enum(['missing', 'installed', 'blocked']), message: z.string() }).strict();
export type SetupPackageResult = z.infer<typeof setupPackageResult>;
export const setupResetResult = z.object({
  state: z.enum(['reset', 'absent', 'skipped']),
  message: z.string(),
}).strict();
export type SetupResetResult = z.infer<typeof setupResetResult>;
export const runtimeSettingsContract = defineRpcContract({
  computerStatus: { input: z.null(), output: runtimeViewSchema },
  computerPrepare: { input: z.null(), output: runtimeViewSchema },
  computerCancel: { input: z.null(), output: runtimeViewSchema },
  installSetupPi: { input: z.null(), output: setupPackageResult },
  setupHarness: { input: setupPackageInput, output: setupPackageResult },
  resetAgentSetup: { input: z.literal('confirmed'), output: z.array(setupResetResult) },
  runtimeHosts: { input: z.null(), output: z.object({ primaryHostId: z.string().nullable(),
    hosts: z.array(z.object({ id: z.string(), name: z.string() }).strict()) }).strict() },
  runtimeStatus: { input: selection, output: runtimeViewSchema },
  runtimeRepair: { input: selection.extend({ portableNode: z.boolean().optional() }).strict(), output: runtimeViewSchema },
  runtimeCancelPreparation: { input: z.object({ hostId: z.string().min(1) }).strict(), output: runtimeViewSchema },
});
