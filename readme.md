# NEXHOST

**Universal Node.js Bot Hosting Platform** — a local-first hosting engine for deploying and operating Node.js bots.

## Application database

PostgreSQL is the sole operational database. Configure `DATABASE_URL` and, for hosted PostgreSQL requiring TLS, `DATABASE_SSL=true` (certificate verification remains enabled). Startup applies unapplied schema migrations and checks database connectivity. It does not silently fall back to SQLite or reset a database. Existing installations must complete the read-only-source SQLite import and retain its verified import marker before startup. For a deliberately new empty installation, explicitly set `NEXHOST_ALLOW_EMPTY_DATABASE=true`.

SQLite is retained only for source inspection, migration, and legacy recovery. Bot source, deployment snapshots, logs, quarantine data, and encryption keys remain files on durable storage rather than being moved into PostgreSQL.

## Features

- Authentication, sessions, password reset and email verification
- Google and GitHub OAuth account linking
- Bot creation, ownership, file management, uploads and GitHub imports
- Deployment history, snapshots and rollback metadata
- Encrypted bot environment configuration and startup arguments
- Docker runtime, quotas, lifecycle locking and stale-bot recovery
- Support tickets, messages and SMTP/IMAP email integration
- Administration and account deletion

## Setup

1. Install Node.js 22+ and PostgreSQL, then install dependencies:

   ```sh
   npm ci
   ```

2. Create a PostgreSQL database and configure the environment:

   ```sh
   cp .env.example .env
   # Set DATABASE_URL and DATABASE_SSL in .env
   ```

   For a new empty installation, also explicitly set `NEXHOST_ALLOW_EMPTY_DATABASE=true`. For an existing installation, follow [the data and storage cutover instructions](docs/postgresql-cutover-and-storage.md) and do not set the empty-database opt-in to bypass a missing import.

3. Start NEXHOST:

   ```sh
   npm start
   ```

   Development mode: `npm run dev`. The server binds to `0.0.0.0` on port 3000 by default. Configure a persistent `NEXHOST_STORAGE_DIR` outside the repository for production; Docker bot runtimes require a host directory that the Docker daemon can bind-mount.

## Database and migration commands

- `npm run db:check` — connect and list PostgreSQL tables.
- `npm run db:postgres:readiness` — inspect database schema, storage, and backup prerequisites.
- `npm run db:migrate:sqlite` — dry-run source inspection and fingerprint; add `-- --apply --confirm-fingerprint=<fingerprint>` only after reviewing the documented prerequisites.
- `npm run db:storage-transfer` — dry-run file-storage transfer.
- `npm run db:postgres:backup` — dry-run PostgreSQL backup; add `-- --apply` to create one.
- `npm run db:postgres:restore-rehearsal -- --file=/path/to/backup.dump` — dry-run restore verification; see the migration guide before applying to a separate empty test database.

Never run the import, restore, or destructive tests against production without the documented safety checks. The SQLite import is read-only against its source and will not delete the original.

## Tests

```sh
npm test
```

PostgreSQL integration tests require a separate disposable database and are enabled with `POSTGRES_INTEGRATION=true` and `DATABASE_URL`. The CI workflow provisions PostgreSQL 16 for those tests. Do not point integration tests at production.

## Runtime and operations

- `BOT_RUNTIME_DRIVER=docker` is the default. `local` is development-only; local bot runtimes are rejected in production.
- Set OAuth, SMTP and IMAP credentials only in the deployment environment.
- `NEXHOST_BACKUP_DIR` must name an existing directory outside the repository. Backups are custom-format PostgreSQL dumps with checksums and no-overwrite behavior.
- See [PostgreSQL cutover and durable storage](docs/postgresql-cutover-and-storage.md) and [production infrastructure](docs/PRODUCTION_INFRASTRUCTURE.md) for deployment, migration, backup, restore and rollback instructions.

NEXHOST is in active development. Review the deployment and security requirements before using it as a multi-tenant production service.
