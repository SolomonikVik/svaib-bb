import { z } from 'zod';

// Routes plugin-owned chats, while View still verifies the company and folder.
export const spaceConstructorLaunchSchema = z.object({
  schema: z.literal(1),
  task: z.literal('svaib-space-constructor'),
  workspaceCompanyId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
}).strict();

export function spaceConstructorLaunch(workspaceCompanyId: string) {
  return spaceConstructorLaunchSchema.parse({ schema: 1, task: 'svaib-space-constructor', workspaceCompanyId });
}
