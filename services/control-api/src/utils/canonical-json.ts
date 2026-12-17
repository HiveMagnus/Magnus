/**
 * Canonical JSON with object keys in `localeCompare()` order, as the engineering evidence
 * digests (operations catalog, evidence ledger receipts, metric evidence) have always been
 * computed. Stored digests depend on these exact bytes.
 *
 * Everything else canonicalizes with `canonicalEvidenceJson()` from `security/node-evidence.ts`
 * (UTF-16 code-unit key order). The two orders differ for keys that differ in case or
 * punctuation, so never swap one for the other.
 */
export function localeOrderedCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(localeOrderedCanonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, field]) => `${JSON.stringify(key)}:${localeOrderedCanonicalJson(field)}`).join(',')}}`;
  return JSON.stringify(value);
}
