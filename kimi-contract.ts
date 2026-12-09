import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const kimiAgentSchema = z.object({
  id: z.literal('claude-kimi'), displayName: z.literal('Kimi (CC)'), command: z.string().min(1), args: z.array(z.string()).length(1),
  modelCli: z.object({ listArgs: z.array(z.string()).length(2), primaryModels: z.array(z.enum(['k3.1-pro', 'k3.1-pro[1m]'])).length(1) }).strict().optional(),
  nativeSkillRoots: z.object({ user: z.array(z.string()), project: z.array(z.object({ path: z.string(), recursive: z.literal(true), ancestors: z.literal(true) }).strict()) }).strict(),
}).strict();
export type KimiAgent = z.infer<typeof kimiAgentSchema>;
const key = z.string().max(512).regex(/^sk-kimi-[A-Za-z0-9_-]+$/, 'Нужен ключ из консоли Kimi Code.');
export const kimiHostStatusSchema = z.object({
  nodeReady: z.boolean(), nodeVersion: z.string().nullable(),
  profile: z.enum(['absent', 'partial', 'ready', 'blocked']), agent: kimiAgentSchema.nullable(),
  previousAgent: kimiAgentSchema.optional(),
  needsKey: z.boolean().optional(),
  needsLauncherRefresh: z.boolean().optional(),
}).strict();
export type KimiHostStatus = z.infer<typeof kimiHostStatusSchema>;
export const kimiHostMethods = {
  kimiInspect: { input: z.null(), output: kimiHostStatusSchema, experimental_retryable: true },
  kimiPrepare: { input: z.object({ apiKey: key.optional(), diagnosticId: z.uuid().optional() }).strict(), output: kimiAgentSchema },
  kimiReplaceKey: { input: z.object({ apiKey: key, diagnosticId: z.uuid().optional() }).strict(), output: z.null() },
  kimiRefreshCatalog: { input: z.object({ diagnosticId: z.uuid().optional() }).strict(), output: kimiAgentSchema },
};
export const kimiViewSchema = z.object({
  harness: z.enum(['claude-code', 'pi']).default('claude-code'),
  revision: z.number().int().nonnegative(),
  canReplaceKey: z.boolean(),
  registrationGeneration: z.uuid().nullable().optional(),
  stage: z.enum(['intro', 'harness', 'key', 'installing', 'registration', 'restart', 'complete', 'blocked']),
  message: z.string(), manualRegistration: z.string().nullable(),
  phase: z.enum(['components', 'access']).nullable().default(null),
  catalogCheckedAt: z.number().nullable().default(null),
}).strict();
export type KimiView = z.infer<typeof kimiViewSchema>;
export const kimiRpcContract = defineRpcContract({
  kimiSetupProfile: { input: z.object({ harness: z.enum(['claude-code', 'pi']),
    action: z.enum(['status', 'open', 'apply', 'replace']), apiKey: key.optional(),
  }).strict().refine(input => input.action === 'replace' ? !!input.apiKey : input.action === 'apply' || input.apiKey === undefined), output: kimiViewSchema },
});
