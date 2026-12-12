import { expect, it } from 'vitest';
import { buildOpenApiSpec } from '../openapi/spec.js';
import { readFileSync } from 'node:fs';

it('leaves no public Skills push or posture endpoints on the control API', () => {
  expect(Object.keys(buildOpenApiSpec().paths).filter(path => path.startsWith('/hiveskills/'))).toEqual([]);
  expect(readFileSync(new URL('../server.ts', import.meta.url), 'utf8')).not.toContain("route('/hiveskills'");
});
