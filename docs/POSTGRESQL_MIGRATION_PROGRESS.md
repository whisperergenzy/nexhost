# PostgreSQL production-readiness status

Branch: `feature/postgresql-migration`

This checklist is the single source of truth for remaining production-readiness work. Repository implementation and deployment-environment verification are tracked separately so completion does not depend on inferred status. Do not change a completed item back to pending without identifying new evidence that invalidates it.

## Repository work — complete

- [x] PostgreSQL schema migrations 1–13 are ordered, tracked, transactional, and covered by tests. Existing database data is not reset by migrations.
- [x] The SQLite source importer uses a read-only source, migration-history preflight, explicit source fingerprint confirmation, transaction protection, and row-count plus content verification. It preserves the source database.
- [x] Persistent-storage transfer tooling covers bot files, snapshots, logs, quarantine, and the encryption key; it defaults to dry-run and verifies copied files by SHA-256 without changing the source.
- [x] PostgreSQL backup tooling defaults to dry-run, refuses overwrites, uses a custom-format dump, validates its listing, and publishes a SHA-256 sidecar.
- [x] Isolated restore-rehearsal tooling validates the dump checksum, refuses the source database and nonempty targets, and restores transactionally. The requester reports a successful isolated rehearsal; this repository cannot independently establish that an external rehearsal occurred.
- [x] PostgreSQL is the only operational application database. SQLite references are limited to migration/recovery tooling, tests, and legacy documentation/schema.
- [x] Deployment smoke script checks the current PostgreSQL-backed health response and landing page. HTTP is accepted for local/non-production checks; production-mode checks require HTTPS.
- [x] PostgreSQL CI and migration tests have passed on the reviewed branch head (28 tests passed in the last reported CI job).

## Production-environment work — pending

- [ ] On the actual hosting environment, verify `DATABASE_URL`, TLS/certificate validation where required, all 13 migration versions, and the retained import marker before directing production traffic.
- [ ] Verify the actual durable storage mount and transferred file hashes, then restart/redeploy and confirm bot source, snapshots, logs, quarantine, and encryption configuration persist at the same path.
- [ ] Create a production PostgreSQL backup in the configured off-host backup location and rehearse restoring it to a separate disposable database; retain the resulting checksum and operator evidence.
- [ ] Complete an application-level production acceptance and rollback rehearsal: health smoke check over HTTPS where publicly exposed, authentication, representative bot lifecycle/deployment recovery, and a documented path back to the original application, database, and storage without deleting either source copy.

## Rules for status changes

- Repository CI, source review, and dry-runs do not count as production verification.
- Do not claim a production migration, storage transfer, backup, restore, or rollback succeeded without actual environment results.
- Free or low-cost hosting is not categorically excluded. Select a provider only if it supports the required PostgreSQL connectivity and a durable filesystem visible to Docker; ephemeral storage is not a substitute for that requirement. A paid custom domain is optional for private/local checks, but public production OAuth and secure browser access require correctly configured HTTPS origins.
- Keep the original SQLite database, encryption key, and storage backup available until the rollback window has ended and production acceptance is documented.
