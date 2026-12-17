import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { RuntimePanel } from './runtime-panel';

it('prioritizes last-known matches and never counts legacy or stale agents as current', () => {
  const html = renderToStaticMarkup(<RuntimePanel nodes={[
    { id: 'one', name: 'legacy', observedAt: null },
    { id: 'two', name: 'offline', observedAt: '2026-01-01T00:00:00Z', runtime: {
      node: '24.22.3', zstd: '1.5.7', freshness: 'stale',
      findings: [{ advisory: 'CVE-2026-124851', component: 'zstd', severity: 'high', remediation: 'Restart the agent.' }],
    } },
  ]} />);
  expect(html).toContain('0 / 2 current reports');
  expect(html).toContain('1 with advisory matches');
  expect(html.indexOf('offline')).toBeLessThan(html.indexOf('legacy'));
  for (const value of ['24.22.3', '1.5.7', 'HIGH', 'CVE-2026-124851', 'Restart the agent.', 'unknown', 'stale']) {
    expect(html).toContain(value);
  }
});
