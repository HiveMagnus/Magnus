import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { verifyEngine, verifyInstalled } from './install-prisma-engine.mjs';

test('only accept a matching Prisma version, engine revision, platform and binary', () => {
  const bytes = Buffer.from('synthetic engine');
  const sha256 = { 'schema-engine': createHash('sha256').update(bytes).digest('hex') };
  const version = '7.10.1';
  const revision = '1'.repeat(40);
  for (const [arch, platform] of [['x64', 'linux/amd64'], ['arm64', 'linux/arm64']]) {
    const metadata = { version, revision, platform, sha256, dependencies: { 'schema-engine': [{ name: 'schema-engine' }] } };
    const expected = { version, revision, arch };
    verifyEngine(metadata, bytes, expected);
    assert.throws(() => verifyInstalled(bytes, arch), /Unreviewed Prisma engine/);
    for (const change of [{ version: '7.10.0' }, { revision: '2'.repeat(40) }, { platform: 'linux/386' }, { sha256: {} }]) {
      assert.throws(() => verifyEngine({ ...metadata, ...change }, bytes, expected));
    }
    for (const graph of [[], [{ name: 'zstd-sys' }]]) {
      assert.throws(() => verifyEngine({ ...metadata, dependencies: { 'schema-engine': graph } }, bytes, expected));
    }
    assert.throws(() => verifyEngine(metadata, Buffer.from('other engine'), expected));
    assert.throws(() => verifyEngine(metadata, bytes, { ...expected, arch: 'ia32' }));
  }
});
