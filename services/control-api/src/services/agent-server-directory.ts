import { createInstallationDirectory, formatLinkAudience, isLinkCa, isLinkOrigin, type InstallationDirectory } from '@hivemagnus/hive-common/link';
import { createServiceTokenProvider } from '@hivemagnus/hive-common/oathweave';
import { getDb } from '../db/index.js';
import { getValidatedEnv } from '../utils/env.js';
import { HttpError } from '../middleware/error-handler.js';

export const AGENT_SERVER_SNAPSHOT_MAX_AGE_MS = 3 * 60_000;
type LinkedProduct = 'hivemem' | 'emberpath' | 'hiveskills';

function productRoute(server: { id: string; origin: string; ca: string | null }, product: LinkedProduct) {
  if (!isLinkOrigin(server.origin) || !server.ca || !isLinkCa(server.ca)) return null;
  return { id: server.id, origin: server.origin, ca: server.ca, audience: formatLinkAudience(product, server.id) };
}

export function opsAgentDirectoryUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env['MAGNUS_AGENT_DIRECTORY_URL'];
  return env['MAGNUS_INSTALLATION_KIND'] === 'ops' && url ? new URL(url).href.replace(/\/+$/, '') : null;
}

/** On Ops, every managed product operation derives its destination from the node's live link. */
export async function linkedAgentProduct(nodeId: string, product: LinkedProduct) {
  if (process.env['MAGNUS_INSTALLATION_KIND'] !== 'ops') return null;
  const directory = opsAgentDirectoryUrl();
  const node = await getDb().node.findFirst({
    where: { id: nodeId, status: { not: 'DECOMMISSIONED' } },
    select: { agentServer: { select: { id: true, directory: true, origin: true, ca: true, status: true, confirmedAt: true, products: true } } },
  });
  if (!node) throw new HttpError(404, 'NOT_FOUND', 'Managed node not found');
  if (!node.agentServer) throw new HttpError(409, 'AGENT_SERVER_BINDING_REQUIRED', 'Assign this node to an Agent server first');
  const server = node.agentServer;
  const route = productRoute(server, product);
  if (!directory || server.directory !== directory || server.status !== 'active' || !server.confirmedAt ||
      Date.now() - server.confirmedAt.getTime() > AGENT_SERVER_SNAPSHOT_MAX_AGE_MS || !route)
    throw new HttpError(409, 'AGENT_SERVER_UNAVAILABLE', 'The Agent server needs a current active link to Ops');
  if (!server.products.includes(product))
    throw new HttpError(409, 'AGENT_PRODUCT_UNAVAILABLE', `This Agent server has not advertised ${product}`);
  return route;
}

export async function activeLinkedProducts(product: LinkedProduct, ids: string[]) {
  const directory = opsAgentDirectoryUrl();
  if (!directory || !ids.length) return [];
  const servers = await getDb().agentServer.findMany({
    where: { id: { in: ids }, directory, status: 'active', products: { has: product },
      confirmedAt: { gte: new Date(Date.now() - AGENT_SERVER_SNAPSHOT_MAX_AGE_MS) } },
    select: { id: true, origin: true, ca: true },
  });
  return servers.flatMap(server => productRoute(server, product) ?? []);
}
/** Read and validate every page before writing. An unavailable directory leaves the mirror intact. */
export async function refreshAgentServerDirectory(source: string, directory: InstallationDirectory): Promise<void> {
  const requestedAt = new Date();
  const links = await directory.list();
  // The shared client validates the wire shape. Check IDs across pages before projecting the snapshot.
  const ids = links.map(link => link.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate Agent server ID in the Oathweave directory');

  await getDb().$transaction(async tx => {
    const existing = await tx.agentServer.findMany({ where: { id: { in: ids } }, select: { id: true, directory: true } });
    if (existing.some(server => server.directory !== source)) throw new Error('Agent server ID belongs to another Oathweave directory');
    const existingIds = new Set(existing.map(server => server.id));
    for (const link of links) {
      const fields = { status: link.status, origin: link.origin, products: [...link.products],
        ca: link.ca ?? null, linkProtocol: link.linkProtocol ?? null, confirmedAt: requestedAt };
      if (existingIds.has(link.id)) await tx.agentServer.update({ where: { id: link.id }, data: fields });
      else await tx.agentServer.create({ data: { id: link.id, directory: source, ...fields } });
    }
    // Keep the row (and existing node bindings) when Oathweave no longer lists an installation.
    await tx.agentServer.updateMany({
      where: { directory: source, id: { notIn: ids }, confirmedAt: { not: null } },
      data: { confirmedAt: null },
    });
  });
}

export function startAgentServerDirectory(): () => void {
  const env = getValidatedEnv();
  if (env.MAGNUS_INSTALLATION_KIND !== 'ops') return () => undefined;
  const baseUrl = opsAgentDirectoryUrl()!;
  const tokens = createServiceTokenProvider({
    tokenUrl: baseUrl + '/oauth/token',
    clientId: env.MAGNUS_AGENT_DIRECTORY_CLIENT_ID!,
    clientSecret: env.MAGNUS_AGENT_DIRECTORY_CLIENT_SECRET!,
    clientAuth: 'client_secret_basic',
    audience: 'oathweave',
    scope: 'iam:installations:read',
  });
  const directory = createInstallationDirectory({ baseUrl, token: tokens.token });
  let refreshing = false;
  const refresh = async (): Promise<void> => {
    if (refreshing) return;
    refreshing = true;
    try {
      await refreshAgentServerDirectory(baseUrl, directory);
    } catch {
      console.warn('[agent-servers] Oathweave directory refresh failed; keeping the previous snapshot');
    } finally {
      refreshing = false;
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
