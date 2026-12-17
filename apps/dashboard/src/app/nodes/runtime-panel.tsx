import type { AgentRuntimeAssessment } from '@hivemagnus/magnus-contracts/browser';

type RuntimeRow = { id: string; name: string; observedAt: string | null; runtime?: AgentRuntimeAssessment };

export function RuntimePanel({ nodes, unavailable = false }: { nodes: RuntimeRow[]; unavailable?: boolean }) {
  if (!nodes.length) return null;
  const affected = nodes.filter(({ runtime }) => runtime?.findings.length);
  const remaining = nodes.filter(({ runtime }) => !runtime?.findings.length);
  const current = unavailable ? 0 : nodes.filter(({ runtime }) => runtime?.freshness === 'current').length;
  return (
    <section aria-label="Agent runtime security" className="rounded-panel border border-border bg-surface px-4 py-3 text-sm">
      <details>
        <summary className="cursor-pointer">
          <strong>Agent runtime security</strong>
          <span className={affected.length ? 'ml-3 font-semibold text-danger' : 'ml-3 text-text-muted'}>
            {affected.length} with advisory matches
          </span>
          <span className="ml-3 text-text-muted">{current} / {nodes.length} current reports</span>
          {unavailable && <span className="ml-3 text-warning">Refresh failed. Showing last reports.</span>}
        </summary>
        <p className="my-2 text-xs text-text-muted">
          Checks reported versions against reviewed advisories. Update older agents to enable reporting.
        </p>
        <ul className="m-0 list-none divide-y divide-border p-0">
          {[...affected, ...remaining].map(({ id, name, observedAt, runtime }) => (
            <li key={id} className="py-2">
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <strong className="break-all">{name}</strong>
                <span>Node.js {runtime?.node ?? 'unknown'}</span>
                <span>Zstandard {runtime?.zstd ?? 'unknown'}</span>
                <span className="text-xs text-text-muted">
                  {unavailable ? 'last known' : runtime?.freshness ?? 'unknown'}
                  {runtime && observedAt && <time dateTime={observedAt}> · {observedAt}</time>}
                </span>
              </div>
              {runtime?.findings.map((finding) => (
                <div key={finding.advisory} className="mt-1">
                  <strong className="text-danger">{finding.severity.toUpperCase()} · {finding.advisory}</strong>
                  {' '}{finding.remediation}
                </div>
              ))}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
