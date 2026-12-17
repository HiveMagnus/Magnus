import { describe, expect, it } from 'vitest';
import { canonicalEvidenceJson } from '../security/node-evidence.js';
import { localeOrderedCanonicalJson } from './canonical-json.js';

// Verbatim copies of the module-local helpers these two functions replaced. Digests stored by
// the audit chain, shared-resource leases, recovery exercises and the engineering evidence
// depend on their exact output.
function auditServiceCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(auditServiceCanonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${auditServiceCanonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
function sharedResourceLeaseCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sharedResourceLeaseCanonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value as object).sort()
    .map(key => `${JSON.stringify(key)}:${sharedResourceLeaseCanonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function codeUnitCompare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function recoveryExerciseCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(recoveryExerciseCanonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => codeUnitCompare(a, b)).map(([key, field]) => `${JSON.stringify(key)}:${recoveryExerciseCanonical(field)}`).join(',')}}`;
  return JSON.stringify(value);
}
function engineeringCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(engineeringCanonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, field]) => `${JSON.stringify(key)}:${engineeringCanonical(field)}`).join(',')}}`;
  return JSON.stringify(value);
}

const KEYS = ['a', 'B', 'b', 'A', '_x', 'x_', '-', '10', '2', 'é', 'e', 'Z', 'z', '', 'ü', '😀', 'aa', 'a-b', 'a_b', 'aB', 'Ab'];
const LEAVES: unknown[] = [null, undefined, true, false, 0, -1.5, 1e21, Number.NaN, '', 'text', 'quote"\\\n', '😀',
  new Date('2026-01-02T03:04:05.000Z'), Buffer.from('ab'), new Map([['k', 1]]), () => 1];

function generate(seed: number, depth: number): unknown {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const build = (level: number): unknown => {
    const roll = next();
    if (level <= 0 || roll < 0.35) return LEAVES[Math.floor(next() * LEAVES.length)];
    if (roll < 0.55) return Array.from({ length: Math.floor(next() * 4) }, () => build(level - 1));
    const object: Record<string, unknown> = {};
    for (let index = Math.floor(next() * 6); index > 0; index -= 1) object[KEYS[Math.floor(next() * KEYS.length)]!] = build(level - 1);
    return object;
  };
  return build(depth);
}

const corpus: unknown[] = [
  ...LEAVES,
  [],
  {},
  Object.fromEntries(KEYS.map((key, index) => [key, index])),
  { nested: { list: [{ b: 1, a: 2 }, [null, { Z: undefined, z: 'x' }]] }, Domain: 'magnus.test.v1' },
  ...Array.from({ length: 300 }, (_, seed) => generate(seed + 1, 5)),
];

describe('canonical JSON helpers', () => {
  it('canonicalEvidenceJson matches the replaced code-unit order copies byte for byte', () => {
    for (const value of corpus) {
      const expected = auditServiceCanonical(value);
      expect(sharedResourceLeaseCanonical(value)).toBe(expected);
      expect(recoveryExerciseCanonical(value)).toBe(expected);
      expect(canonicalEvidenceJson(value)).toBe(expected);
    }
  });

  it('localeOrderedCanonicalJson matches the replaced engineering evidence copy byte for byte', () => {
    for (const value of corpus) expect(localeOrderedCanonicalJson(value)).toBe(engineeringCanonical(value));
  });

  it('keeps the two key orders apart: they differ for mixed-case and punctuated keys', () => {
    const value = { b: 1, B: 2, _x: 3, a: 4 };
    expect(canonicalEvidenceJson(value)).toBe('{"B":2,"_x":3,"a":4,"b":1}');
    expect(localeOrderedCanonicalJson(value)).not.toBe(canonicalEvidenceJson(value));
  });
});
