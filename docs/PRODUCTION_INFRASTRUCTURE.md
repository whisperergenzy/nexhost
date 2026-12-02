# Production infrastructure and configuration checklist

This guide describes deployment requirements without requiring a paid VPS or custom domain. Provider choice and pricing are separate from technical acceptance. NEXHOST needs a Linux environment capable of running Docker and a durable filesystem visible to the Docker daemon. Some free tiers use ephemeral filesystems or do not expose Docker; those plans cannot safely host persistent NEXHOST bot workloads unless an equivalent supported durable-storage/runtime design is available.

## 1. Host prerequisites

Provision a Linux application environment with:
- Node.js 22 and npm.
- Docker Engine and permission for the application service account to use it.
- PostgreSQL 16 or a compatible managed PostgreSQL service.
- A durable filesystem volume outside the checkout, mounted at a stable path and visible to Docker.
- Restricted application/database networking and a plan for scheduled off-host backups.

A paid VPS is not a hard-coded requirement. Evaluate free or low-cost managed platforms against these requirements before using them; ephemeral-only filesystems and platforms without Docker access are not suitable for current production bot runtime requirements.

A public custom domain is not required for local development or private-network validation. If exposing the service publicly, configure HTTPS. OAuth redirect URIs and browser session/security expectations require a stable HTTPS public origin.

## 2. Persistent storage

Set `NEXHOST_STORAGE_DIR` to the durable volume mount. The application stores:
- `bots/` — customer bot source, bind-mounted into Docker containers.
- `snapshots/` — deployment archives for rollback.
- `logs/` — runtime logs.
- `.delete-quarantine/` — temporary deletion recovery data.
- `config-encryption.key` — preserve the existing 32-byte key when encrypted bot configuration exists.

Keep the same volume at the same path after restarts and redeployments. Backups must be stored separately from this volume and outside the application checkout. Do not move bot binaries, archives, logs, or runtime directories into PostgreSQL.

## 3. Environment variables and secrets

Configure secrets in the host's secret manager or private environment configuration; never commit them. Set at minimum:
- `NODE_ENV=production`
- `PORT` to the provider's internal application port (default 3000)
- `DATABASE_URL` to PostgreSQL
- `DATABASE_SSL=true` when the endpoint requires TLS; certificate validation stays enabled
- `NEXHOST_STORAGE_DIR` to the durable mounted volume
- `NEXHOST_BACKUP_DIR` to a separate existing backup directory
- `NEXHOST_CONFIG_ENCRYPTION_KEY` to the original base64 32-byte key when required
- `NEXHOST_PUBLIC_URL` to the HTTPS origin if public links or OAuth are enabled

For an imported installation, preserve its verified SQLite import marker. `NEXHOST_ALLOW_EMPTY_DATABASE=true` is only for a deliberately new empty installation; never use it to bypass importing existing user data.

SMTP and OAuth secrets are optional only if those corresponding features are intentionally not configured. Generate strong unique values for OAuth state protection. Avoid putting connection URLs or secrets in command output, source control, or support logs.

## 4. PostgreSQL, backup and restore

- Use a least-privilege application role and keep PostgreSQL private to the application network.
- Verify TLS from the actual application host.
- Run `npm run db:postgres:readiness` after configuration. It is diagnostic and does not migrate/import production data.
- Run `npm run db:postgres:backup` first as a dry run. Use `-- --apply` only after confirming the external backup directory and retention policy; the command does not overwrite existing output and writes a SHA-256 sidecar.
- Rehearse restore only into a separate disposable, empty database via `NEXHOST_RESTORE_TEST_DATABASE_URL`. Never target the source database. Review restored schema versions and application table counts before recording the rehearsal as passed.
- Schedule automated off-host backups and periodically repeat restore rehearsals according to operational policy; a successful `pg_dump` is not proof of recoverability.

## 5. HTTPS, health and deployment smoke checks

Expose only the provider ingress/reverse proxy publicly and forward to the internal application port. Configure HTTPS, upload/request limits suitable for the application, and HTTPS renewal where applicable.

`GET /api/health` runs a PostgreSQL connectivity query and returns HTTP 503 when PostgreSQL is unavailable. `npm run db:postgres:readiness` additionally checks schema/import/storage/backup prerequisites. Run `npm run smoke:deployment` with `SMOKE_BASE_URL` against the deployed URL; set `NODE_ENV=production` in the smoke process to require HTTPS. The smoke check verifies HTTP/health and landing-page responses only: it is not an authentication, bot-runtime, storage-restart, migration, or restore test.

## 6. Ordered production acceptance and rollback

1. Preserve independent backups of the original SQLite database, encryption key, and complete storage volume. Stop the old application and bots before final data/file copying.
2. Provision PostgreSQL and durable storage. Transfer files using `npm run db:storage-transfer` (dry-run by default); apply only to a reviewed empty destination. Verify SHA-256 results and stable mount path after restart.
3. Run `npm run db:migrate:sqlite` as a dry run against the backed-up source. Review versions, row counts, source fingerprint, and encryption-key match. Apply only with the exact dry-run fingerprint and the documented storage-backup confirmation. The importer refuses nonempty application tables and leaves the SQLite source untouched.
4. Run PostgreSQL readiness and startup checks. Do not direct customer traffic until migration marker, migration versions, storage, TLS, backups and runtime acceptance are verified.
5. Run HTTPS smoke checks and controlled application-level checks for authentication, bot ownership, deployment history, environment configuration and recovery behavior.
6. Record the rollback boundary: stop the new application, preserve PostgreSQL and transferred storage for investigation, restore traffic to the original application and unchanged SQLite/storage copies, and reconcile writes made during the cutover window before retrying. Never reset PostgreSQL or delete the original source as a rollback shortcut.

External deployment credentials, provider capabilities, live data, TLS trust, durable-volume behavior, actual backup artifacts and restore targets cannot be verified from this repository. Track those actions in `docs/POSTGRESQL_MIGRATION_PROGRESS.md` and record evidence before marking them complete.
