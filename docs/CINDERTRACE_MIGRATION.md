# Security Fusion moves to Cindertrace

Cindertrace owns cases, observations, evidence, correlation, retention,
investigations, assurance, approvals, and response decisions. Magnus retains
fleet inventory, durable observation export, a Cindertrace summary/link, and the
narrow response execution adapter. Historical security tables and applied
migrations are retained for recovery; this release does not drop them.

`SECURITY_FUSION_MODE=local` is retired and fails with migration instructions.
Before upgrading a local-mode installation, freeze its security writers, export
its security tables and evidence with Cindertrace's migration tooling, import
into an isolated Cindertrace database, and verify identities, counts, evidence
hashes, and receipt chains. Then configure remote mode and the Cindertrace URL.
Do not start two security writers or dispatchers. Active or unknown actions and
active isolation block transfer. Cancel pending approvals with an audit record;
request fresh approval after transfer. Never replay an uncertain execution.

Existing `/security-fusion/*` links redirect to the configured console. Retired
local API endpoints return authenticated 410 responses. Fleet operation does
not depend on Cindertrace availability. Existing exporter, inventory, summary,
and external approval credentials remain purpose-scoped.

## Optional response bridge

The bridge is disabled until `CINDERTRACE_RESPONSE_SECRET` is configured. Use a
new dedicated secret matching Cindertrace's `MAGNUS_RESPONSE_SECRET`. Set its
`MAGNUS_RESPONSE_URL` to `/api/v1/security-integration/response` on the Magnus
HTTPS origin. Configure `CINDERTRACE_RESTART_ALLOWLIST` and
`CINDERTRACE_PROTECTED_TARGET_IDS` separately from Cindertrace's own policy.

Install the additive bridge migration and matching managed node adapter before
enabling execution. Each node must opt in with `MAGNUS_SECURITY_RESPONSE_ENABLED`
and `MAGNUS_SECURITY_CONTAINMENT_COMMAND` pointing to a root-owned, non-writable
containment helper. The example helper uses operator-authored policy and service
allowlists. No general-purpose command or credential API is exposed by the bridge.

Responses bind action, operation, target, exact plan, expiry, approval, and stable
execution identity. Only enrolled managed admission and signed completion evidence
can complete them. An interrupted or uncertain claim is never re-executed.
Read the existing execution record and reconcile from node evidence.

## Retire local history

The optional `magnus-server retired-history` command handles the 21 historical tables
of an installation that has already moved to remote Cindertrace. It has no HTTP route,
background schedule or upgrade hook. Keep all rows when local records are still needed,
retention policy requires them or a transfer is unverified. The command never edits applied
migrations, drops tables, deletes artifact files or connects to the Cindertrace API.

### Before the maintenance window

1. Verify the server and database belong to the intended installation. Review its
   approved retention decision, transfer evidence, receipt chain, active Cindertrace
   ingestion and responses, and any external evidence. Unresolved actions, active
   isolation, unknown outcomes and records pointing to external evidence block this
   procedure. Preserve audit logs and configuration under their own retention policy.
2. Use the exact installed server version and its matching migrations. Use a private
   operator environment file with the actual `SECURITY_FUSION_MODE=remote` and a direct
   `DATABASE_URL` or `MAGNUS_MIGRATE_DATABASE_URL`. The operator needs read access to the
   public schema and `pg_control_system()`, lock and delete rights for the historical
   tables and sufficient rights to lock protected tables. Use the installation owner's
   maintenance procedure. Do not give the running application new privileges.
3. Review the read-only inventory. The database fingerprint covers PostgreSQL cluster,
   database name and database OID. The plan also binds the data and protected records.
   Keep output in the private change record. A large history needs time and disk space
   for sorting, the restore, rollback and PostgreSQL's write-ahead log.

```bash
magnus-server retired-history --env-file "$ENV_FILE" --dry-run
```

The credential inventory excludes decommissioned and sentinel nodes. It counts missing
active evidence signers, heartbeats missing or older than ten minutes and nodes with
recorded shared-credential use over 24 hours. A recent heartbeat by itself cannot
establish its authentication path. Before any separate authentication change, review
the [node credential summary](NODE_CREDENTIALS.md), signed requests, outbound calls
and evidence, including offline nodes. Keep the native listener, system clients,
gateway enrollment and shared-secret compatibility until their consumers migrate.
This command changes none of them.

### Backup and rehearsal

1. Stop the Magnus API, workers and all other database clients. Prevent restarts. For
   Hive installations take and rehearse the owning installation's signed suite backup
   first. Preserve its exact controller. A Magnus dump alone cannot recover the suite.
2. Record a new preview while quiescent. Take a fresh, full, trusted `pg_dump -Fc`
   of Magnus. The existing `magnus-server backup` command can do this. Use a private
   backup directory, preserve older rollback dumps and check retention before taking
   the backup. Verify the dump independently. Record its SHA-256 and absolute path.
   Keep the backup immutable and owner-only. Never restore an untrusted dump.
3. Provision an empty database named `magnus_history_rehearsal_<unique_suffix>` on
   a different disposable PostgreSQL cluster. Only use lower-case letters, digits
   and underscores in the suffix. Isolate the cluster from other services and block
   outbound traffic. Use the same PostgreSQL major and locale. Set
   `MAGNUS_HISTORY_REHEARSAL_URL` in the private operator environment only. It must
   specify the loopback IP, port, user and database, without query parameters.
   Use matching PostgreSQL client tools. `MAGNUS_PG_DUMP` can select the directory
   containing `pg_dump` and `pg_restore`.
4. Set `PLAN` from the reviewed preview, `DUMP` to the backup path and `SHA256` to
   the independently verified dump digest. Run the rehearsal.

```bash
magnus-server retired-history --env-file "$ENV_FILE" \
  --rehearse "$DUMP" --sha256 "$SHA256" --plan "$PLAN"
```

This restores only into the empty disposable database. It compares table inventory,
migration and initialization records, row digests, counts and receipt linkage. It
exercises the purge inside a transaction there, checks all target tables are empty
and protected records are unchanged, rolls back and rechecks the restored rows. Keep
the restored copy isolated. On failure investigate the cause and use a fresh destination.

### Reviewed application and recovery

Only after the rehearsal succeeds and the operator reviews the proposed counts and
scope, set `CONFIRMATION` to that rehearsal’s confirmation digest and run this once.

```bash
magnus-server retired-history --env-file "$ENV_FILE" \
  --apply "$DUMP" --sha256 "$SHA256" --confirm "$CONFIRMATION"
```

Application rechecks the backup, database identities, restored contents and rollback,
then locks the explicit source tables, recomputes the snapshot and deletes only the
reviewed records. External foreign keys, triggers, partitions, rules, row policies and
inventory changes stop the operation. The final transaction rechecks every deletion count
and protected digest before commit. Save the aggregate result. A disconnected client may
miss the commit acknowledgment. **Never retry blindly.** Use a new read-only preview.

Keep writers stopped until the preview shows zero historical records. Verify the
initialization receipt, current export backlog and response ledger, then restart through
the owning controller. Verify API health, node key bindings, fresh signed heartbeats and
new ingestion in Cindertrace. On a failed check, isolate the installation and use the
rehearsed restoration procedure, reconciling any later writes. Retain recovery backups
and the private operator record. Remove the disposable copy under its own cleanup policy
after verification.
