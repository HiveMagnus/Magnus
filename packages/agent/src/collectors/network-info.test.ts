import { afterEach, describe, expect, it, vi } from 'vitest';
import { exec } from 'node:child_process';
import { networkInfoRoutes } from './network-info.js';

vi.mock('node:child_process', () => ({ exec: vi.fn() }));

type ExecCallback = (error: Error | null, stdout: string) => void;

/** Answer each `exec` call in order with the next output (a string) or failure (an Error). */
function execAnswers(...answers: Array<string | Error>): void {
  for (const answer of answers) {
    vi.mocked(exec).mockImplementationOnce(((_command: string, _options: unknown, callback: ExecCallback) => {
      if (answer instanceof Error) callback(answer, '');
      else callback(null, answer);
    }) as unknown as typeof exec);
  }
}

afterEach(() => vi.resetAllMocks());

describe('network information collection', () => {
  it('reads state-filtered ss connections without a State column', async () => {
    execAnswers(
      'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 128 0.0.0.0:5432 0.0.0.0:* users:(("postgres",pid=42,fd=3))\n',
      [
        'Recv-Q Send-Q Local Address:Port Peer Address:Port',
        '0 0 192.0.2.10:52000 192.0.2.20:5432',
        '0 0 [2001:db8::10]:52001 [2001:db8::20]:6379',
        '0 0 127.0.0.1:52002 127.0.0.1:5432',
        '0 0 [::1]:52003 [::1]:5432',
        'malformed row',
      ].join('\n'),
    );

    const response = await networkInfoRoutes.request('/');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      listeningPorts: [{ port: 5432, protocol: 'tcp', process: 'postgres', pid: 42 }],
      connections: [
        { localPort: 52000, remoteIp: '192.0.2.20', remotePort: 5432, state: 'ESTABLISHED' },
        { localPort: 52001, remoteIp: '2001:db8::20', remotePort: 6379, state: 'ESTABLISHED' },
      ],
    });
  });

  it('preserves the first headerless netstat connection and listening process', async () => {
    execAnswers(
      [
        'Active Internet connections (only servers)',
        'Proto Recv-Q Send-Q Local Address Foreign Address State PID/Program name',
        'tcp 0 0 0.0.0.0:5432 0.0.0.0:* LISTEN 42/postgres',
        'tcp6 0 0 :::5432 :::* LISTEN 42/postgres',
      ].join('\n'),
      'tcp 0 0 192.0.2.10:52000 192.0.2.20:5432 ESTABLISHED\n',
    );

    expect(await (await networkInfoRoutes.request('/')).json()).toMatchObject({
      listeningPorts: [{ port: 5432, protocol: 'tcp', process: 'postgres', pid: 42 }],
      connections: [{ localPort: 52000, remoteIp: '192.0.2.20', remotePort: 5432, state: 'ESTABLISHED' }],
    });
  });

  it('returns empty collections when socket commands are unavailable', async () => {
    execAnswers(new Error('tools unavailable'), new Error('tools unavailable'));
    expect(await (await networkInfoRoutes.request('/')).json()).toMatchObject({
      listeningPorts: [], connections: [],
    });
  });

  it('runs both socket commands without blocking, with the same commands and limits', async () => {
    execAnswers('', '');
    await networkInfoRoutes.request('/');
    expect(vi.mocked(exec).mock.calls.map(([command, options]) => [command, options])).toEqual([
      ['ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null', { encoding: 'utf-8', timeout: 5000 }],
      ['ss -tn state established 2>/dev/null || netstat -tn 2>/dev/null | grep ESTABLISHED', { encoding: 'utf-8', timeout: 5000 }],
    ]);
  });
});
