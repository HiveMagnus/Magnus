import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parseArgs, UsageError } from './args.js';
import { HISTORY, commandRetiredHistory, historyOptions, rehearsalTarget } from './retired-history.js';

describe('operator-only history retirement', () => {
  const digest = 'b'.repeat(64);
  it('is read-only by default and refuses incomplete, duplicated and misspelled approvals', () => {
    expect(parseArgs(['retired-history', '--env-file', 'example.env', '--dry-run'])).toMatchObject({
      command: 'retired-history', envFiles: ['example.env'], passthrough: ['--dry-run'],
    });
    expect(historyOptions([])).toEqual({ mode: 'preview' });
    expect(historyOptions(['--dry-run'])).toEqual({ mode: 'preview' });
    const valid = ['--apply', '/tmp/fixture.dump', '--sha256', digest, '--confirm', digest];
    expect(historyOptions(valid).mode).toBe('apply');
    for (const args of [['--yes'], ['--apply'], [...valid, '--yes'], [...valid, '--apply'], ['--dry-run', ...valid],
      valid.slice(0, -1), valid.with(4, '--plan'), valid.with(1, 'relative'), valid.with(3, 'bad'), valid.with(5, 'bad')])
      expect(() => historyOptions(args)).toThrow(UsageError);
  });

  it('pins every historical table and no active bridge, inventory or credential tables', () => {
    const schema = readFileSync(new URL('../../prisma/contract.prisma', import.meta.url), 'utf8');
    const names = [...schema.matchAll(/@@map\("(security_fusion_[a-z_]+)"\)/g)].map(hit => hit[1]);
    expect(HISTORY).toHaveLength(21);
    expect([...HISTORY].sort()).toEqual(names.sort());
    expect(new Set(HISTORY).size).toBe(21);
  });

  it('rejects ambiguous and non-disposable rehearsal destinations', () => {
    const sample = 'postgresql://operator@127.0.0.1:5432/magnus_history_rehearsal_test';
    expect(rehearsalTarget(sample).href).toBe(sample);
    for (const text of ['', sample.replace('127.0.0.1', 'example.com'), sample.replace(':5432', ''),
      sample.replace('magnus_history_rehearsal_test', 'magnus'), sample + '?host=example.com', sample + '#fragment'])
      expect(() => rehearsalTarget(text)).toThrow(/rehearsal/i);
  });

  it('never defaults to the development database and refuses a non-remote configuration', async () => {
    vi.stubEnv('MAGNUS_MIGRATE_DATABASE_URL', '');
    vi.stubEnv('DATABASE_URL', '');
    try {
      await expect(commandRetiredHistory([], 'unused')).rejects.toThrow('direct PostgreSQL');
      vi.stubEnv('DATABASE_URL', 'postgresql://operator@127.0.0.1:5432/magnus_ideas_fixture');
      vi.stubEnv('SECURITY_FUSION_MODE', 'off');
      await expect(commandRetiredHistory([], 'unused')).rejects.toThrow('remote Cindertrace');
      vi.stubEnv('SECURITY_FUSION_MODE', 'remote');
      vi.stubEnv('HIVE_REHEARSAL', 'true');
      await expect(commandRetiredHistory([], 'unused')).rejects.toThrow('Disabled during a Hive rehearsal');
    } finally { vi.unstubAllEnvs(); }
  });
});
