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
- [ ] Review importer memory usage for large datasets (currently comparison materializes/sorts table rows).
- [ ] Audit application startup/readiness gate and implement safe cutover readiness checks; do not bypass the current block before cutover is verified.
- [ ] Verify durable file transfer (bot source, snapshots, logs, quarantine, encryption key) and restart persistence.
- [ ] Perform production-like backup, restore, rollback, and migration rerun tests.
- [ ] Re-run CI and review all results before proposing merge.

## Safety status
- No production database was accessed or migrated.
- No startup gate was removed.
- No merge to `main` has occurred.
