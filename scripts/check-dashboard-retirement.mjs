#!/usr/bin/env node
// Repository-only Linux checks. Never run an installer, read environment files,
// query a remote service or print command output, input, paths or identifiers.
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

const unknown = 'unknown';
const na = 'not-applicable';
const count = z.int().nonnegative();
const path = z.string().max(4096).regex(/^\/[^\x00-\x1f]+$/);
const scope = schema => z.union([schema, z.literal(unknown), z.literal(na)]);
const several = schema => scope(z.array(schema).min(1).max(32));
const name = z.string().max(255).regex(/^[A-Za-z0-9][A-Za-z0-9_.@-]*\.service$/);
const inventory = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('hive-managed') }),
  z.strictObject({
    kind: z.literal('standalone'),
    project: scope(path),
    system: several(name),
    user: several(z.strictObject({ uid: count, unit: name })),
    compose: several(z.strictObject({
      project: z.string().max(255).regex(/^[a-z0-9][a-z0-9_-]*$/),
      service: z.string().max(255).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
      server: z.string().max(255).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
      socket: z.string().regex(/^\/(?:var\/run|run(?:\/user\/[0-9]+)?)\/docker\.sock$/),
    })),
    registrations: several(path),
    launchers: several(z.strictObject({ uid: count, path })),
    ports: several(z.int().min(1).max(65535)),
  }),
]);

// Bound project and input size. Never block opening a FIFO supplied as project state.
function readJson(fd) {
  const data = Buffer.alloc(1024 * 1024);
  let used = 0;
  while (used < data.length) {
    const size = readSync(fd, data, used, data.length - used);
    if (!size) return JSON.parse(data.toString('utf8', 0, used));
    used += size;
  }
  throw new Error('oversize');
}

function managed(dir, spec) {
  const fd = openSync(join(dir, 'magnus-project.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return unknown;
    const state = z.object({
      schema: z.literal(1), supervisor: z.enum(['systemd', 'none']), scope: z.enum(['system', 'user']),
      components: z.array(z.enum(['server', 'ui'])),
      ports: z.object({ server: z.int().positive(), ui: z.unknown().optional() }),
      units: z.object({ server: z.string().min(1), ui: z.unknown().optional() }),
      inProgress: z.unknown().optional(),
    }).parse(readJson(fd));
    if (state.components.includes('ui') || 'ui' in state.units || 'ui' in state.ports) return 'blocked';
    if (state.components.length !== 1 || state.inProgress !== undefined) return unknown;
    if (Array.isArray(spec.ports) && spec.ports.includes(state.ports.server)) return unknown;
    if (state.supervisor === 'systemd' && !Array.isArray(spec[state.scope])) return unknown;
    if (state.supervisor === 'none' && !Array.isArray(spec.launchers)) return unknown;
    return 'clear';
  } finally { closeSync(fd); }
}

function run(command, args) {
  const runtime = '/run/user/' + process.getuid();
  return spawnSync(command, args, {
    encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', XDG_RUNTIME_DIR: runtime,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + runtime + '/bus' },
  });
}

function trustworthy(result, status = 0) {
  return !result.error && result.status === status && !result.stderr.trim();
}

function unit(command, entry, user) {
  if (user && process.getuid() !== entry.uid) return unknown;
  const keys = ['LoadState', 'ActiveState', 'UnitFileState', 'TriggeredBy', 'WantedBy', 'RequiredBy', 'UpheldBy', 'Job'];
  const result = command('systemctl', [user ? '--user' : '--system', 'show', '--all', '--no-pager',
    '--property=' + keys.join(','), user ? entry.unit : entry]);
  if (!trustworthy(result)) return unknown;
  const fields = result.stdout.trim().split('\n').map(line => line.split('='));
  if (fields.length !== keys.length || fields.some(pair => pair.length !== 2)) return unknown;
  const state = Object.fromEntries(fields);
  if (!keys.every(key => Object.hasOwn(state, key))) return unknown;
  if (!state.ActiveState || !state.LoadState) return unknown;
  if (state.ActiveState !== 'inactive' || state.TriggeredBy || state.WantedBy || state.RequiredBy ||
      state.UpheldBy || state.Job) return 'blocked';
  if (state.LoadState === 'not-found' && !state.UnitFileState) return 'clear';
  if (state.LoadState === 'masked' && state.UnitFileState === 'masked') return 'clear';
  if (state.LoadState !== 'loaded' || !state.UnitFileState) return unknown;
  return state.UnitFileState === 'disabled' ? 'clear' : 'blocked';
}

function probe(command, group, entry, spec) {
  if (group === 'project') return managed(entry, spec);
  if (group === 'system' || group === 'user') return unit(command, entry, group === 'user');
  if (group === 'registrations') {
    if (!lstatSync(dirname(entry)).isDirectory()) return unknown;
    try { lstatSync(entry); return 'blocked'; } // A dangling autostart link is still registered.
    catch (error) { return error.code === 'ENOENT' ? 'clear' : unknown; }
  }
  if (group === 'launchers') {
    // Match an exact old executable or npm entry point, never the generic node process.
    if (process.getuid() !== entry.uid && process.getuid() !== 0) return unknown;
    const escaped = entry.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = '(^|[[:space:]])' + escaped + '([[:space:]]|$)';
    const result = command('pgrep', ['-u', String(entry.uid), '-f', '--', pattern]);
    if (trustworthy(result, 1) && !result.stdout) return 'clear';
    return trustworthy(result) && result.stdout.trim() ? 'blocked' : unknown;
  }
  let result;
  if (group === 'ports') result = command('ss', ['-H', '-ltn', 'sport', '=', ':' + entry]);
  else if (group === 'compose') {
    if (entry.server === entry.service) return unknown;
    const containers = (service, ...flags) => command('docker', ['--host', 'unix://' + entry.socket, 'ps', ...flags,
      '--filter', 'label=com.docker.compose.project=' + entry.project,
      '--filter', 'label=com.docker.compose.service=' + service, '--quiet']);
    result = containers(entry.service, '--all');
    if (trustworthy(result) && !result.stdout.trim()) {
      // An empty project on the wrong daemon must not look like a retired UI.
      const api = containers(entry.server);
      if (!trustworthy(api) || !/^[0-9a-f]{12}$/m.test(api.stdout)) return unknown;
    }
  } else return unknown;
  if (!trustworthy(result)) return unknown;
  return result.stdout.trim() ? 'blocked' : 'clear';
}

export function inspect(input, command = run) {
  const spec = inventory.parse(input);
  if (spec.kind === 'hive-managed') return { status: na, reason: 'signed-suite-only' };
  const checks = {};
  for (const [group, entries] of Object.entries(spec)) {
    if (group === 'kind') continue;
    checks[group] = [entries].flat().map(entry => {
      if (entry === na || entry === unknown) return entry;
      try { return probe(command, group, entry, spec); }
      catch { return unknown; }
    });
  }
  const results = Object.values(checks).flat();
  const status = results.includes('blocked') ? 'blocked'
    : results.includes(unknown) || !results.includes('clear') ? unknown : 'clear';
  return { status, scope: 'declared-local-checks-only', checks };
}

// Parse only aggregate fields. Never include individual node names, key IDs or blocker details.
const summary = z.object({
  success: z.literal(true),
  data: z.object({
    generatedAt: z.iso.datetime(), mode: z.enum(['enforce', 'warn', 'compat']),
    enforceReady: z.boolean(), pendingBindings: count, blockers: z.array(z.unknown()),
    nodes: z.object({ total: count, active: count, none: count, revoked: count, evidenceSigning: count }),
    serverKeyRotation: z.object({ agents: z.object({ keyedNodes: count, reporting: count, pinningActive: count }) }).nullable(),
    legacyUse: z.object({ windowHours: z.number().positive(), nodes: count, request: count, evidence: count,
      outbound: count, unattributedSinceStart: count }),
  }),
});

export function transport(input, now = Date.now()) {
  const { data } = summary.parse(input);
  const { nodes, legacyUse, pendingBindings, mode, generatedAt } = data;
  const pins = data.serverKeyRotation?.agents;
  const age = now - Date.parse(generatedAt);
  const blocked = !data.enforceReady || data.blockers.length || pendingBindings || nodes.none || nodes.revoked ||
    nodes.active !== nodes.total || nodes.evidenceSigning !== nodes.total || legacyUse.nodes || legacyUse.request ||
    legacyUse.evidence || legacyUse.outbound || legacyUse.unattributedSinceStart;
  const status = !Number.isFinite(age) || age < 0 || age > 600_000 ? unknown : blocked ? 'blocked'
    : !nodes.total || !pins || pins.keyedNodes !== nodes.total || pins.reporting !== nodes.total ||
      pins.pinningActive !== nodes.total ? unknown : 'clear';
  return { status, scope: 'credential-summary-only', retainTransport: true, mode, generatedAt, nodes,
    pendingBindings, legacyUse, recentSignedPins: pins ?? null };
}

if (import.meta.main) {
  try {
    const [mode, ...extra] = process.argv.slice(2);
    if (extra.length || !['--dry-run', '--transport'].includes(mode)) throw new Error('mode');
    const result = (mode === '--transport' ? transport : inspect)(readJson(0));
    console.log(JSON.stringify(result));
    process.exitCode = { clear: 0, blocked: 1, unknown: 2, 'not-applicable': 3 }[result.status];
  } catch {
    const guard = process.argv[2] === '--transport' ? { retainTransport: true } : {};
    console.log(JSON.stringify({ status: unknown, reason: 'invalid-mode-or-input', ...guard }));
    process.exitCode = 2;
  }
}
