import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmodSync, copyFileSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The build mounts a digest-pinned engine image. Never use the npm download
// as a fallback. Replace it before copying any app files to the final image.
export function verifyEngine(manifest, bytes, { arch, version, revision }) {
  assert.ok(arch === 'x64' || arch === 'arm64', 'Unsupported Prisma engine architecture');
  assert.equal(manifest.platform, arch === 'x64' ? 'linux/amd64' : 'linux/arm64');
  assert.equal(manifest.version, version);
  assert.match(revision, /^[a-f0-9]{40}$/);
  assert.equal(manifest.revision, revision);
  const graph = manifest.dependencies['schema-engine'];
  assert.ok(Array.isArray(graph) && graph.length && graph.every(crate =>
    typeof crate?.name === 'string' && crate.name !== 'zstd-sys'), 'Expected an engine graph without native Zstandard');
  assert.equal(manifest.sha256['schema-engine'], createHash('sha256').update(bytes).digest('hex'));
}

// Independently bind the final application image to the reviewed per-platform
// executables. A self-consistent but different engine manifest is insufficient.
const reviewed = {
  x64: 'e1272d7a3ec2c8c85e2295b983df47d8c2cc2aade5991f9a4fb81967c583fc14',
  arm64: '4f582775a660440f700dd1f66de5325aa330012b409af76279de750ad4d61537',
};

export function verifyInstalled(bytes, arch) {
  assert.equal(createHash('sha256').update(bytes).digest('hex'), reviewed[arch], 'Unreviewed Prisma engine');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fromApp = createRequire(resolve(process.argv[2], 'package.json'));
  const fromWrapper = createRequire(fromApp.resolve('@prisma/prisma7/package.json'));
  const fromCli = createRequire(fromWrapper.resolve('prisma/package.json'));
  const fromEngines = createRequire(fromCli.resolve('@prisma/engines/package.json'));
  const directory = dirname(fromCli.resolve('@prisma/engines/package.json'));
  const { enginesVersion: revision } = fromEngines('@prisma/engines-version');
  const { version } = fromCli('prisma/package.json');
  const expected = process.arch === 'x64' ? 'schema-engine-debian-openssl-3.0.x' : 'schema-engine-linux-arm64-openssl-3.0.x';
  const names = readdirSync(directory).filter(name => name.startsWith('schema-engine'));
  assert.deepEqual(names, [expected]);
  const target = join(directory, expected);
  if (process.argv[3] !== '--verify') {
    const source = '/engines/schema-engine';
    const manifest = JSON.parse(readFileSync('/engines/manifest.json', 'utf8'));
    verifyEngine(manifest, readFileSync(source), { arch: process.arch, version, revision });
    copyFileSync(source, target);
    chmodSync(target, 0o755);
  }
  verifyInstalled(readFileSync(target), process.arch);
  assert.equal(execFileSync(target, ['--version'], { encoding: 'utf8' }).trim(), 'schema-engine-cli ' + revision);
}
