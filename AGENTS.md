# Agent Instructions

Magnus is the fleet and agent manager of the Hive:Magnus suite: an API server, a node agent on each
managed Linux host, shared contracts, and management of Ardent, Hermes Agent and Codex CLI agents.
[HiveXUI](https://github.com/HiveMagnus/HiveXUI) is the suite's UI; Magnus keeps its own API and also
runs on its own. Use [per-node Ed25519 credentials](docs/NODE_CREDENTIALS.md).
For Hive 4 Ops, keep managed profiles on linked Agent nodes. Distinguish a suite upgrade
from a [standalone Magnus upgrade](UPGRADING.md).

## Public repository safeguards

- Read applicable `AGENTS.local.md` privately. Never commit, quote or copy local instructions
  (including `CLAUDE.local.md`), secrets, environment files except `.env.example`, keys,
  certificates, databases, backups, credentials or local state into public material.
- Keep real hosts, IPs, domains, user paths, account IDs, fingerprints, personal emails and
  private project names out of code, examples, fixtures, commits and PRs. Use synthetic data,
  `example.com`, documentation addresses and `$HOME`. Ask if unsure.
- Keep Oathweave, Emberpath, HiveMem, security console, Hermes and Codex integrations optional.
  Disable only the missing integration. Preserve operator settings like `HIVE_OAUTH_*` and
  `HIVE_ROUTER_*` while using current product names.
- Read configuration from environment or config files. Fail on missing required secrets. First installs
  may generate strong random secrets. Never ship fallbacks or force-add ignored files.
- Install hooks once with `npm run hooks:install` and pinned Gitleaks with
  `bash scripts/install-gitleaks.sh`. Keep optional private regexes in ignored `.private-terms`.
  Hooks check staged files, messages and outgoing history for private data and secrets.
  Never bypass or weaken them. Remove sensitive data or fix a faulty check in separate review.

## Repository layout

| Path | Package | Contents |
|---|---|---|
| `apps/dashboard` | `@hivemagnus/magnus-ui` | Standalone Next.js web console for installs without HiveXUI; to be deprecated once HiveXUI's Magnus module passes acceptance |
| `services/control-api` | `@hivemagnus/magnus-server` | Hono API server: fleet inventory, desired state, jobs, audit (PostgreSQL + Redis) |
| `services/fleet-gateway` | `@hivemagnus/magnus-fleet-gateway` | Separate service that holds the restricted SSH key and carries the browser web terminal. Ships as a container image, not on npm |
| `packages/oathweave` | `@hivemagnus/magnus-oathweave` | Oathweave token verifier and identity links shared by the server and fleet gateway. Private: bundled into their tarballs, not on npm |
| `packages/agent` | `@hivemagnus/magnus-agent` | Node agent that runs on each managed host and reports to the server |
| `packages/contracts` | `@hivemagnus/magnus-contracts` | Zod schemas shared by the server, UI and agent |
| `packages/skills` | `@hivemagnus/magnus-skills` | Ubuntu operations skill catalogue (Hermes Agent compatible) |
| `packages/magnus` | `@hivemagnus/magnus` | Installer and upgrade tool (`magnus init`, `magnus upgrade`, `magnus rollback`) |
| `scripts/` | | Repository checks and release tooling ([script guide](scripts/README.md)) |
| `docs/` | | Architecture, credentials, Ardent and operations guides ([index](docs/README.md)) |
| `release/` | | Per-release manifests (`release/X.Y.Z.json`) read by the installer |
| `docker/` | | Compose file for the published server and console images |
| `tooling/` | | Builders for native Hermes Agent and Codex artifacts |

Each workspace has its own `AGENTS.md` with package-specific guidance. Read it before editing there.

## Engineering conventions

- TypeScript is strict everywhere. Match the style of the file you are editing.
- Use Zod 4 for runtime validation. Wire shapes shared between packages belong in
  `packages/contracts`; everything else stays package-local.
- Keep browser code on same-origin proxy routes, and inject secrets server-side only.
- Add or update tests with every behaviour change. Security-relevant fixes need a regression test.
- Never edit an applied Prisma migration; add a new one.
- Published packages follow semver. Note user-facing changes in `CHANGELOG.md`.
- Use Conventional Commits (`feat:`, `fix(server):`, `docs:` and so on).
- Magnus manages Ardent agents, so it tracks the latest `@hivemagnus/ardent` release. Coordinate both
  releases in one window. After Ardent ships, bump the three pins (root and agent `package.json`, agent `npm-shrinkwrap.json`), run
  `npm install` and `npm run ardent:openapi:write`, and allow any new management routes in the node
  agent. `npm run ardent:latest:check` fails while Magnus is behind.

## Gates

Run these before every commit or pull request:

```bash
npm run typecheck
npm test
npm run build
npm run openapi:check      # needs the server build
npm run docs:links         # package maps and local Markdown links; docs:check also needs a console build
npm run scan:secrets
npm run check:private
```

`npm run verify` runs everything CI runs (scans, build, typecheck, tests, skills catalogue, OpenAPI,
Ardent client, npm packs, release manifest and documentation checks). On a fresh clone, run
`npm --workspace @hivemagnus/magnus-server run db:generate` before typechecking or building the
server. `npm run lint` exists in `services/control-api` and `apps/dashboard`. The server's
integration tests need a disposable PostgreSQL database named `magnus_ideas_*` and Redis; see the
[server README](services/control-api/README.md#develop).

## Stable release policy

- Publish at most one stable release per product per calendar day. Release only when needed.
  Batch ready changes together. Use SemVer for fixes, features and breaking changes.
- Prioritize critical security, installation and authentication fixes within the daily limit.
  Keep all required reviews, tests, signatures and publishing approvals.
- Merge documentation and housekeeping to `main` without cutting a release.
- Test exact `main` commits privately without public tags or publication. Never move release tags.

## Releases

Server, console, agent, contracts, skills and installer share one version. `npm run release:bump
X.Y.Z` sets every version and pin; then write `release/X.Y.Z.json` and the CHANGELOG entry and run
`npm run release:manifest`. Publication runs only from the `publish.yml` workflow on a `vX.Y.Z`
tag, after review; never `npm publish` by hand. Maintenance releases of an older line are cut from
a `release/<major>.<minor>.x` branch and published under the `maintenance-<major>.<minor>` dist-tag.
See [publishing](docs/PUBLISHING.md) and [UPGRADING.md](UPGRADING.md#release-notes-for-maintainers).

## Gotchas

- Node authentication: `NODE_AUTH_MODE` defaults to `enforce`. `compat` and `warn` (and with them
  `NODE_MANAGER_SECRET`, `RESULT_SIGNING_SECRET` and `COMMAND_RECONCILIATION_SECRET`) are deprecated,
  honoured only when set explicitly, and go away in the next major. Never add a code path that needs
  a shared node secret.
- Wire contracts that must stay byte-identical between the server and the agent
  (`security/node-request-auth.ts`, `security/node-evidence.ts`, the completion registries) are
  pinned by tests in both packages. Change both sides together.
- Upgrade problem codes live in `packages/contracts/src/upgrade-remedies.ts`;
  `node scripts/check-upgrade-remedies.mjs --write` regenerates the table in `UPGRADING.md`.
- The console's environment table in `apps/dashboard/README.md` is generated
  (`npm run docs:generate`); do not edit it by hand.
