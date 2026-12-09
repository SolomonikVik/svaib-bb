import { z } from 'zod';

export const nativePiRegistrationSchema = z.object({
  command: z.string().min(1), args: z.array(z.string()).max(16), agentDir: z.string().min(1),
}).strict();
export type NativePiRegistration = z.infer<typeof nativePiRegistrationSchema>;
export const nativePiStatusSchema = z.object({
  installed: z.boolean(), registration: nativePiRegistrationSchema.nullable(),
  profile: z.enum(['absent', 'ready', 'restricted', 'blocked']), hasCredential: z.boolean(), canReplaceKey: z.boolean(),
}).strict();
export type NativePiStatus = z.infer<typeof nativePiStatusSchema>;
const keyInput = z.object({
  apiKey: z.string().max(512).regex(/^sk-kimi-[A-Za-z0-9_-]+$/, 'Нужен ключ из консоли Kimi Code.'),
  replaceKey: z.boolean().optional(), diagnosticId: z.uuid().optional(),
}).strict();
export const kimiPiHostMethods = {
  kimiPiNativeInspect: { input: z.null(), output: nativePiStatusSchema, experimental_retryable: true },
  kimiPiNativePrepare: { input: keyInput, output: nativePiRegistrationSchema },
};
