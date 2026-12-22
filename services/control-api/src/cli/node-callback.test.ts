import { describe, expect, it } from 'vitest';
import { callbackOptions, callbackOrigin, commandCallback } from './node-callback.js';
import { callbackAddresses, verifyCallbackProof } from './node-callback-probe.js';
import { parseArgs } from './args.js';
import { commandNodeAuth } from './node-auth.js';

const args = ['--node', 'node-1', '--key-id', 'a'.repeat(64), '--agent-server', 'agent-1',
  '--origin', 'https://agent.example.com', '--from', '4100', '--to', '443'];
const target = { nodeId: 'node-1', keyId: 'a'.repeat(64), publicKey: '', hostname: 'agent.example.com',
  address: 'agent.example.com', port: 443 };

describe('Hive callback command', () => {
  it('keeps the exact server and reviewed key on a verified standard or custom port', async () => {
    const parsed = parseArgs(['node-auth', 'callback', ...args, '--dry-run']);
    expect(parsed.passthrough).toEqual(['callback', ...args, '--dry-run']);
    expect(callbackOptions(parsed.passthrough.slice(1))).toMatchObject({ nodeId: 'node-1', keyId: target.keyId, from: 4100, to: 443 });
    expect(callbackOrigin('https://agent.example.com:443').origin).toBe('https://agent.example.com');
    expect(callbackOptions([...args.slice(0, 4), '--control-host', '--origin', 'https://ops.example.com:8443',
      '--from', '8443', '--to', '4100', '--rollback'])).toMatchObject({ agentServerId: null, rollback: true, to: 4100 });
    const output: string[] = [];
    expect(await commandNodeAuth(['callback', '--help'], line => output.push(line))).toBe(0);
    expect(output[0]).toContain('--rollback');
  });

  it.each(['http://agent.example.com', 'https://127.0.0.1', 'https://localhost', 'https://host.localhost',
    'https://user@agent.example.com', 'https://agent.example.com:65536', 'https://agent.example.com/',
    'https://agent.example.com#fragment', 'https://agent.example.com?query', 'https://agent.example.com/other',
    'https://agent.example.com:0443', 'https://agent.example.com.', 'https://bad-.example.com', 'https://[::1]'])(
    'refuses noncanonical or unsafe origins %s', value => expect(() => callbackOrigin(value)).toThrow('INVALID_ORIGIN'));

  it.each([['--unknown'], ['--node', 'another'], ['--control-host'], ['--rollback'], ['--apply', 'not-a-plan'],
    ['--dry-run', '--apply', 'b'.repeat(64)], ['--force']])('refuses ambiguous options including %s', (...bad) => {
    expect(() => callbackOptions([...args, ...bad])).toThrow();
  });

  it('never accepts arbitrary ports, sentinels or an equal-port mutation', async () => {
    for (const input of [args.map(v => v === '443' ? '8443' : v), args.map(v => v === '4100' ? '22' : v),
      args.map(v => v === 'node-1' ? '__dashboard__' : v), [...args.map(v => v === '4100' ? '443' : v), '--apply', 'b'.repeat(64)]]) {
      expect(() => callbackOptions(input)).toThrow();
    }
    const output: string[] = [];
    expect(await commandCallback([...args, '--unspecified-secret', 'private-value'], line => output.push(line))).toBe(1);
    expect(output).toEqual(['{"ok":false,"error":"INVALID_ARGUMENTS"}']);
  });

  it('checks the full answer set and verifies an existing IP before promotion to its DNS name', () => {
    expect(callbackAddresses(target, ['192.0.2.51', '192.0.2.51'])).toEqual(['192.0.2.51']);
    expect(callbackAddresses({ ...target, address: '192.0.2.51' }, ['192.0.2.51'])).toEqual(['192.0.2.51']);
    expect(() => callbackAddresses({ ...target, address: '192.0.2.51' }, ['192.0.2.52'])).toThrow('ADDRESS_CHANGED');
    for (const bad of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '169.254.169.254', '0.0.0.0', 'fe80::1', '224.0.0.1', 'ff02::1', 'host'])
      expect(() => callbackAddresses(target, ['192.0.2.51', bad])).toThrow('UNSAFE_ADDRESS');
  });

  it('refuses a generic success or shared-secret-only trace', async () => {
    await expect(verifyCallbackProof(target, 'probe', 'nonce', { success: true })).rejects.toThrow('INVALID_AGENT_RESPONSE');
    await expect(verifyCallbackProof(target, 'probe', 'nonce', { success: true, data: {
      commandId: 'probe', nodeFqdn: target.hostname, nonce: 'nonce', ledgerExists: false, receipt: false, activeLock: false,
      resourceKey: 'node:node-1', fenceHighWater: null, markerState: 'absent', markerNodeId: null, admissionFailedFence: null,
      signature: 'b'.repeat(64),
    } })).rejects.toThrow('INVALID_AGENT_RESPONSE');
  });
});
