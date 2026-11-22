# PostgreSQL Migration Progress

Branch: `feature/postgresql-migration`
Last updated: 2026-11-22

## Fixes completed
- [x] PostgreSQL TLS certificate validation enabled when `DATABASE_SSL=true` (commit `4126e621`).
- [x] SQLite import verifies complete row contents in addition to row counts, with timestamp and integer normalization (commits `06305870`, `fda81f93`, `4b7818dd`). Source database remains read-only and import verification remains inside the transaction.

## Remaining work
- [x] Added PostgreSQL-backed integration tests for all 13 migrations, rerun idempotency, and schema constraints; CI provisions PostgreSQL 16 (`dd0fceda`, `f2f9a2cd`, `de0e3f4a`, `67d2e090`).
- [x] Fixed the constraint-test transaction handling: each expected uniqueness/FK failure is isolated with a savepoint and rolled back, so the foreign-key check can actually execute after the uniqueness error (`af8eb158`).
- [x] Added SQLite fixture tests covering source fingerprints, nullable encrypted-config fields, missing migrations, and import-row normalization for timestamps, nulls, integers, and unsafe values (`d2abfe24`, `29dd876b`, `9ef4329d`, `6e2062e8`, `013e1b57`). These exercise inspection/normalization helpers only; full SQLite-to-PostgreSQL import validation remains pending.
- [ ] Validate import checksums on real sample data with timestamps/nulls and encrypted config rows; review timestamp normalization assumptions.
- [x] Audited importer memory use: source and destination verification currently materialize and sort full table contents, which can consume substantial memory on large datasets.
- [ ] Reduce importer verification memory usage for large datasets without weakening content verification.
- [x] Audited startup flow: initialization runs before session cleanup, bot recovery, support listener, and HTTP listen; the current PostgreSQL safety gate blocks startup.
- [x] Added read-only cutover diagnostics (`npm run db:postgres:readiness`) for PostgreSQL connection, migration versions, required tables, durable-storage location/directories, and encryption-key file shape. This is reporting only; it does not unlock startup (`26d45570`, `90a57b4c`).
- [ ] Enforce and complete end-to-end cutover readiness; diagnostics do not prove data transfer, backups, or restore safety.
- [ ] Verify durable file transfer (bot source, snapshots, logs, quarantine, encryption key) and restart persistence.
- [ ] Perform production-like backup, restore, rollback, and migration rerun tests.
- [ ] Re-run CI and review all results before proposing merge.

## Audit notes
- Added `database/postgres-cutover-readiness.js`, a read-only diagnostic script. It performs only SELECTs against PostgreSQL and checks storage prerequisites; it does not apply migrations or change application startup.
- Importer verification uses full-table `.all()`/PostgreSQL `SELECT` results and sorts normalized row JSON in memory; large tables may cause memory pressure. Optimization is still pending.
- Startup gate is currently a hard throw in `initializeDatabase()` and is reached before the server starts listening. No bypass should be introduced until cutover readiness is proven.

## Safety status
- No production database was accessed or migrated.
- No startup gate was removed.
- No merge to `main` has occurred.
