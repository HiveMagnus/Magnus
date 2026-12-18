// Run inside every candidate and every pushed platform digest. Package scans
// do not establish the versions of libraries linked into the Node executable.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

export function checkVersions({ node, zstd }, sqlite) {
  function version(value) {
    assert.match(value, /^\d+\.\d+\.\d+$/u, 'Missing or malformed runtime version');
    return value.split('.').map(Number);
  }
  const [major, minor, patch] = version(node);
  assert.ok(major === 26 && (minor > 15 || (minor === 15 && patch >= 1)), 'Node 26.15.1 or later is required');
  const [zMajor, zMinor] = version(zstd);
  assert.ok(zMajor > 1 || (zMajor === 1 && zMinor >= 6), 'Affected embedded Zstandard');
  const [sMajor, sMinor] = version(sqlite);
  assert.ok(sMajor > 3 || (sMajor === 3 && sMinor >= 54), 'Affected embedded SQLite');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.getuid(), 1000);
  assert.ok(['x64', 'arm64'].includes(process.arch));
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const sqlite = db.prepare('SELECT sqlite_version() AS v').get().v;
  db.close();
  checkVersions(process.versions, sqlite);
  console.log({ arch: process.arch, node: process.versions.node, zstd: process.versions.zstd, sqlite });
}
