# PostgreSQL Migration Progress

Branch: `feature/postgresql-migration`
Last updated: 2026-11-22

## Fixes completed
- [x] File manager now uses the configured `NEXHOST_STORAGE_DIR` bot storage path instead of hard-coding the repository-local `storage/bots` directory, aligning file browsing/editing with production persistent storage (`62528114`).
- [x] Added a regression test exercising file-manager listing against a custom `NEXHOST_STORAGE_DIR` volume (`1fb31b96`).
- [x] Dependency installer now resolves bot directories from `storage/paths.js` rather than the repository-local path, so installs work against the configured persistent volume (`9810a07c`).
- [x] PostgreSQL TLS certificate validation enabled when `DATABASE_SSL=true` (commit `4126e621`).
- [x] SQLite import verifies complete row contents in addition to row counts, with timestamp and integer normalization (commits `06305870`, `fda81f93`, `4b7818dd`). Source database remains read-only and import verification remains inside the transaction.

## Remaining work
- [x] Added a deployment smoke script checking HTTP API health JSON and public landing-page HTML, npm command, and manually triggered GitHub Actions workflow for running checks against a deployment (`scripts/deployment-smoke.js`, `.github/workflows/deployment-smoke.yml`). Actual deployment and live smoke run remain pending because no production URL/host is configured.

- [x] Added production infrastructure/configuration checklist covering Linux/Node/Docker prerequisites, durable volume layout, PostgreSQL TLS/private networking, secrets, HTTPS reverse proxy, health/readiness separation, and deployment acceptance gates (`docs/PRODUCTION_INFRASTRUCTURE.md`). Actual host/provider provisioning remains external and is not marked complete.
- [x] Added PostgreSQL-backed integration tests for all 13 migrations, rerun idempotency, and schema constraints; CI provisions PostgreSQL 16 (`dd0fceda`, `f2f9a2cd`, `de0e3f4a`, `67d2e090`).
- [x] Fixed the constraint-test transaction handling: each expected uniqueness/FK failure is isolated with a savepoint and rolled back, so the foreign-key check can actually execute after the uniqueness error (`af8eb158`).
- [x] Added SQLite fixture tests covering source fingerprints, nullable encrypted-config fields, missing migrations, and import-row normalization for timestamps, nulls, integers, and unsafe values (`d2abfe24`, `29dd876b`, `9ef4329d`, `6e2062e8`, `013e1b57`). These exercise inspection/normalization helpers only; full SQLite-to-PostgreSQL import validation remains pending.
- [ ] Validate import checksums on real sample data with timestamps/nulls and encrypted config rows; review timestamp normalization assumptions.
- [x] Audited importer memory use and identified the full-table materialization/sorting issue (addressed by streaming verification below).
- [x] Reworked importer content verification to stream SQLite rows and compare PostgreSQL rows in bounded 500-row batches using order-independent SHA-256 digest aggregates, avoiding full-table array materialization/sorting (`436ea75d`). Runtime performance still unverified.
- [x] Audited startup flow: initialization runs before session cleanup, bot recovery, support listener, and HTTP listen; the current PostgreSQL safety gate blocks startup.
- [x] Added read-only cutover diagnostics (`npm run db:postgres:readiness`) for PostgreSQL connection, migration versions, required tables and columns, durable-storage location/directories, and encryption-key file shape. This is reporting only; it does not unlock startup (`26d45570`, `90a57b4c`).
- [x] Readiness diagnostics now check required columns across all 13 application tables, not only table names, and report column inspection failures explicitly (`d97c6a87`).
- [ ] Enforce and complete end-to-end cutover readiness; diagnostics now check the import marker and fingerprint format, but do not prove data transfer, backups, or restore safety.
- [x] Enhanced storage readiness diagnostics to verify configured storage directories are real (non-symlink) directories and writable, in addition to existing existence checks (`ac762e62`).
- [x] Readiness diagnostics verify actual write access by creating and removing unique probe files in each configured storage/backup directory, rather than relying only on permission-bit checks (`90a14843`). Fixed repository containment checks to use path-relative containment rather than unsafe string-prefix logic (`405d985f`, corrected in `8aa00697`, final containment applied in `be1faa50`).
- [x] Readiness diagnostics now catch failures querying the import marker and report them as failed checks instead of aborting the entire report (`9aa1841f`).
- [x] Readiness diagnostics also catch schema-version and required-table introspection errors individually, preserving the report and marking the affected check failed (`b03c596f`).
- [x] Importer now inserts normalized rows consistently with content verification, and treats SQLite timestamps without timezone offsets as UTC independent of host timezone (`8b93b270`, `94214466`). Runtime remains unverified because tests were skipped.
- [x] Added `database/transfer-persistent-storage.js`: dry-run by default, copies bots/snapshots/logs/quarantine and encryption key to an empty destination outside the repository, rejects symlinks, and SHA-256 verifies copied files (`20807b83`). Actual transfer and restart-persistence check remain pending. Subsequent audit repaired the transfer script rollback path and rewrote its directory tracking/cleanup safeguards (`6cac475c`, `4b47c8c9`).
- [x] Added backup prerequisites to readiness diagnostics: external backup directory configured, directory exists/not symlinked/writable, and `pg_dump`/`pg_restore` availability (`3b682efa`).
- [x] Added `database/backup-postgres.js`: custom-format `pg_dump`, temporary-file workflow, `pg_restore --list` structural validation, SHA-256 sidecar, no-overwrite behavior, cleanup on publication failure, and rejects backup locations inside the repository (`59d3374e`, `ed66d101`, `6e7907e0). Dump artifacts are forced to owner-only `0600` permissions before validation/publication (`9275c204`). Actual backup execution remains pending.
- [x] Added `database/restore-postgres-rehearsal.js`: requires separate restore target, refuses any existing public-schema relations/routines/types, validates backup listing and mandatory SHA-256 sidecar, and runs restore only with explicit `--apply` (`28a0ad34`, `e5c6a395`, `d885c334`, `f4f7eb6a`, `3d836213). Restore requires a valid checksum sidecar, normalizes the default PostgreSQL port in the same-database guard, and uses a single transaction. Actual restore rehearsal and application-level verification remain pending.
- [ ] Execute storage transfer, verify hashes and restart persistence in the deployment environment.
- [ ] Execute a PostgreSQL backup and restore rehearsal into a separate empty test database; validate restored application data and rollback procedure.
- [ ] Perform production-like rollback and migration rerun checks.
- [ ] Re-run CI and review all results before proposing merge.

## Audit notes
- Import attempts use a PostgreSQL advisory transaction lock to serialize concurrent attempts (`fa1b8a7f`).
- SQLite preflight rejects missing or unsupported migration-history versions (`24617cb7`).
- Readiness report additionally checks for the import marker and a valid fingerprint format (`c3484a66`); it explicitly does not claim the marker proves content correctness.
- Added `database/postgres-cutover-readiness.js`, a diagnostic script. It performs only SELECTs against PostgreSQL and transient write probes on configured storage/backup directories; it does not apply migrations or change application startup. Import-marker inspection errors are reported per-check.
- Importer verification now streams source rows and reads PostgreSQL in bounded batches, comparing order-independent SHA-256 digest aggregates (`436ea75d`); import transaction uses REPEATABLE READ so paged reads share a stable snapshot (`40856aae`). Code presence verified through GitHub; runtime is intentionally deferred.
- Startup gate is currently a hard throw in `initializeDatabase()` and is reached before the server starts listening. No bypass should be introduced until cutover readiness is proven.

## Safety status
- No production database was accessed or migrated.
- No startup gate was removed.
- No merge to `main` has occurred.
