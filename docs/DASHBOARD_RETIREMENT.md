# Check standalone dashboard retirement

Use these Linux checks alongside the [Magnus 5 procedure](../UPGRADING.md#retiring-the-standalone-dashboard).
Use trusted repository scripts after `npm ci`. The script has no apply mode.

## Before changing anything

Record each independent project's owner, original unit names, old UI ports, launcher
paths and startup sources in private storage. Include user managers with lingering
enabled, system services, socket and timer activation, desktop or login startup,
cron, process supervisors and Compose projects. Retain the original configurations.
Record host and time separately for each observation. Never put secrets in the input.

A Hive installation follows its signed suite upgrade. An input of
`{"kind":"hive-managed"}` returns `not-applicable` without checking services.
Check any separate standalone installation on that same host independently.
An installed package, an upgrade or an absent project file cannot establish that
the old process has stopped.

Before retiring a deployed UI, test sign-in and authorized operations in HiveXUI
under `/fleet`, rehearse restoring the backup in isolation and drain terminal and
enrollment work. Follow the procedure for the original installation type. Preserve
the Control API, agents, gateway, databases and backup volumes.

## Observe the declared local state

Run as the owning account in the right process and network namespaces. Use a
separate inventory per owner. The following synthetic example illustrates a
managed user project. Replace every entry with verified inventory.

```json
{
  "kind": "standalone",
  "project": "/srv/example/magnus",
  "system": ["magnus-ui.service"],
  "user": [{"uid": 1001, "unit": "example-ui.service"}],
  "compose": "not-applicable",
  "registrations": ["/srv/example/startup/ui.desktop"],
  "launchers": [{"uid": 1001, "path": "/srv/example/bin/old-ui.js"}],
  "ports": [3012]
}
```

```bash
node scripts/check-dashboard-retirement.mjs --dry-run < inventory.json
```

Supply all fields. Use `"unknown"` for unresolved coverage and
`"not-applicable"` only for categories already excluded by the inventory.
The report gives each check in input order. Exit 0 means the declared checks
are clear. Exit 1 means at least one check blocked, 2 means unknown or invalid
input, and 3 means a suite installation is outside scope. Check every result
even if another check blocked. An entirely excluded standalone inventory is unknown.

- **Managed project.** Supply the directory containing `magnus-project.json`.
  A remaining UI component, unit or port blocks retirement. An incomplete upgrade
  or missing state needs investigation. Keeping an old env path for rollback is valid.
- **System and user units.** Use exact service names. The script queries
  `systemctl show` for the correct manager and checks activation, unit file
  state, queued jobs and reverse dependencies. A disabled service with a trigger
  still blocks. A missing user bus or mismatched user ID gives an unknown result.
- **Compose.** For example, use
  `"compose":[{"project":"example","service":"magnus-ui","server":"magnus-server","socket":"/run/docker.sock"}]`.
  Use the old Compose project and service labels. The script lists all matching
  UI containers, including stopped ones, and checks for a running server under
  the same project on the specified local socket. Review future deployment files
  and startup jobs separately so they cannot recreate the UI.
- **Manual installations.** Supply paths of dedicated registrations that must
  be absent. Dangling links count as present. Supply exact launcher arguments
  visible to `pgrep` under their numeric owners. Avoid shared executable names.
  Review entries embedded in shared configuration files and supervisors manually.
  Hidden processes, rewritten command lines or inaccessible namespaces need
  independent evidence. Use `unknown` if process visibility is incomplete.
- **Ports.** `ss` checks TCP listeners for each reviewed old UI port. A match
  blocks even if another application now uses the port. Investigate the owner
  separately. The checker never stops a process.

Repeat after a permitted restart. Verify the API, any gateway and the replacement
console again. Check the old UI routes and credential revocations independently.
Keep private evidence and backups. No automatic check covers undeclared services.

## Keep node transport intact

Pass a freshly captured, authorized response from
`GET /api/v1/node-credentials/summary` to a separate offline check.

```bash
node scripts/check-dashboard-retirement.mjs --transport < summary.json
```

The script reports aggregate binding and signing counts, pending bindings,
server-key pins from recent signed heartbeats and legacy use for requests,
evidence and outbound traffic. The server excludes decommissioned nodes and
internal log sources. Legacy counts reflect counters for channels recently
used, not counts of successful signed operations. The server tracks key pins
for ten minutes. Capture a new summary more than ten minutes after the change
to exclude earlier heartbeats. Summaries older than ten minutes, future timestamps,
zero nodes or incomplete reporting cannot establish continuity.

Every valid report keeps `retainTransport` true. A clear summary alone cannot
establish recent signed results, outbound success or the ingress paths of
offline agents. Verify those per node, compare the fleet with independent
inventory and review enrollment, link diagnostics and Ardent setup callers.
Keep their existing authentication, allowlisted destinations and recovery
access until each caller has migrated and rotation and drain have been rehearsed.
See [per-node credentials](NODE_CREDENTIALS.md).
