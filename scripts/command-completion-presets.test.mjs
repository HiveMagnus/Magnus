import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandCompletionDescriptor } from '../packages/agent/src/security/command-completion-registry.ts';

test('the uptime quick action has a registered whole-effect completion policy', () => {
  const descriptor = commandCompletionDescriptor({ commandId: 'fixture', command: '/usr/bin/uptime',
    args: [], timeoutSeconds: 60,
    coordination: { version: 1, resourceKey: 'node:fixture', fence: '1', expiresAt: Date.now() + 60_000 } });
  assert.equal(descriptor?.id, 'diagnostics-uptime-v1');
});

test('other commands cannot borrow the diagnostic policy', () => {
  for (const command of ['uptime && cat /proc/loadavg', ' /usr/bin/uptime', 'printf fixture']) {
    const timeoutSeconds = 300;
    assert.equal(commandCompletionDescriptor({ commandId: 'fixture', command, args: [], timeoutSeconds,
      coordination: { version: 1, resourceKey: 'node:fixture', fence: '1', expiresAt: Date.now() + 300_000 } }), undefined);
  }
});
