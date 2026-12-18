import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { collect, review } from './check-runtime-advisories.mjs';

const baseline = JSON.parse(readFileSync(new URL('./runtime-review.json', import.meta.url), 'utf8'));
const jsonParseBulletin = 'bulletin/december-2026-json-parse-vulnerability.md';
const date = '2026-12-08T13:19:00.233Z';
function fixture(url) {
  if (url.includes('contents/')) return [
    { name: 'notice.md', sha: 'a'.repeat(40) },
    { name: jsonParseBulletin.slice('bulletin/'.length), sha: 'b'.repeat(40) },
  ];
  if (url.includes('index.json')) return [
    { version: 'v24.24.0', security: true }, { version: 'v26.15.0', security: true },
    { version: 'v26.15.1', security: false },
  ];
  if (url.endsWith('/latest')) return { tag_name: 'v1.6.0', updated_at: date };
  return { startIndex: 0, totalResults: 1, vulnerabilities: [{ cve: { id: 'CVE-2026-124851', lastModified: date } }] };
}

test('reviewed evidence covers the catalog and excludes routine Node releases', async () => {
  assert.deepEqual(review(baseline, baseline), []);
  const current = await collect(fixture);
  assert.deepEqual(review(current, current), []);
  assert.equal(current['security/v26.15.1'], undefined);
});

test('reports new, changed and removed records, including withdrawn rule evidence', async () => {
  const before = await collect(fixture);
  const next = { ...before, 'zstd/v1.6.1': date, 'bulletin/notice.md': 'b'.repeat(40) };
  delete next['zstandard/CVE-2026-124851'];
  delete next['zstd/CVE-2026-124851'];
  assert.deepEqual(review(before, next).sort(), [
    'Added zstd/v1.6.1', 'Changed bulletin/notice.md', 'Missing NVD entry CVE-2026-124851',
    'Removed zstandard/CVE-2026-124851', 'Removed zstd/CVE-2026-124851',
  ]);
});

test('a refreshed inventory alone cannot clear a newer security release', () => {
  const next = { ...baseline, 'security/v24.100.0': true };
  assert.match(review(next, next).join(), /coverage for security\/v24.100.0/);
});

test('a catalog rule tied to a bulletin requires that bulletin', async () => {
  const current = await collect(fixture);
  delete current[jsonParseBulletin];
  assert.deepEqual(review(current, current), ['Missing Node.js advisory evidence ' + jsonParseBulletin]);
});

test('refuses partial, malformed or unavailable inputs', async () => {
  for (const page of [null, {}, { ...fixture('nvd'), totalResults: 2 },
    { ...fixture('nvd'), vulnerabilities: [{ cve: { id: 'invalid', lastModified: date } }] }]) {
    await assert.rejects(collect(url => url.includes('nvd.') ? page : fixture(url)), /incomplete/);
  }
  await assert.rejects(collect(url => url.includes('contents/') ? [] : fixture(url)), /incomplete/);
  await assert.rejects(collect(url => url.endsWith('/latest') ? { ...fixture(url), draft: true } : fixture(url)), /incomplete/);
  await assert.rejects(collect(() => { throw new Error('unavailable'); }), /unavailable/);
});
