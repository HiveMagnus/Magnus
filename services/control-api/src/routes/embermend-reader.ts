import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { z } from 'zod';
import { parseJsonBytes, readBodyBounded } from '@hivemagnus/hive-common/fetch';
import { isServerId } from '@hivemagnus/hive-common/link';
import { createServiceTokenProvider } from '@hivemagnus/hive-common/oathweave';
import { timingSafeEqualString } from '@hivemagnus/hive-common/secrets';
import { getDb } from '../db/index.js';
import { HttpError } from '../middleware/error-handler.js';
import { AGENT_SERVER_SNAPSHOT_MAX_AGE_MS, opsAgentDirectoryUrl } from '../services/agent-server-directory.js';
import type { AppVariables } from '../types/index.js';

const grantSchema = z.strictObject({
  tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
  nodeId: z.string().min(1).max(200),
  agentServerId: z.string().refine(isServerId),
  clientId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  clientSecret: z.string().min(32).max(256),
  evidence: z.boolean().default(false),
});
type Grant = z.infer<typeof grantSchema>;
const configSchema = z.strictObject({
  upstream: z.url().refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'embermend'));
  }),
  grants: z.array(grantSchema).min(1).max(256).refine(grants =>
    new Set(grants.map(grant => grant.tokenSha256)).size === grants.length &&
    new Set(grants.map(grant => grant.clientId)).size === grants.length),
});
type Configuration = z.infer<typeof configSchema>;

function loadConfiguration(file: string): Configuration {
  const handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = fstatSync(handle);
    if (!metadata.isFile() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0 || metadata.size > 128 * 1024)
      throw new Error('Invalid protected Embermend reader configuration');
    const parsed = configSchema.safeParse(JSON.parse(readFileSync(handle, 'utf8')) as unknown);
    if (!parsed.success) throw new Error('Invalid Embermend reader configuration');
    return parsed.data;
  } finally { closeSync(handle); }
}

const identifier = '[A-Za-z0-9_-]{1,200}';
const simpleReads = new Set(['/findings', '/exceptions', '/builds', '/entities', '/policies', '/readiness']);
const singleRead = new RegExp(`^/(?:campaigns/${identifier}/report|jobs/${identifier}|evidence/${identifier})$`);
export const embermendReaderPaths = [...simpleReads, '/campaigns/:id/report', '/jobs/:id', '/evidence/:id', '/recommendations'];
const recommendationQuery = z.strictObject({
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).refine(limit => Number(limit) <= 200).optional(),
  after: z.string().regex(/^[A-Za-z0-9._~:-]{1,512}$/).optional(),
});

function readPath(tail: string, query: URLSearchParams): string | undefined {
  if (simpleReads.has(tail) || singleRead.test(tail)) return query.size === 0 ? tail : undefined;
  if (tail !== '/recommendations' || new Set(query.keys()).size !== query.size ||
      !recommendationQuery.safeParse(Object.fromEntries(query)).success) return undefined;
  return tail + (query.size ? '?' + query.toString() : '');
}

async function bound(grant: Grant): Promise<boolean> {
  const directory = opsAgentDirectoryUrl();
  if (!directory) return false;
  return (await getDb().node.count({
    where: { id: grant.nodeId, status: { not: 'DECOMMISSIONED' }, agentServer: {
      id: grant.agentServerId, directory, status: 'active',
      confirmedAt: { gte: new Date(Date.now() - AGENT_SERVER_SNAPSHOT_MAX_AGE_MS) },
    } },
  })) === 1;
}

export function createEmbermendReader(dependencies: {
  configuration: () => Configuration | null;
  bound: (grant: Grant) => Promise<boolean>;
  token: (grant: Grant) => Promise<string>;
  fetch: typeof fetch;
}) {
  const reader = new Hono<AppVariables>();
  reader.on('GET', embermendReaderPaths, async c => {
    const configuration = dependencies.configuration();
    if (!configuration) throw new HttpError(404, 'NOT_FOUND', 'Embermend reader is unavailable');
    const value = c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    const hash = value ? createHash('sha256').update(value).digest('hex') : '';
    const grant = configuration.grants.find(entry => timingSafeEqualString(entry.tokenSha256, hash));
    if (!grant) throw new HttpError(401, 'UNAUTHORIZED', 'Scoped Embermend reader credential required');
    const request = new URL(c.req.url);
    const prefix = '/api/v1/embermend-read';
    const tail = request.pathname.startsWith(prefix + '/') ? request.pathname.slice(prefix.length) : '';
    const path = readPath(tail, request.searchParams);
    if (!path) throw new HttpError(404, 'NOT_FOUND', 'This Embermend read is unavailable');
    if (tail.startsWith('/evidence/') && !grant.evidence)
      throw new HttpError(403, 'FORBIDDEN', 'This reader has no evidence grant');
    if (!await dependencies.bound(grant)) throw new HttpError(403, 'FORBIDDEN', 'The Agent server binding is unavailable');
    const credential = await dependencies.token(grant);
    try {
      const reply = await dependencies.fetch(new URL('/api/v1' + path, configuration.upstream), {
        method: 'GET', headers: { authorization: 'Bearer ' + credential, accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(8_000), cache: 'no-store',
      });
      if (reply.status === 401 || reply.status === 403 || reply.status === 404) {
        await reply.body?.cancel().catch(() => {});
        return c.json({ error: 'READ_REFUSED' }, reply.status, { 'cache-control': 'no-store' });
      }
      if (!reply.ok) {
        await reply.body?.cancel().catch(() => {});
        throw new Error('Embermend did not answer');
      }
      const body = parseJsonBytes(await readBodyBounded(reply, 1024 * 1024));
      return c.body(JSON.stringify(body), 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    } catch {
      throw new HttpError(502, 'EMBERMEND_UNAVAILABLE', 'Embermend did not complete the read');
    }
  });
  return reader;
}

const configurationPath = process.env['MAGNUS_EMBERMEND_READER_CONFIG'];
if (configurationPath) {
  if (!opsAgentDirectoryUrl()) throw new Error('The Embermend reader requires Hive Ops directory configuration');
  loadConfiguration(configurationPath);
}
export const embermendReader = createEmbermendReader({
  configuration: () => configurationPath ? loadConfiguration(configurationPath) : null,
  bound,
  token: async grant => {
    const directory = opsAgentDirectoryUrl();
    if (!directory) throw new HttpError(503, 'EMBERMEND_UNAVAILABLE', 'The Ops directory is unavailable');
    try {
      return await createServiceTokenProvider({ tokenUrl: directory + '/oauth/token', clientId: grant.clientId,
        clientSecret: grant.clientSecret, audience: 'embermend', clientAuth: 'client_secret_basic',
        scope: grant.evidence ? 'embermend:read embermend:evidence' : 'embermend:read' }).token();
    } catch {
      throw new HttpError(503, 'EMBERMEND_UNAVAILABLE', 'Could not authorize the Embermend read');
    }
  },
  fetch: (...parameters) => fetch(...parameters),
});
