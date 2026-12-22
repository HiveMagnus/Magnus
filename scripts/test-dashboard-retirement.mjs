import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect, transport } from './check-dashboard-retirement.mjs';

const uid = process.getuid();
const na = 'not-applicable';
const sample = { kind: 'standalone', system: na, user: na, project: na, compose: na, launchers: na, registrations: na, ports: na };
const reply = (stdout = '', status = 0) => ({ stdout, status, stderr: '' });
const disabled = 'LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\nTriggeredBy=\nWantedBy=\nRequiredBy=\nUpheldBy=\nJob=\n';
const user = [{ uid, unit: 'old-ui.service' }];
const system = ['magnus-ui.service'];
const compose = [{ project: 'old', service: 'magnus-ui', server: 'magnus-server', socket: '/run/docker.sock' }];
function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'retirement-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('system and owning user need independent service and autostart evidence', () => {
  const calls = [];
  const result = inspect({ ...sample, user, system }, (command, args) => {
    calls.push([command, ...args]);
    return reply(disabled);
  });
  assert.equal(result.status, 'clear');
  assert.deepEqual(calls.map(call => [call[0], call[1], call[2], call.at(-1)]), [
    ['systemctl', '--system', 'show', 'magnus-ui.service'],
    ['systemctl', '--user', 'show', 'old-ui.service'],
  ]);
  for (const change of [['inactive', 'active'], ['disabled', 'enabled'], ['disabled', 'masked-runtime'],
    ['TriggeredBy=', 'TriggeredBy=activation.socket'], ['WantedBy=', 'WantedBy=default.target'],
    ['RequiredBy=', 'RequiredBy=another.service'], ['UpheldBy=', 'UpheldBy=automatic.service'], ['Job=', 'Job=21']]) {
    assert.equal(inspect({ ...sample, system }, () => reply(disabled.replace(...change))).status, 'blocked');
  }
  const absent = disabled.replace('loaded', 'not-found').replace('disabled', '');
  assert.equal(inspect({ ...sample, system }, () => reply(absent)).status, 'clear');
  assert.equal(inspect({ ...sample, system }, () => reply(disabled.replace('loaded', 'masked').replace('disabled', 'masked'))).status, 'clear');
  for (const response of [reply(absent, 1), reply(''), reply(disabled + 'Job=\n'), { ...reply(disabled), stderr: 'hidden' }]) {
    assert.equal(inspect({ ...sample, system }, () => response).status, 'unknown');
  }
  let called = false;
  assert.equal(inspect({ ...sample, user: [{ ...user[0], uid: uid + 1 }] }, () => { called = true; }).status, 'unknown');
  assert.equal(called, false);
});

test('managed state is read only and allows preserved rollback paths, never a journal or an attached UI', t => {
  const project = tmp(t);
  const path = join(project, 'magnus-project.json');
  const server = { schema: 1, components: ['server'], units: { server: 'magnus-server' }, ports: { server: 4000 },
    envFiles: { ui: 'config/magnus-ui.env' }, scope: 'user', supervisor: 'systemd' };
  const check = (data, status, fields = {}) => {
    const bytes = JSON.stringify(data);
    writeFileSync(path, bytes);
    const result = inspect({ ...sample, user, project, ...fields }, cmd => cmd === 'ss' ? reply() : reply(disabled));
    assert.equal(result.status, status);
    assert.equal(readFileSync(path, 'utf8'), bytes);
  };
  check(server, 'clear');
  check(server, 'unknown', { ports: [4000] });
  check({ ...server, inProgress: {} }, 'unknown');
  check({ ...server, scope: 'system' }, 'unknown');
  check({ ...server, supervisor: 'none' }, 'unknown');
  check({ ...server, components: ['server', 'ui'] }, 'blocked');
  check({ ...server, units: { ...server.units, ui: 'old-ui' } }, 'blocked');
  check({ ...server, ports: { ...server.ports, ui: 3000 } }, 'blocked');
  check({ schema: 2 }, 'unknown');
  rmSync(path);
  assert.equal(inspect({ ...sample, project }).status, 'unknown');
  symlinkSync('magnus-project.json', path);
  assert.equal(inspect({ ...sample, project }).status, 'unknown');
});

test('Compose checks stopped containers on the declared local daemon and requires a running server', () => {
  const calls = [];
  const result = inspect({ ...sample, compose }, (command, args) => {
    calls.push([command, ...args]);
    return reply(args.includes('--all') ? '' : '0123456789ab\n');
  });
  assert.equal(result.status, 'clear');
  assert.deepEqual(calls[0], ['docker', '--host', 'unix:///run/docker.sock', 'ps', '--all', '--filter',
    'label=com.docker.compose.project=old', '--filter', 'label=com.docker.compose.service=magnus-ui', '--quiet']);
  assert.ok(calls[1].includes('label=com.docker.compose.service=magnus-server'));
  assert.equal(inspect({ ...sample, compose }, () => reply('0123456789ab\n')).status, 'blocked');
  assert.equal(inspect({ ...sample, compose }, () => reply()).status, 'unknown');
  assert.equal(inspect({ ...sample, compose }, () => reply('', 1)).status, 'unknown');
  assert.throws(() => inspect({ ...sample, compose: [{ ...compose[0], socket: 'tcp://example.com' }] }));
});

test('manual launcher, registration and exact TCP listener require separate evidence', t => {
  const dir = tmp(t);
  const path = join(dir, 'old-ui.service');
  const spec = { ...sample, ports: [3512], registrations: [path], launchers: [{ uid, path: '/opt/magnus-ui/serve.js' }] };
  const calls = [];
  const clean = (command, args) => {
    calls.push([command, ...args]);
    return reply('', command === 'pgrep' ? 1 : 0);
  };
  assert.equal(inspect(spec, clean).status, 'clear');
  assert.deepEqual(calls, [
    ['pgrep', '-u', String(uid), '-f', '--', '(^|[[:space:]])/opt/magnus-ui/serve\\.js([[:space:]]|$)'],
    ['ss', '-H', '-ltn', 'sport', '=', ':3512'],
  ]);
  symlinkSync('missing', path);
  assert.equal(inspect(spec, clean).status, 'blocked');
  const result = inspect(spec, command => command === 'ss' ? reply('hidden-address') : reply('1234'));
  assert.deepEqual(result.checks.ports, ['blocked']);
  assert.deepEqual(result.checks.launchers, ['blocked']);
  assert.equal(JSON.stringify(result).includes('hidden-address'), false);
  assert.deepEqual(inspect(spec, () => reply('', 2)).checks.launchers, ['unknown']);
  assert.deepEqual(inspect(spec, () => { throw new Error('unavailable'); }).checks.ports, ['unknown']);
});

test('unscoped or missing evidence never succeeds, suite installations are outside scope', () => {
  assert.equal(inspect(sample).status, 'unknown');
  assert.equal(inspect({ ...sample, system, ports: 'unknown' }, () => reply(disabled)).status, 'unknown');
  assert.equal(inspect({ kind: 'hive-managed' }).status, na);
  for (const [mode, input] of [['--apply', sample], ['--dry-run', { ...sample, ports: [] }],
    ['--dry-run', { ...sample, system: ['--secret.service'] }], ['--dry-run', { kind: 'standalone' }]]) {
    const result = spawnSync(process.execPath, ['scripts/check-dashboard-retirement.mjs', mode], {
      input: JSON.stringify(input), encoding: 'utf8',
    });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), { status: 'unknown', reason: 'invalid-mode-or-input' });
  }
});

test('aggregate auth report keeps routing protected, strips identifiers and fails closed on stale or partial evidence', () => {
  const malformed = spawnSync(process.execPath, ['scripts/check-dashboard-retirement.mjs', '--transport'], {
    input: 'private-invalid-response', encoding: 'utf8',
  });
  assert.equal(malformed.status, 2);
  assert.deepEqual(JSON.parse(malformed.stdout), { status: 'unknown', reason: 'invalid-mode-or-input', retainTransport: true });
  const now = Date.now();
  const pins = { keyedNodes: 2, reporting: 2, pinningActive: 2 };
  const data = {
    generatedAt: new Date(now).toISOString(), mode: 'warn', enforceReady: true, pendingBindings: 0, blockers: [],
    nodes: { total: 2, active: 2, none: 0, revoked: 0, evidenceSigning: 2 },
    serverKeyRotation: { agents: pins }, serverKey: { keyId: 'hidden-id' },
    legacyUse: { windowHours: 24, nodes: 0, request: 0, evidence: 0, outbound: 0, unattributedSinceStart: 0 },
  };
  const check = (patch, status) => {
    const result = transport({ success: true, data: { ...data, ...patch } }, now);
    assert.equal(result.status, status);
    assert.equal(JSON.stringify(result).includes('hidden-id'), false);
    assert.equal(result.retainTransport, true);
  };
  check({}, 'clear');
  check({ serverKeyRotation: null }, 'unknown');
  check({ serverKeyRotation: { agents: { ...pins, reporting: 1 } } }, 'unknown');
  check({ generatedAt: new Date(now - 600001).toISOString() }, 'unknown');
  check({ generatedAt: new Date(now + 1).toISOString() }, 'unknown');
  check({ pendingBindings: 1 }, 'blocked');
  check({ blockers: [{ nodes: [{ name: 'hidden-id' }] }] }, 'blocked');
  for (const channel of ['request', 'evidence', 'outbound', 'unattributedSinceStart']) {
    check({ legacyUse: { ...data.legacyUse, [channel]: 1 } }, 'blocked');
  }
});
