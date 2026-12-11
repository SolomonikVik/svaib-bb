import { z } from 'zod';

// This identifies a plugin-owned conversation. It grants no access to the
// selection or files, which are checked separately by the command tool.
export const viewTaskLaunchSchema = z.object({
  schema: z.literal(1),
  task: z.literal('svaib-view-tasks'),
  taskCommandReceipt: z.string().uuid(),
  workspaceCompanyId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
}).strict();

export function viewTaskLaunch(workspaceCompanyId: string, taskCommandReceipt: string) {
  return viewTaskLaunchSchema.parse({ schema: 1, task: 'svaib-view-tasks', workspaceCompanyId, taskCommandReceipt });
}
