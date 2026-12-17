import { createHash } from 'node:crypto';
import { localeOrderedCanonicalJson as canonical } from '../utils/canonical-json.js';

export interface EngineeringMetricEvidenceInput {
  applicationId: string;
  nodeId: string;
  metric: string;
  sourceKey: string;
  unit: string;
  value: number;
  observedAt: Date | string;
  probeContractSha256: string;
  method: string;
  path: string;
  httpStatus: number;
}

export function engineeringMetricEvidenceSha256(input: EngineeringMetricEvidenceInput): string {
  return createHash('sha256').update(canonical({
    version: 1,
    applicationId: input.applicationId,
    nodeId: input.nodeId,
    metric: input.metric,
    sourceKey: input.sourceKey,
    unit: input.unit,
    value: input.value,
    observedAt: typeof input.observedAt === 'string' ? input.observedAt : input.observedAt.toISOString(),
    probeContractSha256: input.probeContractSha256,
    method: input.method,
    path: input.path,
    httpStatus: input.httpStatus,
  })).digest('hex');
}
