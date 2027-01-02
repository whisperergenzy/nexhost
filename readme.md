# NEXHOST

**NEXHOST is an application and bot hosting control panel** for creating, importing, configuring, running, and managing Node.js and Python workloads.

The repository contains an actively developed Express application, browser dashboard, PostgreSQL persistence, Docker-oriented workload runtime, Git deployment workflows, per-server billing, and operational recovery tooling.

> **Project status:** active development. Local development and repository-level features are present, but a production hosting deployment has not been verified. A feature being implemented in this repository does not mean that a public production service, payment provider, or hosting environment is live.

## Current status at a glance

| Area | Repository status | Important boundary |
|---|---|---|
| Application and dashboard | Implemented | Production deployment is separate |
| Authentication and account management | Implemented | OAuth/email need external credentials and configuration |
| Server provisioning and source import | Implemented | Requires PostgreSQL and durable storage |
| Node.js and Python workloads | Docker-oriented runtime implemented | Production execution requires a suitable Linux Docker host |
| Files, console and terminal | Implemented | Interactive terminal requires Docker |
| Git deployments | Per-server settings and deployment workflow implemented | GitHub credentials/webhooks must be configured |
| Billing catalogue and orders | Implemented | Creating an order does not itself collect payment |
| Bank transfer and crypto review | Customer reference submission and administrator confirmation flows implemented | Confirmation requires independent manual verification |
| MTN/Orange Mobile Money | Adapter preparation and checkout boundary exist | Provider integration is not live; checkout is disabled |
| Account balance | Balance, ledger, top-ups, refunds and balance payment flows implemented | External top-ups still depend on verified payment |
| PWA | Installable web-app manifest and service worker implemented | Offline support is for approved static assets, not authenticated app data |
| Production infrastructure | Documentation and tooling implemented | Actual host, storage, backup, restore and rollback checks remain environment-specific |

## Features

### Accounts, authentication and support

- Registration, login, logout, session management and password recovery
- Email verification and SMTP/IMAP support integration
- Google and GitHub OAuth sign-in/linking
- Account profile and security settings
- Terms acceptance recorded during registration and applicable OAuth account creation
- Support tickets, support contact information and administrator support tools
- Administrator account restrictions, release, and account-management workflows
- Account deletion with safeguards for retained billing and financial records

Email delivery and OAuth require correctly configured external services and secrets. Their presence in the code does not imply that credentials or provider-side applications are configured in every environment.

### Server provisioning and workload management

- Create and manage application servers for bot, web, API and other workloads
- Node.js and Python runtime selection
- Durable, queued server workspace provisioning with progress reporting and worker recovery
- Import source from a public GitHub repository or upload a ZIP archive (25 MB upload limit)
- Private GitHub source import using a supplied fine-grained, read-only Contents token; the token is encrypted at rest
- Source import creates a deployment snapshot and does not silently start the workload
- Explicit start, stop, restart, rename, retry and delete actions
- Docker-based dependency installation and isolated workload execution
- Lifecycle locking, resource/quota enforcement, status reporting and runtime logs
- Development-only local process execution when explicitly configured
- Workload restart recovery after a NEXHOST panel/host restart for workloads previously marked to remain running

The application host and workload host have real infrastructure requirements. Production workload execution requires a Linux host with Docker access and durable storage visible to the Docker daemon. Termux is useful for local development and database work, but is not a production Docker host.

### Server workspace and configuration

Each server has its own workspace, including:

- Overview and resource information
- Console and runtime logs
- Files and folders
- Terminal (Docker-backed)
- Deployment history and Git deployment settings
- Runtime/startup configuration
- Environment-variable management

Configuration supports Node.js and Python runtime settings, startup entry-file selection, and environment-variable creation/import. Environment-variable values are encrypted at rest and are not returned by ordinary configuration reads. Configuration changes are staged rather than silently restarting a running workload.

Current documented runtime selections:

- Node.js: 18, 20, 22 and 24
- Python: 3.10, 3.11, 3.12 and 3.13

File operations include creating, editing, renaming, uploading, downloading and deleting files/folders, subject to protected-path rules. The terminal is authenticated, rate-limited and cancellable; it must not fall back to an unrestricted host shell.

### Git deployments

Git deployment settings are scoped to each server. The repository includes support for:

- Configuring the repository folder and Git deployment preferences
- Manual deployments and webhook-triggered deployments
- Deployment history, commit metadata and deployment status
- Restart-after-deploy and start-if-offline preferences
- Commit-aware deployment and rollback records
- Webhook delivery tracking and duplicate-delivery protection
- A database-enforced limit of one in-flight Git deployment per server

Actual GitHub access, webhook secrets and public webhook reachability still depend on the environment's configuration. Do not treat a configured setting as proof that an external webhook is reachable.

### Billing, subscriptions and account balance

NEXHOST has a per-server Premium catalogue and billing foundation backed by PostgreSQL.

**Free allowance**

- Up to 2 servers per account
- 1 running server at a time
- 0.25 vCPU, 256 MB RAM and 1 GB storage per free server

**Premium server products**

The current catalogue defines three per-server levels:

| Product | CPU | RAM | Included storage |
|---|---:|---:|---:|
| Standard | 0.5 vCPU | 512 MB | 2 GB |
| Plus | 1.25 vCPU | 1.25 GB | 5 GB |
| Ultra | 2.5 vCPU | 2.5 GB | 10 GB |

Product prices and regional payment prices are database-managed. The migrations include Cameroon XAF pricing for MTN Mobile Money and Orange Money. Do not assume a displayed regional price is universally available: it depends on the selected country, currency, payment method and active catalogue configuration.

Implemented billing capabilities include:

- Per-server purchase orders and subscriptions
- Monthly/yearly billing intervals, renewals and upgrade orders
- Scheduled downgrades applied at renewal
- Per-server auto-renew preference and cancellation-at-period-end
- Server storage add-on order support
- Receipts and refund-request workflows
- Account balances in supported currencies, with a ledger for top-ups, debits and refunds
- Paying eligible orders from account balance
- Administrator balance/refund review and auditable refund notes
- Administrator payment reconciliation and staff observation records
- Quota enforcement based on the applicable entitlement
- Renewal reminders, lapse grace period, suspension and retention lifecycle

**Payment status and safety**

- Bank-transfer references and cryptocurrency transaction hashes can be submitted by customers and reviewed by administrators. An administrator confirmation must be based on independent verification; a receipt, screenshot or user-entered reference alone is not proof of settlement.
- MTN Mobile Money and Orange Money have adapter preparation and safety gates, but live provider checkout is not enabled. Do not advertise mobile-money checkout as operational.
- A pending order is not a successful payment. A subscription/server entitlement is activated only through the trusted settlement path.
- Account-balance top-ups require verified funding. Refunds and financial records are auditable and are not silently discarded when an account is deleted.

Read [Payments and billing](docs/PAYMENTS_AND_BILLING.md) before changing payment behavior. Provider credentials, official provider API details, live callbacks, and end-to-end production settlement checks must be completed before enabling live provider payments.

### PWA and browser experience

- Web app manifest with standalone display mode and app icons
- Service worker with versioned caching for approved static assets
- Offline fallback page for navigation when the network is unavailable
- API/authenticated application data is deliberately not cached by the service worker
- Responsive dashboard and light/dark theme styling

Installability and offline fallback do not make NEXHOST a native Android application, and offline mode does not provide offline access to authenticated server data.

### Administration and operations

- Administrator billing catalogue and regional pricing management
- Payment reconciliation, balance and refund review
- Server and account administration
- PostgreSQL migrations and readiness diagnostics
- SQLite-to-PostgreSQL import/recovery tooling
- Persistent-storage transfer tooling
- PostgreSQL backup and isolated restore-rehearsal tooling
- Deployment smoke-check script
- Automated Node.js test suite and GitHub Actions CI

## Technology

- Node.js 22+ for the NEXHOST application
- CommonJS JavaScript and Express 5
- PostgreSQL via `pg`
- Docker for managed workload isolation
- HTML, CSS and browser-side JavaScript
- Helmet and express-rate-limit
- Multer and yauzl
- Nodemailer, IMAPFlow and Mailparser

## Repository layout

```text
.
├── .env.example
├── package.json
├── database/
│   ├── migrations/
│   ├── postgres-migrations.js
│   ├── migrate-sqlite-to-postgres.js
│   ├── postgres-cutover-readiness.js
│   ├── transfer-persistent-storage.js
│   ├── backup-postgres.js
│   └── restore-postgres-rehearsal.js
├── public/
│   ├── index.html
│   ├── css/
│   ├── js/
│   ├── legal/
│   ├── icons/
│   ├── manifest.webmanifest
│   └── service-worker.js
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

Configure the required values for your local PostgreSQL instance and persistent directories. For example:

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

Do not use that option to bypass importing an existing installation. For hosted PostgreSQL that requires TLS, set `DATABASE_SSL=true` and retain certificate validation.

Start the application:

```bash
npm start
```

Development mode:

```bash
npm run dev
```

The application listens on port `3000` by default. Local process execution is for development and is rejected in production. Keep the environment file, credentials, encryption keys, customer data and runtime directories out of source control.

## Configuration and secrets

Use a private environment file or the hosting provider's secret manager. Common settings include:

- `DATABASE_URL` and `DATABASE_SSL`
- `NEXHOST_STORAGE_DIR` — durable storage outside the repository
- `NEXHOST_BACKUP_DIR` — separate backup directory outside the repository
- `NEXHOST_CONFIG_ENCRYPTION_KEY` — durable Base64-encoded 32-byte key when required to preserve encrypted workload configuration
- `NEXHOST_PUBLIC_URL` — public HTTPS origin when public links or OAuth are enabled
- SMTP, IMAP and OAuth settings when those integrations are enabled
- Docker/runtime settings appropriate to the host

Do not replace or lose the encryption key for an installation containing encrypted environment variables or encrypted GitHub credentials. Keep database credentials, OAuth secrets, mail credentials, provider credentials, backup files and runtime data out of source control.

## Database and operations commands

| Command | Purpose |
|---|---|
| `npm run db:check` | Check PostgreSQL connectivity and schema |
| `npm run db:postgres:readiness` | Diagnose database, migration, storage and backup prerequisites |
| `npm run db:migrate:sqlite` | Inspect/import a SQLite migration source; dry-run by default |
| `npm run db:storage-transfer` | Plan persistent-storage transfer; dry-run by default |
| `npm run db:postgres:backup` | Plan or create a PostgreSQL backup |
| `npm run db:postgres:restore-rehearsal -- --file=/path/to/backup.dump` | Validate or rehearse a restore against a separate target |
| `npm run smoke:deployment` | Check a deployed NEXHOST URL |

Review command output and the relevant documentation before using any `--apply` operation. Use a disposable, isolated database for restore rehearsals. Never point a restore rehearsal at the source database.

## Tests and CI

Run the test suite:

```bash
npm test
```

Check JavaScript syntax:

```bash
find server database tests public/js -type f -name '*.js' -print0 | xargs -0 -n1 node --check
```

The repository includes GitHub Actions CI for automated checks. Run the tests locally after changes and inspect the actual CI result for the commit being reviewed. A passing test suite or CI run does not prove that production hosting, external email delivery, public HTTPS, Docker availability on a provider, durable-volume behavior, live payment settlement or disaster recovery has been verified.

## Production deployment: requirements and outstanding verification

NEXHOST is not production-ready merely because it starts locally or passes CI. A production environment must provide:

- Linux host with Docker Engine and appropriate application-service permissions
- PostgreSQL with correctly configured connectivity and TLS where required
- Durable storage visible to Docker for workload source, snapshots, logs, quarantine and encryption configuration
- A separate backup destination and scheduled off-host backup process
- HTTPS and a stable public origin when publicly exposed or when OAuth requires it
- Verified runtime, authentication, deployment, backup/restore and rollback behavior

A paid VPS or custom domain is not hard-coded as a requirement. A free or low-cost provider is acceptable only if it meets the actual Docker, PostgreSQL, durable-storage, networking and security requirements. Ephemeral-only storage or a platform without the required Docker access is not suitable for the current production workload design.

Repository tooling exists for migration, storage transfer, backups, restore rehearsals, readiness diagnostics and deployment smoke checks. The actual production host, external credentials, TLS, durable-volume persistence, off-host backup artifacts, successful restore and rollback rehearsal remain environment-specific and must be evidenced before claiming completion.

See the operational guides:

- [Production infrastructure checklist](docs/PRODUCTION_INFRASTRUCTURE.md)
- [PostgreSQL conversion and durable storage](docs/postgresql-cutover-and-storage.md)
- [PostgreSQL migration progress](docs/POSTGRESQL_MIGRATION_PROGRESS.md)
- [Server provisioning](docs/SERVER_PROVISIONING.md)
- [Payments and billing](docs/PAYMENTS_AND_BILLING.md)
- [Legal pages and acceptance](docs/LEGAL_PAGES.md)

## API outline

The authenticated API covers authentication/account, servers, workload lifecycle, source import, files, configuration, Git deployments, terminal, billing, support and health.

Representative endpoints include:

- `GET /api/health`
- `GET /api/auth/me`
- `GET /api/servers`
- `POST /api/servers`
- `POST /api/servers/:id/source/github`
- `POST /api/servers/:id/source`
- `POST /api/servers/:id/start`
- `POST /api/servers/:id/stop`
- `POST /api/servers/:id/restart`
- `GET /api/billing/server-products`
- `POST /api/billing/server-orders`
- `GET /api/billing/server-subscriptions`
- `GET /api/billing/balance`

See the route modules under `server/routes/` for the current endpoint definitions and middleware.

## Contributing

1. Make a focused change and follow the existing CommonJS and Express conventions.
2. Keep secrets, generated runtime state and customer data out of commits.
3. Add or update tests for behavior changes.
4. Run `npm test` and relevant database checks.
5. Update this README and operator documentation when behavior or operational requirements change.
6. Do not describe a provider integration or production check as complete without verifying it in the target environment.

## License

The project is licensed under the **ISC License**. See [`LICENSE`](LICENSE) for the full text. The package metadata declares the matching `ISC` SPDX identifier.
