import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { errorHandler } from '../middleware/error-handler.js';
import { createEmbermendReader } from './embermend-reader.js';
import type { AppVariables } from '../types/index.js';

it('relays allowed reads only for a current Agent binding and does not pass inbound credentials upstream', async () => {
  const credential = 'fixture-reader'.padEnd(43, 'a');
  const grant = { tokenSha256: createHash('sha256').update(credential).digest('hex'), nodeId: 'fixture-node',
    agentServerId: 'agents-one', clientId: 'reader-one', clientSecret: 'fixture-secret'.padEnd(32, 'z'), evidence: false };
  const bound = vi.fn(async () => true);
  const token = vi.fn(async () => 'fixture-scoped-upstream');
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json([]));
  const reader = createEmbermendReader({ configuration: () => ({ upstream: 'https://embermend.example.com', grants: [grant] }),
    bound, token, fetch });
  const app = new Hono<AppVariables>().onError(errorHandler).route('/api/v1/embermend-read', reader);
  const request = (path: string, method = 'GET', authorization = 'Bearer ' + credential) =>
    app.request('/api/v1/embermend-read' + path, { method, headers: { authorization, cookie: 'fixture=x' } });

  expect((await request('/findings', 'GET', 'Bearer missing')).status).toBe(401);
  expect((await request('/readiness', 'POST')).status).toBe(404);
  expect((await request('/evidence/fixture-document')).status).toBe(403);
  expect((await request('/recommendations?limit=2&limit=3')).status).toBe(404);
  expect((await request('/jobs/fixture%2Fother')).status).toBe(404);
  bound.mockResolvedValueOnce(false);
  expect((await request('/findings')).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  expect(token).not.toHaveBeenCalled();

  const result = await request('/findings');
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.json()).toEqual([]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(String(fetch.mock.calls[0]?.[0])).toBe('https://embermend.example.com/api/v1/findings');
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'error',
    headers: { authorization: 'Bearer fixture-scoped-upstream', accept: 'application/json' } });
});
