# Magnus architecture

The Control API runs independently with PostgreSQL and Redis. Node agents send signed
heartbeats and accept signed work. [HiveXUI](https://github.com/HiveMagnus/HiveXUI) serves
the browser application separately. Its Fleet module sends the signed-in user's Oathweave
token through same-origin ingress to the [Magnus API](console-api.md).

## Packages

| Path | Role |
| --- | --- |
| `services/control-api` | `@hivemagnus/magnus-server`: Hono API server, default port `4000` |
| `services/fleet-gateway` | `@hivemagnus/magnus-fleet-gateway`: holds the restricted SSH key and carries the browser web terminal, default port `4310` |
| `packages/oathweave` | `@hivemagnus/magnus-oathweave`: Oathweave token verifier and identity links shared by the server and fleet gateway |
| `packages/agent` | `@hivemagnus/magnus-agent`: node agent on each managed host, default port `4100` |
| `packages/contracts` | `@hivemagnus/magnus-contracts`: Zod schemas shared by the server, the console and the agent |
| `packages/skills` | `@hivemagnus/magnus-skills`: Ubuntu operations skills in the Hermes Agent skill format |
| `packages/magnus` | `@hivemagnus/magnus`: installer and upgrade tool for managed server projects; see [UPGRADING.md](../UPGRADING.md) |
| `scripts` | Repository checks (secrets, private data, OpenAPI, documentation, package contents) |

## Terminals and SSH

HiveXUI's terminal goes through the separate
[fleet gateway](../services/fleet-gateway/README.md), so neither the browser nor the API process
holds the SSH key. It requires an `ADMIN` account link, `magnus:terminal` and recent identity
verification, pins host keys that an operator approved explicitly, and audits metadata only.

## Server

The server owns the fleet state. It keeps the inventory, desired state and audit log in
PostgreSQL (through Prisma) and uses Redis for queues (BullMQ), heartbeat streams and rate
limits. Its domains, all under `/api/v1`:

- nodes, heartbeats, health, drift, topology and dependencies;
- commands, quick commands, cron, files, logs, skills, roles and the script library;
- rollouts and agent upgrades (the browser-driven deployment routes are retired and answer 410);
- anomalies, predictions, remediation plans and fleet checks;
- notifications, alerts and webhooks;
- users, authentication, credentials and the append-only audit log;
- Hermes Agent desired state (`/api/v1/hermes`, also mounted as `/api/v1/orchestra`) and the
  Hermes registry (`/api/v1/hermes-registry`);
- Codex CLI posture (`/api/v1/codex`) and Ardent management (`/api/v1/ardent`);
- read-only operations summaries (`/api/v1/ops/*`): dependency health, readiness, timeline,
  retention, trace map, incidents, package security posture, application probes;
- an AI fleet assistant and a small read-only tool interface for agents (`/api/v1/mcp`);
- resource leases ([command resource leases](COMMAND_RESOURCE_LEASES.md));
- security observation export and the optional response adapter for Cindertrace
  (`/api/v1/security-integration`). The embedded Security Fusion is retired: with
  `SECURITY_FUSION_MODE=remote`, `/api/v1/security-fusion/*` answers `410 SECURITY_FUSION_MOVED`.

The OpenAPI 3.1 document is the route-level reference. The server serves it, with interactive
documentation, at `https://<server>:4000/api/docs`.

Every command sent to an agent is signed, carries a deadline, and has a durable receipt on the
node; see [command receipts and recovery](COMMAND_RECEIPTS.md). Results are signed with the node's
own key, and the server signs its requests and decisions with its key. `NODE_AUTH_MODE` defaults
to `enforce`; the shared `NODE_MANAGER_SECRET` and `RESULT_SIGNING_SECRET` matter only under an
explicit, deprecated `compat` or `warn` ([per-node credentials](NODE_CREDENTIALS.md)).

Prometheus metrics are served at `/metrics` behind `METRICS_TOKEN`. Request logs, error responses
and SSH execution logs redact values that look like secrets. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to
export traces over OTLP HTTP. See [observability](OBSERVABILITY.md).

Authentication uses local users with server-issued JWTs. When the Oathweave settings are present,
Oathweave resource tokens are accepted as well. The external IAM mode (`IAM_CORE_URL`) was removed
in 4.0.0, and the server refuses to start while `IAM_CORE_URL` is set.
Services that call the server (a collector, a Hermes plugin, an approval
bridge) get their own scoped credentials, which the server stores only as SHA-256 digests.

## Agent

The agent runs on each managed host and:

- sends a heartbeat to `POST /api/v1/heartbeat` every 30 seconds, with CPU, memory, disk, network,
  services, GPU and security posture;
- serves management routes under `/api/v1/*`, which, once the node has a key, accept only requests
  signed with the server key the agent pinned (the shared `x-node-token` only under an explicit, deprecated `compat` or
  `warn`);
- runs commands, cron changes, file operations and skill installs, and keeps a durable,
  signed receipt for each command;
- manages Hermes Agent through the local `hermes` CLI, the Codex CLI through its App Server, and
  Ardent profiles, each only when installed;
- serves a readiness probe at `/api/v1/ping` that tells a caller without a credential only that
  the agent answers (the version, feature levels and pinned key ids go to the Control API's
  authenticated request), and detailed health at the authenticated `/api/v1/health/check`.

By default the agent runs as root (`MAGNUS_AGENT_PRIVILEGED=true`). In unprivileged mode it runs
as an ordinary account and the features that need root answer `403 AGENT_NOT_PRIVILEGED`. The
[agent README](../packages/agent/README.md) lists them.

## Ardent

Ardent is an independent agent runtime. One process serves one profile (config, persona, skills
and SQLite state). It can run on its own, but when `ARDENT_OWNER_USER` is set on a host's agent,
Magnus inventories its profiles and the console shows them under `/fleet/ardent`. With
`integrations.magnus_control` enabled, an Ardent profile also gets read-only tools for the Magnus
API. Ardent is developed in its own repository; see the [Ardent README](https://github.com/HiveMagnus/Ardent#readme).
Magnus pins the published `@hivemagnus/ardent` package as a development dependency for the agent's
context-adoption bundle and the generated Ardent client in `@hivemagnus/magnus-contracts`.

## Integrations

Oathweave, Emberpath, HiveMem, an external security console, Hermes Agent and Codex are all
optional. Each one is off until its environment variables are set, and nothing falls back to a
built-in host. See the integration tables in the [root README](../README.md#optional-integrations)
and in each package README.

Further reading:

- [Hermes Agent management](APP_ARCHITECTURE_HERMES.md)
- [Hermes registry](HERMES_REGISTRY.md)
- [Codex CLI management](APP_ARCHITECTURE_CODEX.md)
