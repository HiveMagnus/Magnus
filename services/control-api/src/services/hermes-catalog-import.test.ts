import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ root: '', publish: vi.fn() }));
vi.mock('@hivemagnus/magnus-skills', () => ({
  getSkillsDir: () => fixture.root,
  listManifests: () => ['unfinished', 'review', 'ready'].map(name => ({ name, version: '1.0.0', entryPoint: 'run.sh' })),
}));
vi.mock('../db/index.js', () => ({ getDb: () => ({ hermesInstallation: { findMany: async () => [] } }) }));
vi.mock('./hermes-registry-service.js', () => ({ publishRevision: fixture.publish }));

const { importPackageSkills } = await import('./hermes-catalog-import.js');
const { createSkill, updateSkillFile } = await import('./skill-service.js');

it('imports ready skills only when the default package directory also contains drafts', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'catalogue-'));
  vi.stubEnv('SKILLS_DIR', fixture.root);
  try {
    await createSkill({ name: 'unfinished', version: '1.0.0' });
    await createSkill({ name: 'review', version: '1.0.0', proposal: { readme: 'Under review' } });
    await createSkill({ name: 'ready', version: '1.0.0' });
    for (const name of ['review', 'ready']) await updateSkillFile(name, 'run.sh', '#!/bin/sh\necho example\n');
    fixture.publish.mockResolvedValue({ duplicate: false, revision: { status: 'held' } });
    expect(await importPackageSkills()).toEqual({ published: 1, held: 1, targets: 0 });
    expect(fixture.publish).toHaveBeenCalledTimes(1);
    expect(fixture.publish).toHaveBeenCalledWith(expect.objectContaining({ slug: 'ready' }));
  } finally {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
