import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { AppVariables } from '../types/index.js';
import { HttpError } from '../middleware/error-handler.js';
import { timingSafeEqualString as safeEqual } from '@hivemagnus/hive-common/secrets';
import { OathweaveAccessDenied, oathweaveHiveSkillsService } from '../middleware/oathweave.js';
import {
  dispatchSkillsJob, observeSkillsJob, readSkillsExecutorSettings, readSkillsTargetPosture,
  skillJobRequest, skillsTargetSlug, type SkillsExecutionRegistry,
} from '../services/hiveskills-executor.js';

export { skillJobRequest } from '../services/hiveskills-executor.js';
export const hiveskillsRouter = new Hono<AppVariables>();

const staticWarned=new Set<string>();
async function authorize(header:string|undefined):Promise<SkillsExecutionRegistry>{
 const configured = readSkillsExecutorSettings();
 if(!header?.startsWith('Bearer ')||/[\r\n]/.test(header))throw new HttpError(401,'UNAUTHORIZED','Endpoint-scoped Skills credential required');
 const token=header.slice(7);
 // An Oathweave token is decided here; a refused one never falls through to the static bearer.
 let service:Awaited<ReturnType<typeof oathweaveHiveSkillsService>>;
 try{service=await oathweaveHiveSkillsService(token)}catch(error){
  if(error instanceof OathweaveAccessDenied)throw new HttpError(403,'FORBIDDEN','This service identity has no HiveSkills executor link or permission');
  throw new HttpError(401,'UNAUTHORIZED','Endpoint-scoped Skills credential required');
 }
 if(service){
  if(!Object.hasOwn(configured,service.registryId))throw new HttpError(403,'FORBIDDEN','This service identity has no HiveSkills executor grant');
  return {registryId:service.registryId,...configured[service.registryId]!,authentication:{method:'oathweave',clientId:service.clientId}};
 }
 if(token.length<32)throw new HttpError(401,'UNAUTHORIZED','Endpoint-scoped Skills credential required');
 const digest=createHash('sha256').update(token).digest('hex');
 for(const [registryId,entry] of Object.entries(configured))if(entry.tokenSha256&&safeEqual(entry.tokenSha256,digest)){
  if(!staticWarned.has(registryId)){staticWarned.add(registryId);console.warn(`[hiveskills] registry ${registryId} used the deprecated static executor credential; link an Oathweave client with role HIVESKILLS_SERVICE instead`)}
  return {registryId,...entry,authentication:{method:'static'}};
 }
 throw new HttpError(401,'UNAUTHORIZED','Endpoint-scoped Skills credential required');
}

hiveskillsRouter.get('/targets/:target', async c => {
  const registry = await authorize(c.req.header('authorization'));
  const target = skillsTargetSlug.safeParse(c.req.param('target'));
  if (!target.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Exact logical target required');
  return c.json(await readSkillsTargetPosture(registry, target.data));
});

hiveskillsRouter.get('/jobs/:id', async c => {
  const registry = await authorize(c.req.header('authorization'));
  const target = skillsTargetSlug.safeParse(c.req.query('target'));
  if (!target.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Exact target required');
  return c.json(await observeSkillsJob(registry, target.data, c.req.param('id')));
});

hiveskillsRouter.post('/jobs/:id', async c => {
  const registry = await authorize(c.req.header('authorization'));
  const parsed = skillJobRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Exact approved Skills publication required');
  return c.json(await dispatchSkillsJob(registry, c.req.param('id'), parsed.data));
});
