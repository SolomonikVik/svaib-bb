import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const autoRouterModel = 'openrouter/auto';
// BB's legacy Pi bridge passes the raw ID to --model. Use Pi's built-in
// short ID there, and pass the canonical ID only in the OpenRouter request.
export const piAutoRouterId = 'auto';
export const piAutoRouterModel = `openrouter/${piAutoRouterId}`;
export const isPiOpenRouterModel = (id: string) => id.toLowerCase().startsWith('openrouter/');
export const piAutoOverrideNames = ['PI_CODING_AGENT_DIR', 'BB_PI_BRIDGE_ARGS', 'BB_PI_BRIDGE_COMMAND'] as const;
export const minimumAutoRouterPiVersion = '1.5.1';
export const autoRouterTiers = ['low', 'medium', 'high'] as const;
export const autoRouterTierSchema = z.enum(autoRouterTiers);
export type AutoRouterTier = z.infer<typeof autoRouterTierSchema>;
// Pi falls back to Minimal from Off. BB's Pi picker does not expose Minimal,
// so only Low, Medium and High appear there.
export const autoRouterEffortMap = { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null } as const;

const status = z.object({
  pi: z.enum(['missing', 'update', 'ready']),
  credential: z.enum(['missing', 'external', 'key']),
}).strict();
export type PiOpenRouterStatus = z.infer<typeof status>;

export const piOpenRouterInput = z.object({
  apiKey: z.string().regex(/^sk-or-v1-[a-zA-Z0-9_-]+$/).max(512).optional(),
  replaceKey: z.literal(true).optional(),
}).strict().refine(value => !value.replaceKey || !!value.apiKey);
export type PiOpenRouterInput = z.infer<typeof piOpenRouterInput>;

const check = z.enum(['loaded', 'configuration', 'failed']);
export type PiOpenRouterCheck = z.infer<typeof check>;
const working = z.object({ state: z.literal('working'), operationId: z.uuid() }).strict();
const inspection = z.discriminatedUnion('state', [
  z.object({ state: z.literal('ready'), profile: status }).strict(),
  working,
  z.object({ state: z.literal('saved'), profile: status, check, catalogReady: z.boolean() }).strict(),
  z.object({ state: z.literal('blocked'), message: z.string() }).strict(),
]);
export type PiOpenRouterView = z.infer<typeof inspection>;
export const piOpenRouterRpc = defineRpcContract({
  piOpenRouterStatus: { input: z.union([z.null(), z.object({ refresh: z.literal(true) }).strict(),
    z.object({ operationId: z.uuid() }).strict()]), output: inspection },
  piOpenRouterSave: { input: piOpenRouterInput, output: z.discriminatedUnion('state', [working, z.object({ state: z.literal('busy') }).strict()]) },
});
export const piOpenRouterHostMethods = {
  piOpenRouterInspect: { input: z.object({ environmentCredential: z.boolean() }).strict(), output: status },
  piOpenRouterApply: { input: z.object({ setup: piOpenRouterInput, environmentCredential: z.boolean(),
    credentialNames: z.array(z.string()) }).strict(), output: status },
  piOpenRouterVerify: { input: z.object({}).strict(), output: check },
};
