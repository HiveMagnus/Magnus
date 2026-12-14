import { beforeEach, describe, expect, it, vi } from 'vitest';
import { enableSystemUpdates, systemUpdateInternals } from './system-updates.js';

const mock = vi.hoisted(() => ({
  run: vi.fn(), readFile: vi.fn(), mkdtemp: vi.fn(), writeFile: vi.fn(), rename: vi.fn(), rm: vi.fn(),
}));
vi.mock('node:child_process', async importOriginal => {
  const { promisify } = await import('node:util');
  return { ...await importOriginal<object>(), execFile: Object.assign(vi.fn(), { [promisify.custom]: mock.run }) };
});
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<object>(),
  readFile: mock.readFile, mkdtemp: mock.mkdtemp, writeFile: mock.writeFile, rename: mock.rename, rm: mock.rm }));

describe('system update posture parsing', () => {
  it('reads effective apt periodic values', () => {
    const config = [
      'APT::Periodic::Update-Package-Lists "1";',
      'APT::Periodic::Unattended-Upgrade "1";',
    ].join('\n');
    expect(systemUpdateInternals.aptValue(config, 'APT::Periodic::Update-Package-Lists')).toBe('1');
    expect(systemUpdateInternals.aptValue(config, 'APT::Periodic::Unattended-Upgrade')).toBe('1');
  });

  it('recognizes the Magnus full-upgrade policy in effective apt configuration', () => {
    const config = [
      'Unattended-Upgrade::Origins-Pattern "";',
      'Unattended-Upgrade::Origins-Pattern:: "origin=*";',
    ].join('\n');
    expect(systemUpdateInternals.aptValues(config, 'Unattended-Upgrade::Origins-Pattern')).toEqual(['', 'origin=*']);
    expect(systemUpdateInternals.magnusAptConfig()).toContain('"origin=*";');
  });

  it('normalizes systemd timer state', () => {
    expect(systemUpdateInternals.timerState([
      'Id=apt-daily-upgrade.timer',
      'ActiveState=active',
      'UnitFileState=enabled',
    ].join('\n'))).toEqual({
      name: 'apt-daily-upgrade.timer',
      enabled: true,
      active: true,
      state: 'enabled/active',
    });
  });
});

describe('enabling system updates', () => {
  let installed: boolean;
  let configured: boolean;
  let active: boolean;
  const staging = '/etc/apt/apt.conf.d/.magnus-fixture';
  const destination = '/etc/apt/apt.conf.d/52magnus-auto-upgrades';

  beforeEach(() => {
    vi.resetAllMocks();
    installed = false;
    configured = false;
    active = false;
    mock.readFile.mockImplementation(async path => path === '/etc/os-release' ? 'ID=ubuntu\n' : '');
    mock.mkdtemp.mockResolvedValue(staging);
    mock.rename.mockImplementation(async () => { configured = true; });
    mock.run.mockImplementation(async (program: string, args: string[]) => {
      if (program === 'apt-config') return { stdout: configured ? [
        'APT::Periodic::Update-Package-Lists "1";',
        'APT::Periodic::Unattended-Upgrade "1";',
        'Unattended-Upgrade::Origins-Pattern:: "origin=*";',
      ].join('\n') : '' };
      if (program === 'dpkg-query') return { stdout: installed ? 'install ok installed' : '' };
      if (program === 'apt-get' && args[0] === 'install') installed = true;
      if (program === 'systemctl' && args[0] === 'enable') active = true;
      if (program === 'systemctl' && args[0] === 'show') return { stdout: [
        `Id=${args[1]}`, `UnitFileState=${active ? 'enabled' : 'disabled'}`, `ActiveState=${active ? 'active' : 'inactive'}`,
      ].join('\n') };
      return { stdout: '' };
    });
  });

  it('installs the required package, publishes the policy atomically and reports the enabled timers', async () => {
    expect(await enableSystemUpdates()).toMatchObject({ unattendedUpgradesInstalled: true, automaticUpdates: 'enabled',
      timers: [{ enabled: true, active: true }, { enabled: true, active: true }] });
    expect(mock.run.mock.calls.filter(([program]) => program === 'apt-get').map(([, args]) => args))
      .toEqual([['update', '-qq'], ['install', '-y', 'unattended-upgrades']]);
    expect(mock.writeFile).toHaveBeenCalledWith(`${staging}/auto-upgrades`, expect.stringContaining('"origin=*";'), { encoding: 'utf8', mode: 0o644 });
    expect(mock.rename).toHaveBeenCalledWith(`${staging}/auto-upgrades`, destination);
    expect(mock.run).toHaveBeenCalledWith('systemctl', ['enable', '--now', 'apt-daily.timer', 'apt-daily-upgrade.timer'], expect.any(Object));
  });

  it('repairs existing installations without running apt and repeats no completed mutations', async () => {
    installed = true;
    expect((await enableSystemUpdates()).automaticUpdates).toBe('enabled');
    expect((await enableSystemUpdates()).automaticUpdates).toBe('enabled');
    expect(mock.run.mock.calls.some(([program]) => program === 'apt-get')).toBe(false);
    expect(mock.rename).toHaveBeenCalledOnce();
    expect(mock.run.mock.calls.filter(([program, args]) => program === 'systemctl' && args[0] === 'enable')).toHaveLength(1);
  });
});
