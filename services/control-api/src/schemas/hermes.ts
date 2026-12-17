import { z } from 'zod';

export const hermesJobListQuerySchema = z.object({
  status: z.string().optional(),
  type: z.string().optional(),
  /** Category prefix-matched against `type` (e.g. `install`, `skill_push`, `provider`, `cron`). */
  category: z.string().optional(),
  installationId: z.string().optional(),
  profileId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
