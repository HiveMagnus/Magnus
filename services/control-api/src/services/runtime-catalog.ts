// Reviewed data only. The daily monitor reports upstream changes for human review.
// https://nodejs.org/en/blog/vulnerability/december-2026-security-releases
// One bulletin per affected release line, at its highest severity. Scope starts at
// the native agent's supported floors. The first fixed version is exclusive.
export const nodeBulletins = [
  { first: '24.22.3', fixed: '24.24.0' },
  { first: '26.13.1', fixed: '26.15.0' },
].map(({ first, fixed }) => ({
  first, fixed, component: 'node' as const, severity: 'high' as const,
  advisory: 'Node.js December 2026 security release',
  remediation: 'Includes CVE-2026-143941, CVE-2026-143942, CVE-2026-143943 and CVE-2026-143948. '
    + 'Update Node.js to ' + fixed + ' or a later supported patch and restart the agent.',
}));

// https://github.com/advisories/GHSA-8hpw-86q9-rgx9
// Inclusive affected range. Do not infer that all versions before 1.6.0 match.
export const zstdAdvisories = [{
  component: 'zstd' as const, first: '1.5.1', last: '1.5.7',
  advisory: 'CVE-2026-124851', severity: 'high' as const,
  remediation: 'Update the Node.js runtime or agent image to use Zstandard 1.6.0 or later. Restart the agent and verify its next report.',
}];
