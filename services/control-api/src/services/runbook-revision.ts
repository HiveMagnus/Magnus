import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../middleware/error-handler.js';
import { getSkillsDir } from './skill-service.js';

export const runbookRevisionSchema = z.object({
  name: z.string().regex(/^[a-z0-9-]{1,100}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type RunbookRevision = z.infer<typeof runbookRevisionSchema>;

const changed = () => new HttpError(409, 'RUNBOOK_CHANGED', 'Runbook missing or changed. Review the current revision and request a new plan.');

/** Only evidence is read from a generated draft. Commands always come from the
 * existing server-owned remediation catalogue, never from these files. */
export async function readRunbookRevision(name: string): Promise<RunbookRevision> {
  if (!runbookRevisionSchema.shape.name.safeParse(name).success) throw changed();
  try {
    const root = await realpath(getSkillsDir());
    const dir = join(root, name);
    if (await realpath(dir) !== dir) throw changed();
    const entries = await readdir(dir, { withFileTypes: true });
    if (entries.length > 32 || !entries.some(file => file.name === 'README.md') ||
      !entries.some(file => file.name === 'manifest.json')) throw changed();
    const files = [];
    let total = 0;
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (!entry.isFile()) throw changed();
      const file = await open(join(dir, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        total += stat.size;
        if (!stat.isFile() || stat.nlink !== 1 || total > 1024 * 1024) throw changed();
        const bytes = await file.readFile();
        if (bytes.length !== stat.size || (await file.stat()).mtimeMs !== stat.mtimeMs) throw changed();
        if (entry.name === 'manifest.json') {
          const manifest = JSON.parse(bytes.toString('utf8'));
          if (manifest.name !== name || manifest.draft !== true || !Array.isArray(manifest.tags) || !manifest.tags.includes('runbook')) throw changed();
        }
        files.push([entry.name, createHash('sha256').update(bytes).digest('hex')]);
      } finally {
        await file.close();
      }
    }
    return { name, sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex') };
  } catch {
    throw changed();
  }
}

export async function checkRunbookRevision(revision: RunbookRevision): Promise<void> {
  if ((await readRunbookRevision(revision.name)).sha256 !== revision.sha256) throw changed();
}
