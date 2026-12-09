import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { kimiHostMethods } from '../kimi-contract';
import { kimiPiHostMethods } from '../kimi-pi-contract';
import { piOpenRouterHostMethods } from '../pi-openrouter-contract';
import { piTrustStateSchema } from '../pi-workspace-trust-contract';
import { setupPackageInput, setupPackageResult, setupResetResult } from '../runtime-settings-contract';
import { runtimeViewSchema, runtimeContextSchema } from '../runtime-contract';

const hookInput = z.object({ executable: z.string().min(1), cwd: z.string().min(1) }).strict();
const hookReview = z.object({ fingerprint: z.string().regex(/^[0-9a-f]{64}$/), hooks: z.array(z.object({
  key: z.string(), currentHash: z.string(), trustStatus: z.string(), command: z.string(), statusMessage: z.string().nullable(), sourcePath: z.string(),
}).strict()).min(1).max(128) }).strict();

export const browserContract = defineRpcContract({
  setupHarness: { input: setupPackageInput.extend({ executable: z.string().min(1), args: z.array(z.string()).max(64).optional() }).strict(), output: setupPackageResult },
  harnessMaintain: { input: z.object({ target: z.object({ provider: runtimeContextSchema.shape.provider,
    executable: z.string().min(1), args: z.array(z.string()).max(64).optional(), cwd: z.string().min(1), configRoot: z.string().optional() }).strict(),
    options: z.object({ install: z.boolean(), update: z.boolean(), trust: z.boolean() }).strict() }).strict(),
    output: z.object({ state: z.enum(['installed', 'updated', 'checked', 'unchanged', 'skipped', 'removed']), message: z.string(), version: z.string().optional(), pluginRoot: z.string().optional(), reason: z.enum(['not-installed', 'damaged']).optional() }).strict() },
  resetHarnessPackage: { input: z.object({ provider: runtimeContextSchema.shape.provider.exclude(['pi']),
    executable: z.string().min(1), args: z.array(z.string()).max(64).optional() }).strict(), output: setupResetResult },
  resetPiSetup: { input: z.object({ executable: z.string().min(1).nullable(), externalKimi: z.boolean() }).strict(),
    output: z.array(setupResetResult) },
  runtimePrepare: { input: z.object({ context: runtimeContextSchema.optional(), portableNode: z.boolean().optional() }).strict(), output: runtimeViewSchema },
  runtimeInspect: { input: runtimeContextSchema.nullable(), output: runtimeViewSchema },
  runtimeCancel: { input: z.null(), output: runtimeViewSchema },
  ...kimiHostMethods,
  ...kimiPiHostMethods,
  ...piOpenRouterHostMethods,
  preparePiWorkspaceTrust: { input: z.object({ root: z.string().min(1), allowGrant: z.boolean() }).strict(), output: piTrustStateSchema },
  // The receipt only skips work. Only the host can identify the profile and approve a hook.
  checkInstalledCodexHooks: { input: z.string().regex(/^[0-9a-f]{64}$/).nullable(), output: z.object({ root: z.string().min(1), stamp: z.string().regex(/^[0-9a-f]{64}$/) }).strict().nullable() },
  automaticHooks: { input: hookInput, output: hookReview.extend({ changed: z.boolean() }).strict() },
  openLogin: {
    input: z.object({ url: z.string().url().refine(value => {
      const url = new URL(value);
      return url.origin === 'https://auth.svaib.com' && !url.username && !url.password;
    }) }).strict(), output: z.null(),
  },
});
