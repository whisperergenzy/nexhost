# NEXHOST

**Universal Node.js Bot Hosting Platform** — a private, active-development platform for deploying, managing, monitoring, and operating Node.js bots.

## Current status

- **Development stage:** active development / early beta
- **Repository:** [whisperergenzy/nexhost](https://github.com/whisperergenzy/nexhost)
- **Visibility:** private
- **Default branch:** `main`
- **Latest update:** PostgreSQL became the operational database, with migration and production-readiness tooling
- **Open issues:** none reported
- **Package:** `nexhost` / `1.0.0`
- **License metadata:** ISC

NEXHOST is suitable for local development and single-instance self-hosting. Review the production infrastructure and cutover documentation before exposing it as a multi-tenant service.

## What is implemented

- Account registration, login, logout, password recovery, email verification, and session management
- Google and GitHub OAuth account linking
- Bot creation, ownership, editing, deletion, archive upload, and GitHub import
- Docker bot runtime by default, with development-only local process execution
- Start, stop, restart, status, logs, resource reporting, lifecycle locking, quota enforcement, and stale-bot recovery
- Hosting dashboard with live metrics, server overview, session history, Console, Files, and Terminal workspaces
- Authenticated, rate-limited, cancellable Docker container terminal
- Bot startup arguments and encrypted environment variables
- Deployment history, snapshots, rollback metadata, and file management
- Support tickets and SMTP/IMAP email integration
- PostgreSQL persistence, ordered migrations, backup tooling, storage transfer tooling, and cutover readiness checks
- Durable persistent storage for bot files, deployment snapshots, logs, quarantine data, and encryption keys
- Administration, account deletion, and server health monitoring

## Tech stack

- Node.js 22+
- CommonJS JavaScript
- Express 5
- PostgreSQL via `pg`
- SQLite only for source inspection and migration/recovery workflows
- Helmet and `express-rate-limit`
- Docker runtime integration
- Multer and `yauzl`
- Nodemailer, IMAPFlow, and Mailparser
- HTML, CSS, and vanilla JavaScript

## Project structure

```text
.
├── .env.example
├── package.json
├── package-lock.json
├── database/
│   ├── db.js                         # PostgreSQL initialization
│   ├── check.js                      # Database connectivity checks
│   ├── migrations/                   # Ordered PostgreSQL migrations
│   ├── migrate-sqlite-to-postgres.js # Guarded cutover utility
│   ├── postgres-cutover-readiness.js
│   ├── backup-postgres.js
│   └── restore-postgres-rehearsal.js
├── public/
│   ├── index.html
│   ├── css/style.css
│   └── js/app.js
├── server/
│   ├── index.js                     # Startup, shutdown, and runtime recovery
│   ├── app.js                       # Middleware and route registration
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

## Setup

### 1. Install prerequisites

- Node.js 22+
- PostgreSQL
- Docker for Docker-based bot runtimes

```bash
npm ci
```

### 2. Configure the environment

```bash
cp .env.example .env
```

Set at least:

```dotenv
PORT=3000
DATABASE_URL=postgresql://nexhost:change-me@127.0.0.1:5432/nexhost
DATABASE_SSL=false
NEXHOST_STORAGE_DIR=/absolute/path/to/persistent/nexhost-storage
NEXHOST_BACKUP_DIR=/absolute/path/to/persistent/nexhost-backups
BOT_RUNTIME_DRIVER=docker
```

For a new empty PostgreSQL installation, set:

```dotenv
NEXHOST_ALLOW_EMPTY_DATABASE=true
```

For certificate-verifying hosted PostgreSQL TLS, set `DATABASE_SSL=true`.

Configure SMTP, IMAP, OAuth, quota, storage, and runtime values as needed. Never commit real secrets or credentials.

### 3. Start NEXHOST

```bash
npm start
```

Development mode:

```bash
npm run dev
```

The HTTP server binds to `0.0.0.0` on port `3000` by default.

## Database and operations commands

| Command | Purpose |
|---|---|
| `npm run db:check` | Check PostgreSQL connectivity and list tables |
| `npm run db:postgres:readiness` | Inspect database schema and cutover readiness |
| `npm run db:migrate:sqlite` | Inspect a SQLite migration source in dry-run mode |
| `npm run db:storage-transfer` | Transfer persistent storage in dry-run or apply mode |
| `npm run db:postgres:backup` | Inspect backup creation or create a PostgreSQL dump |
| `npm run db:postgres:restore-rehearsal -- --file=/path/to/backup.dump` | Verify a restore against an isolated target |
| `npm run smoke:deployment` | Run the deployed-application smoke check |

Migration, import, backup, restore, and storage operations include guarded or dry-run behavior. Follow the documentation and use disposable databases for rehearsal.

## Tests

```bash
npm test
```

PostgreSQL integration tests are optional and require an isolated disposable database:

```dotenv
POSTGRES_INTEGRATION=true
DATABASE_URL=postgresql://nexhost:test@127.0.0.1:5432/nexhost_test
```

The test suite covers bot lifecycle locking, quota behavior, PostgreSQL migration contracts, storage configuration, importer normalization, and restore/readiness safeguards.

## API overview

### Authentication

- `POST /api/auth/register`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`
- `POST /api/auth/change-password`
- `POST /api/auth/verify-email`
- `POST /api/auth/resend-verification`
- `POST /api/auth/forgot-password`
- `POST /api/auth/reset-password`

### Bots and deployments

- `POST /api/bots/`
- `GET /api/bots/`
- `GET /api/bots/:id`
- `PATCH /api/bots/:id`
- `DELETE /api/bots/:id`
- `POST /api/bots/:id/upload`
- `POST /api/bots/:id/github`
- `POST /api/bots/:id/start`
- `POST /api/bots/:id/stop`
- `POST /api/bots/:id/restart`
- `POST /api/bots/:id/rollback/:deploymentId`
- `GET /api/bots/:id/status`
- `GET /api/bots/:id/resources`
- `GET /api/bots/:id/deployments`
- `GET /api/bots/:id/logs`
- `GET /api/bots/:id/config`
- `PUT /api/bots/:id/config/startup`
- `PUT /api/bots/:id/config/environment`
- `DELETE /api/bots/:id/config/environment/:name`

Bot file endpoints are beneath `/api/bots/:id/files*` and `/api/bots/:id/file*`. Dedicated routes support the authenticated container terminal and runtime status.

### Support and health

- `POST /api/support/tickets`
- `GET /api/support/tickets`
- `GET /api/support/tickets/:id`
- `POST /api/support/tickets/:id/messages`
- `GET /api/health`

## Runtime behavior

- Startup initializes PostgreSQL, applies guarded migrations, clears expired sessions, reconciles bot and quota state, recovers stale bots, and starts support email ingestion.
- Shutdown stops support email ingestion, stops managed bots, and closes application resources.
- Docker containers require Docker access and an available Docker runtime.
- Local bot runtimes are rejected in production and are intended only for development.
- Upload and lifecycle endpoints require authentication and lifecycle validation.
- Terminal commands are authenticated, rate limited, streamed, cancellable, and rejected for unsafe input or unavailable Docker runtimes.

## Security notes

- Keep `.env`, PostgreSQL credentials, OAuth secrets, SMTP/IMAP credentials, backup files, and bot encryption keys private.
- Use a persistent storage root outside the repository in production.
- Set `NEXHOST_CONFIG_ENCRYPTION_KEY` to a durable 32-byte Base64 key for bot environment encryption.
- Use `NEXHOST_BACKUP_DIR` for existing directories outside the repository.
- Review [PostgreSQL cutover and durable storage](docs/postgresql-cutover-and-storage.md) and [production infrastructure](docs/PRODUCTION_INFRASTRUCTURE.md) before deployment.
- NEXHOST is not yet a hardened, multi-tenant cloud platform; review isolation, backup, monitoring, and secret-management requirements before production use.

## Contributing

1. Fork the repository and create a focused branch.
2. Follow existing CommonJS and Express conventions.
3. Keep secrets and runtime state out of commits.
4. Add or update tests for behavior changes.
5. Run `npm test` and relevant database checks.
6. Update this README and operator documentation when setup or behavior changes.

## License

License metadata is currently `ISC` in `package.json`, but no standalone `LICENSE` file is included.
