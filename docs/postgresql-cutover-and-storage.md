# PostgreSQL conversion and durable storage

## Operational database behavior

The application uses PostgreSQL exclusively for persistent application data. Configure `DATABASE_URL` with a `postgres://` or `postgresql://` URL. Set `DATABASE_SSL=true` to require TLS with certificate validation; never disable certificate validation to work around an invalid production certificate. `DATABASE_POOL_MAX` optionally controls the connection pool (1–100, default 10).

Startup checks connectivity, applies only unapplied versioned migrations, verifies the supported migration versions, and then checks the SQLite import marker. It does not reset or truncate any database. A migrated installation must be imported and verified with `npm run db:migrate:sqlite`; the source is opened read-only, and the original SQLite file remains untouched. For a deliberately new empty installation only, explicitly set `NEXHOST_ALLOW_EMPTY_DATABASE=true`. Do not use that setting to bypass import of existing customer data.

Do not put credentials in source control or logs. PostgreSQL authentication or connection errors fail startup; there is no SQLite fallback. `/api/health` returns HTTP 503 when PostgreSQL is unavailable.

## Existing data cutover

1. Schedule maintenance and stop NEXHOST and bot workloads so neither database rows nor files change during transfer.
2. Back up the source SQLite database and the entire persistent storage root. Keep both backups unchanged until the cutover and rollback window are complete.
3. Provision PostgreSQL and a durable filesystem volume. The runtime still requires real host directories for bot source, deployment snapshots, logs, delete quarantine, and the encryption key; these files do not belong in PostgreSQL.
4. Copy persistent storage using `npm run db:storage-transfer` (dry-run by default). Review the destination, then apply only after confirming the destination is the intended empty external volume. Verify copied hashes and restart persistence on the target host.
5. Set `DATABASE_URL`, `DATABASE_SSL` as appropriate, `NEXHOST_STORAGE_DIR`, `NEXHOST_BACKUP_DIR`, and, where required, the original base64-encoded `NEXHOST_CONFIG_ENCRYPTION_KEY`. Set `NEXHOST_SQLITE_PATH` if the source is not at the default storage path.
6. Run `npm run db:migrate:sqlite` as a dry run. Review row counts, source fingerprint, migration history, and encryption-key checks.
7. Complete and verify a separate storage backup before applying when bot records exist. Apply using the exact fingerprint from the dry run and `--storage-backup-verified`, for example:

   ```sh
   npm run db:migrate:sqlite -- --apply --confirm-fingerprint=<exact-fingerprint> --storage-backup-verified
   ```

8. The importer refuses a second import, refuses to mix with nonempty destination application tables, uses a transaction, and verifies row counts and row contents. Keep the source database unchanged.
9. Run `npm run db:postgres:readiness`, then start the application and verify authentication, bots, deployment history, OAuth, support, environment configuration, and account deletion before directing production traffic.

The SQLite database is retained only as a read-only migration source or legacy recovery backup. `database/schema.sql` is the legacy SQLite schema reference, not an operational startup schema.

## Backup and restore

- `npm run db:postgres:backup` is a dry run. Review its output and pass `-- --apply` to create a custom-format `pg_dump` outside the repository. The command refuses overwrites, validates with `pg_restore --list`, and writes a SHA-256 sidecar.
- `npm run db:postgres:restore-rehearsal -- --file=/path/to/backup.dump` checks inputs by default. To execute a rehearsal, configure `NEXHOST_RESTORE_TEST_DATABASE_URL` to a separate disposable, empty database and pass `-- --apply`. The tool rejects the source database and any target with existing public-schema objects, verifies the sidecar checksum, and restores in one transaction.
- A successful restore command alone is not production recovery verification. Check restored row counts, application relationships, storage files, and a documented rollback plan.

## Required external production checks

The repository does not contain production credentials or infrastructure, so production import, storage transfer, actual backups, restore rehearsal, TLS verification, and runtime checks must be completed in the deployment environment. Do not remove the original database or storage backup until those checks and the rollback window are complete.
