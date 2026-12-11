import { z } from 'zod';
import { parseJsonBytes, readBodyBounded } from '@hivemagnus/hive-common/fetch';
import { createServiceTokenProvider, type ServiceTokenProvider } from '@hivemagnus/hive-common/oathweave';
import { createCaFetch } from '@hivemagnus/hive-common/registry';
import { HttpError } from '../middleware/error-handler.js';
import { getValidatedEnv } from '../utils/env.js';
import { activeLinkedProducts, opsAgentDirectoryUrl } from './agent-server-directory.js';
import {
  dispatchSkillsJob, observeSkillsJob, readSkillsExecutorSettings, readSkillsTargetPosture,
  skillJobRequest, skillsCommandId, type SkillsExecutionRegistry,
} from './hiveskills-executor.js';

const offerSchema = skillJobRequest.extend({
  id: z.uuid(), kind: z.enum(['dispatch', 'reconcile']), leaseId: z.uuid(), leaseExpiresAt: z.iso.datetime(),
  attempt: z.number().int().positive(), magnusJobId: z.string().min(1).max(200).nullable(),
});
type LinkedSkills = Awaited<ReturnType<typeof activeLinkedProducts>>[number];
const POLL_INTERVAL_MS = 30_000;
const MAX_PARALLEL_REGISTRIES = 4;
const MAX_OFFER_BYTES = 4 * 1024 * 1024;
const DEPLOYMENT_PERMISSION = 'hiveskills:deployments:execute';

function registryClient(link: LinkedSkills, token: ServiceTokenProvider, signal: AbortSignal) {
  const fetch = createCaFetch({ ca: link.ca });
  return async (path: string, method: 'GET' | 'POST' | 'PUT' = 'GET', data?: unknown): Promise<Response> => {
    const url = new URL('/api/hiveskills/v1/' + path, link.origin);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const response = await fetch(url, { method, redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + await token.token(), ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      if (response.status !== 401 || attempt === 1) return response;
      await response.body?.cancel();
      token.invalidate();
    }
  };
}

async function acceptOffer(registry: SkillsExecutionRegistry, request: ReturnType<typeof registryClient>, signal: AbortSignal) {
  const response = await request('deployments/pending');
  if (response.status === 204) return;
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`HiveSkills pending returned HTTP ${response.status}`);
  }
  const offer = offerSchema.parse(parseJsonBytes(await readBodyBounded(response, MAX_OFFER_BYTES)));
  const expiresAt = Date.parse(offer.leaseExpiresAt);
  const jobId = skillsCommandId(registry.registryId, offer.id);
  if (expiresAt <= Date.now() || signal.aborted) return;
  if (offer.magnusJobId !== null && offer.magnusJobId !== jobId) throw new Error('HiveSkills named a different admitted job');
  const outcome = await (offer.kind === 'reconcile' || offer.magnusJobId !== null
    ? observeSkillsJob(registry, offer.target, offer.id)
    : dispatchSkillsJob(registry, offer.id, offer, expiresAt))
    .catch((error: unknown) => {
      if (error instanceof HttpError && error.code === 'SKILLS_LEASE_EXPIRED') return null;
      const absent = error instanceof HttpError && error.status === 404 && error.message === 'Job has not been admitted';
      return { jobId, status: absent ? 'not_admitted' : 'unknown',
        result: absent ? 'No durable operation was admitted for this job' : 'Binding or operation ownership requires review' };
    });
  if (!outcome) return;
  const recorded = await request(`deployments/${offer.id}/result`, 'POST', { leaseId: offer.leaseId, ...outcome });
  await recorded.body?.cancel();
  if (!recorded.ok) throw new Error(`HiveSkills result returned HTTP ${recorded.status}`);
}

export async function pollLinkedHiveSkills(
  tokenFor: (audience: string) => ServiceTokenProvider, signal: AbortSignal,
): Promise<void> {
  const configured = readSkillsExecutorSettings();
  const links = await activeLinkedProducts('hiveskills', Object.keys(configured));
  for (let offset = 0; offset < links.length && !signal.aborted; offset += MAX_PARALLEL_REGISTRIES) {
    await Promise.all(links.slice(offset, offset + MAX_PARALLEL_REGISTRIES).map(async (link) => {
      const registry: SkillsExecutionRegistry = { ...configured[link.id]!, registryId: link.id,
        authentication: { method: 'linked-pull', origin: link.origin, ca: link.ca } };
      const request = registryClient(link, tokenFor(link.audience), signal);
      try {
        await acceptOffer(registry, request, signal);
        for (const target of Object.keys(registry.targets)) {
          signal.throwIfAborted();
          const posture = await readSkillsTargetPosture(registry, target).catch(() => null);
          if (!posture) continue;
          const response = await request(`targets/${target}/posture`, 'PUT', { ...posture, observedAt: new Date().toISOString() });
          await response.body?.cancel();
          if (!response.ok && response.status !== 404) throw new Error(`HiveSkills posture returned HTTP ${response.status}`);
        }
      } catch {
        if (!signal.aborted) console.warn('[hiveskills-pull] A linked registry poll failed; its durable jobs can reconcile on the next lease');
      }
    }));
  }
}

export function startLinkedHiveSkillsPull(): () => Promise<void> {
  const base = opsAgentDirectoryUrl();
  if (!base) return async () => {};
  const env = getValidatedEnv();
  const controller = new AbortController();
  const clients = new Map<string, ServiceTokenProvider>();
  let current: Promise<void> | undefined;
  const run = () => {
    if (current) return;
    current = pollLinkedHiveSkills((audience) => {
      const cached = clients.get(audience);
      if (cached) return cached;
      const client = createServiceTokenProvider({
        tokenUrl: base + '/oauth/token', clientId: env.MAGNUS_AGENT_DIRECTORY_CLIENT_ID!,
        clientSecret: env.MAGNUS_AGENT_DIRECTORY_CLIENT_SECRET!, clientAuth: 'client_secret_basic',
        audience, scope: DEPLOYMENT_PERMISSION,
      });
      clients.set(audience, client);
      return client;
    }, controller.signal).catch(() => {
      if (!controller.signal.aborted) console.warn('[hiveskills-pull] Cannot read linked registry configuration');
    }).finally(() => { current = undefined; });
  };
  run();
  const timer = setInterval(run, POLL_INTERVAL_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    controller.abort();
    await current;
  };
}
