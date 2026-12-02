# NEXHOST

**Application and bot hosting control panel** for creating, configuring, importing, running, and managing Node.js and Python workloads.

NEXHOST is under active development. The repository contains the application, runtime-management workflows, PostgreSQL persistence, and operational tooling. It is not yet a publicly deployed, production-ready multi-tenant hosting service.

## Current project status

- **Stage:** active development; local development and integration work
- **Default branch:** `main`
- **Application:** Express 5 / Node.js, with a browser-based dashboard
- **Operational database:** PostgreSQL
- **Workload runtimes:** Node.js and Python
- **Runtime execution:** Docker is the production-oriented runtime; local process execution is for development only
- **Production deployment:** not completed or verified
- **Public URL / custom domain:** not configured by this repository
- **License metadata:** ISC in `package.json`; a standalone `LICENSE` file is not currently included

Repository implementation and deployment acceptance are separate. Passing CI or running locally does not prove that production hosting, durable storage, HTTPS, backups, or workload isolation have been verified.

## What is implemented

### Accounts and access
- Registration, login, logout, password recovery, email verification, and session management
- Google and GitHub OAuth account linking
- Account administration, restriction/ban handling, account deletion, and access restoration
- Support tickets and SMTP/IMAP email integration (requires external mail configuration)

### Server and workload management
- Create and manage servers for application and bot workloads
- Node.js and Python runtime selection
- Background server installation/provisioning with installation status
- Rename, retry, start, stop, restart, and delete server operations
- Connect a GitHub repository or upload an application source file after server creation
- Source import is separate from starting the workload; users start it explicitly from the Console
- Installation/source-import progress and failure reporting in the dashboard
- Docker-based workload execution, lifecycle locking, quota enforcement, status, logs, and resource reporting
- Development-only local process execution when explicitly configured

### Dashboard and configuration
- Server overview, Console, Files, and Terminal workspaces
- Runtime/startup configuration for Node.js and Python
- Supported Node.js runtime selections: 18, 20, 22, and 24
- Supported Python runtime selections: 3.10, 3.11, 3.12, and 3.13
- Entry-file selection and optional startup arguments
- Secure environment-variable management: add/update individual values or import a `.env` file
- Environment-variable values are encrypted at rest and are not returned by configuration reads
- Validation for configuration and environment-variable entries
- Staged configuration saves: changes do not silently restart a running workload
- Configuration revisions, pending/applied state, and configuration history
- File and folder creation, editing, renaming, upload, download, and deletion, subject to protected-path rules
- Console log viewing, clearing, and copying
- Authenticated, rate-limited, cancellable Docker terminal

### Data and operations
- PostgreSQL-only operational application persistence
- Ordered PostgreSQL migrations and guarded SQLite-to-PostgreSQL import/recovery tooling
- Persistent-storage transfer tooling for workload files, snapshots, logs, quarantine data, and encryption keys
- PostgreSQL backup tooling with custom-format dumps and SHA-256 sidecar verification
- Isolated PostgreSQL restore-rehearsal tooling
- Database and production-readiness diagnostics
- Deployment health/smoke-check script and GitHub Actions CI

## Technology

- Node.js 22+ for the NEXHOST application
- CommonJS JavaScript and Express 5
- PostgreSQL via `pg`
- Docker for managed workload isolation
- HTML, CSS, and vanilla JavaScript
- Helmet and express-rate-limit
- Multer and yauzl
- Nodemailer, IMAPFlow, and Mailparser

## Project layout

```text
.
├── .env.example
├── package.json
├── database/
│   ├── migrations/
│   ├── migrate-sqlite-to-postgres.js
│   ├── postgres-cutover-readiness.js
│   ├── transfer-persistent-storage.js
│   ├── backup-postgres.js
│   └── restore-postgres-rehearsal.js
├── public/
│   ├── index.html
│   ├── css/
│   └── js/
├── server/
│   ├── index.js
│   ├── app.js
│   ├── controllers/
│   ├── middleware/
│   ├── routes/
│   ├── runtimes/
│   └── services/
├── scripts/
│   └── deployment-smoke.js
├── tests/
└── docs/
```

## Local development

### Prerequisites

- Node.js 22+ and npm
- PostgreSQL
- Docker Engine for Docker-based workload execution

Install dependencies:

```bash
npm ci
```

Create a local environment file:

```bash
cp .env.example .env
```

Configure at least the following values for a local PostgreSQL instance:

```dotenv
NODE_ENV=development
PORT=3000
DATABASE_URL=postgresql://nexhost:change-me@127.0.0.1:5432/nexhost
DATABASE_SSL=false
NEXHOST_STORAGE_DIR=/absolute/path/to/persistent/nexhost-storage
NEXHOST_BACKUP_DIR=/absolute/path/to/persistent/nexhost-backups
BOT_RUNTIME_DRIVER=docker
```

For a deliberately new, empty PostgreSQL database only, set:

```dotenv
NEXHOST_ALLOW_EMPTY_DATABASE=true
```

Do not set that option to bypass importing an existing installation. For hosted PostgreSQL requiring TLS, set `DATABASE_SSL=true` and retain certificate validation.

Start the application:

```bash
npm start
```

Development mode:

```bash
npm run dev
```

The application listens on port `3000` by default. Local process execution is intended for development and is rejected in production. Termux or another development device is not a production hosting environment.

## Configuration and secrets

Configure credentials through a private environment file or the hosting provider's secret manager. Never commit real credentials.

Common configuration includes:

- `DATABASE_URL` and `DATABASE_SSL`
- `NEXHOST_STORAGE_DIR` — durable storage outside the repository
- `NEXHOST_BACKUP_DIR` — separate backup directory outside the repository
- `NEXHOST_CONFIG_ENCRYPTION_KEY` — durable Base64-encoded 32-byte key when required to preserve encrypted workload configuration
- `NEXHOST_PUBLIC_URL` — public HTTPS origin when public links or OAuth are enabled
- SMTP, IMAP, and OAuth settings when those integrations are enabled

Do not replace or lose the encryption key for an installation containing encrypted environment variables. Keep database credentials, OAuth secrets, mail credentials, backup files, and runtime data out of source control.

## Database and operations commands

| Command | Purpose |
|---|---|
| `npm run db:check` | Check PostgreSQL connectivity and schema |
| `npm run db:postgres:readiness` | Diagnose database, migration, storage, and backup prerequisites |
| `npm run db:migrate:sqlite` | Inspect a SQLite migration source; dry-run by default |
| `npm run db:storage-transfer` | Plan persistent-storage transfer; dry-run by default |
| `npm run db:postgres:backup` | Plan or create a PostgreSQL backup |
| `npm run db:postgres:restore-rehearsal -- --file=/path/to/backup.dump` | Validate or rehearse a restore against a separate target |
| `npm run smoke:deployment` | Check a deployed NEXHOST URL |

Review the command output and relevant documentation before using any `--apply` operation. Use a disposable, isolated database for restore rehearsals. Never point a restore rehearsal at the source database.

## Tests and CI

Run the local test suite:

```bash
npm test
```

Check JavaScript syntax:

```bash
find server database tests public/js -type f -name '*.js' -print0 | xargs -0 -n1 node --check
```

The Node.js checks workflow installs dependencies, runs syntax checks, and executes the test suite with a PostgreSQL service. CI results validate the code exercised by that workflow; they do not validate a real production host, external email delivery, public HTTPS, Docker availability on a provider, or durable-volume behavior.

## Production readiness — still outstanding

NEXHOST must not be treated as production-ready solely because the repository builds or local tests pass. Before exposing it to customers, the deployment environment still needs:

1. A Linux host that supports the required Docker workload runtime, with an application service account and appropriate isolation.
2. PostgreSQL connectivity and TLS/certificate verification from that host.
3. A durable filesystem mounted outside the application checkout and visible to Docker, preserving workload files, snapshots, logs, quarantine data, and encryption keys across restarts and redeployments.
4. Verified production database import/migration state and persistent-storage transfer.
5. Off-host PostgreSQL backups and a documented, successful restore rehearsal.
6. Public ingress and HTTPS if the service is exposed publicly; configure OAuth redirect origins accordingly.
7. Application-level acceptance covering authentication, server provisioning, source import, workload start/stop, configuration, storage persistence, monitoring, and rollback.
8. Operational monitoring, resource limits, backup retention, and a tested incident/recovery procedure.

A paid VPS or custom domain is not hard-coded as a requirement. Any free or low-cost provider must still meet the Docker, PostgreSQL, durable-storage, networking, and HTTPS requirements applicable to the intended deployment. Ephemeral-only storage or a platform without the required Docker access is not suitable for the current production workload design.

See:
- [Production infrastructure checklist](docs/PRODUCTION_INFRASTRUCTURE.md)
- [PostgreSQL conversion and durable storage](docs/postgresql-cutover-and-storage.md)
- [PostgreSQL migration progress](docs/POSTGRESQL_MIGRATION_PROGRESS.md)

## API outline

The authenticated API includes account/authentication, server, workload, file-management, configuration, terminal, support, and health routes.

Representative endpoints:

- `GET /api/auth/me`
- `POST /api/servers`
- `GET /api/servers`
- `GET /api/servers/:id/installation`
- `POST /api/servers/:id/source/github`
- `POST /api/servers/:id/source`
- `POST /api/servers/:id/start`
- `POST /api/servers/:id/stop`
- `POST /api/servers/:id/restart`
- `GET /api/bots/:id/config`
- `PUT /api/bots/:id/config`
- `GET /api/bots/:id/logs`
- `GET /api/health`

The bot endpoints remain part of the internal workload-management API while the dashboard presents the broader server-hosting workflow.

## Contributing

1. Create a focused branch from `main`.
2. Follow the existing CommonJS and Express conventions.
3. Keep secrets, generated runtime state, and customer data out of commits.
4. Add or update tests for behavior changes.
5. Run `npm test` and relevant database checks.
6. Update this README and operator documentation when behavior or operational requirements change.

## License

The package metadata declares `ISC`. No standalone `LICENSE` file is currently present, so confirm the intended licensing before redistribution.
