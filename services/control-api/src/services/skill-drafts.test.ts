import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { errorHandler } from '../middleware/error-handler.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ audit: vi.fn(), queue: vi.fn(), libraryFile: vi.fn(), claim: vi.fn() }));
vi.mock('./audit-service.js', () => ({ logAuditEvent: mocks.audit }));
vi.mock('./queued-command.js', () => ({ runQueuedCommand: mocks.queue }));
vi.mock('../db/index.js', () => ({ getDb: () => ({ libraryFile: { findUnique: mocks.libraryFile }, node: { findUnique: async () => ({ status: 'ONLINE' }) } }) }));
vi.mock('../middleware/auth.js', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  requireRole: () => async (_c: unknown, next: () => Promise<void>) => next(),
  getUser: () => ({ userId: 'operator', email: 'operator@example.com' }),
}));
vi.mock('./control-host-reach.js', () => ({ assertNodeOperationReach: vi.fn() }));
const { executeAiTool } = await import('./ai-tools.js');
vi.mock('../utils/idempotency.js', () => ({ enforceIdempotencyFromHeader: mocks.claim }));
const { libraryRouter } = await import('../routes/library.js');
const { skillsRouter } = await import('../routes/skills.js');
const { cronRouter } = await import('../routes/cron.js');
const app = new Hono().onError(errorHandler).route('/skills', skillsRouter).route('/cron', cronRouter).route('/library', libraryRouter);
const { publishVersion, syncFromFilesystem } = await import('./skill-registry-service.js');
const { createSkill, getSkill, updateSkill, updateSkillFile } = await import('./skill-service.js');

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'magnus-draft-'));
  vi.stubEnv('SKILLS_DIR', root);
  vi.clearAllMocks();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it.each(['createSkillDraft', 'generateRunbook', 'createSkill'])('prevents false success from %s', async (tool) => {
  const name = 'check-example';
  if (tool === 'createSkill') await createSkill({ name, version: '1.0.0' });
  else {
    const result = await executeAiTool({ name: tool, arguments: { name, description: 'Example', scenario: 'Check a service' } });
    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ created: true, draft: true });
    if (tool === 'generateRunbook') {
      const { readRunbookRevision, checkRunbookRevision } = await import('./runbook-revision.js');
      const revision = await readRunbookRevision(name);
      expect(result.result).toMatchObject({ revision });
      await checkRunbookRevision(revision);
      await updateSkillFile(name, 'notes.txt', 'Updated guidance');
      await expect(checkRunbookRevision(revision)).rejects.toMatchObject({ code: 'RUNBOOK_CHANGED' });
    }
    expect(await readFile(join(root, name, 'README.md'), 'utf8')).toContain('This draft cannot run');
  }
  const command = spawnSync('bash', [join(root, name, 'run.sh')], { encoding: 'utf8' });
  expect(command.status).toBe(1);
  expect(command.stderr).toMatch(/draft/i);
  expect(command.stdout).not.toMatch(/passed|successfully/i);
  expect(await getSkill(name)).toMatchObject({ draft: true });
  const run = await executeAiTool({ name: 'runSkill', arguments: { skillName: name, nodeId: 'test-node' } }, { actorId: 'reviewer' });
  expect(run).toMatchObject({ success: false, error: expect.stringMatching(/draft/i) });
  expect(mocks.queue).not.toHaveBeenCalled();
});

it('keeps the proposal out of shell source and preserves draft state after editing', async () => {
  const name = 'review-example';
  const scriptContent = 'echo unreviewed';
  const created = await executeAiTool({ name: 'createSkillDraft', arguments: { name, scriptContent } }, { actorId: 'operator' });
  expect(created.result).toMatchObject({ created: true, draft: true });
  expect(await readFile(join(root, name, 'proposal.txt'), 'utf8')).toBe(scriptContent);
  expect(await readFile(join(root, name, 'run.sh'), 'utf8')).not.toContain(scriptContent);
  expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(scriptContent);
  await updateSkillFile(name, 'run.sh', '#!/bin/sh\necho review-pending\n');
  const saved = await readFile(join(root, name, 'manifest.json'), 'utf8');
  await expect(updateSkillFile(name, 'manifest.json', saved.replace('"draft": true', '"draft": false')))
    .rejects.toMatchObject({ code: 'SKILL_DRAFT' });
  expect(await updateSkill(name, { description: 'Reviewed text' })).toMatchObject({ draft: true });
  expect((await getSkill(name))?.draft).toBe(true);
  expect((await executeAiTool({ name: 'getSkills', arguments: {} })).result)
    .toMatchObject({ skills: [{ name, draft: true }] });
});

it.each([
  '#!/usr/bin/env bash\nset -euo pipefail\necho "TODO: implement"',
  '#!/usr/bin/env bash\nset -euo pipefail\n\n# old — entry point\necho "old v1.0.0"\n',
  '# Runbook: old\n# Generated by AI Assistant\n# TODO: Implement the operational steps for:\n# TODO: Verify the action was successful\ninfo "Runbook completed successfully."',
])('recognizes a legacy draft without rewriting the original', async (source) => {
  await createSkill({ name: 'old', version: '1.0.0' });
  await updateSkillFile('old', 'run.sh', source);
  await updateSkill('old', { version: '1.0.1' });
  expect((await getSkill('old'))?.draft).toBe(true);
  expect(await readFile(join(root, 'old', 'run.sh'), 'utf8')).toBe(source);
  expect(await syncFromFilesystem('operator')).toEqual({ created: [], updated: [], skipped: ['old'] });
  await expect(publishVersion({ slug: 'old', version: '1.0.0', publishedBy: 'operator' }))
    .rejects.toMatchObject({ code: 'SKILL_DRAFT' });
});

it('permits an implemented skill with unrelated TODOs through the normal command queue', async () => {
  await createSkill({ name: 'report', version: '1.0.0' });
  await updateSkillFile('report', 'run.sh', '#!/bin/sh\n# TODO: add another report\necho ready\n');
  expect((await getSkill('report'))?.draft).toBe(false);
  mocks.queue.mockResolvedValue({ status: 'COMPLETED', exitCode: 0, stdout: 'ready', stderr: '', commandId: 'command-1' });
  const run = await executeAiTool({ name: 'runSkill', arguments: { skillName: 'report', nodeId: 'test-node' } }, { actorId: 'operator' });
  expect(run.result).toMatchObject({ exitCode: 0, commandId: 'command-1' });
  expect(mocks.queue).toHaveBeenCalledWith(expect.objectContaining({ approvedBy: 'operator', nodeId: 'test-node' }));
});

it('refuses draft publication, deployment and direct skill scheduling through the HTTP API', async () => {
  const post = (path: string, body: object) => app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const created = await post('/skills', { name: 'example', version: '1.0.0' });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ data: { draft: true } });
  for (const result of [
    await post('/skills/registry/example/publish', { version: '1.0.0' }),
    await post('/skills/push', { skillName: 'example', nodeIds: ['test-node'] }),
    await post('/cron', { nodeId: 'test-node', name: '[AI] example', command: '~/.magnus/skills/example/run.sh', schedule: '0 * * * *' }),
  ]) {
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: { code: 'SKILL_DRAFT' } });
  }
});

it('checks the requested script even when the manifest now points to an implemented action', async () => {
  await createSkill({ name: 'example', version: '1.0.0' });
  await updateSkillFile('example', 'report.sh', '#!/bin/sh\necho report\n');
  await updateSkill('example', { entryPoint: 'report.sh' });
  const result = await executeAiTool({ name: 'runSkill', arguments: { skillName: 'example', nodeId: 'test-node' } });
  expect(result).toMatchObject({ success: false, error: expect.stringMatching(/draft/i) });
  expect(mocks.queue).not.toHaveBeenCalled();
});

it('rejects draft library deployments before claiming retries or connecting to a node', async () => {
  await createSkill({ name: 'example', version: '1.0.0' });
  for (const [kind, payload] of [
    ['cronjob', { command: '/opt/magnus/skills/example/1.0.0/run.sh' }],
    ['skill', { manifest: { name: 'example', draft: true } }],
    ['skill', { files: { 'manifest.json': JSON.stringify({ draft: true }) } }],
    ['skill', { files: { 'run.sh': await readFile(join(root, 'example', 'run.sh'), 'utf8') } }],
  ]) {
    mocks.libraryFile.mockResolvedValue({ name: 'example', mimeType: 'application/x-magnus-' + kind, content: JSON.stringify(payload) });
    const response = await app.request('/library/deploy', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileId: 'file', nodeIds: ['test-node'] }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'SKILL_DRAFT' } });
  }
  expect(mocks.claim).not.toHaveBeenCalled();
});
