# NEXHOST

**Universal Node.js Bot Hosting Platform** — an active, local-first platform for deploying, managing, monitoring, and operating Node.js bots.

## Current status

NEXHOST is under active development and is currently a functional MVP / early beta.

- Repository: [whisperergenzy/nexhost](https://github.com/whisperergenzy/nexhost)
- Visibility: private
- Default branch: `main`
- Latest `main` work: authentication redesign merge and hosting-console updates
- Open issues: none currently reported
- Active development branch: `feature/postgresql-migration`
- Runtime banner: NEXHOST v0.3.0
- Package name and version: `nexhost` / `1.0.0`
- License metadata: ISC

Repository language composition:

- JavaScript: 357,150 bytes (75.3%)
- CSS: 73,921 bytes (12.6%)
- HTML: 38,621 bytes (12.1%)

The server binds to `0.0.0.0` and uses port `3000` by default. Startup recovery runs before the HTTP server begins listening.

## Implemented features

- **Authentication:** registration, login, logout, sessions, password changes, password resets, email verification, and verification resend
- **Bot management:** create, list, inspect, update, delete, archive upload, and GitHub import
- **Bot runtime:** start, stop, restart, status, resource reporting, process logs, stale-bot recovery, lifecycle locking, and account/platform quota enforcement
- **Hosting console:** live metrics, resource cards, process controls, session history, server overview, Console, Files, and Terminal workspaces
- **Container terminal:** isolated Docker-terminal execution, authenticated streaming, command rate limits, null-byte rejection, cancellation, and runtime-status reporting
- **Runtime drivers:** Docker by default; local process execution is available only in development
- **Deployment tools:** deployment history and rollback metadata
- **Bot configuration:** startup arguments and encrypted environment variables
- **File management:** list, read, download, create, upload, rename, and delete files belonging to a bot
- **Database:** SQLite persistence with schema initialization and versioned migrations
- **Support:** support tickets and SMTP/IMAP email integration
- **Web UI:** embedded dashboard served by Express from `public/`
- **Security:** Helmet, API rate limiting, authentication middleware, upload validation, lifecycle locking, and authenticated terminal routes

## Tech stack

- Node.js / CommonJS JavaScript
- Express 5
- SQLite via `node:sqlite`
- Helmet and `express-rate-limit`
- Multer and `yauzl`
- Nodemailer, IMAPFlow, and Mailparser
- Docker runtime integration
- HTML, CSS, and vanilla JavaScript

## Project structure

```text
.
├── .env.example
├── package.json
├── package-lock.json
├── database/
│   ├── check.js       # Database connectivity and migration checks
│   ├── db.js          # SQLite initialization and migrations
│   └── schema.sql     # Core schema
├── public/
│   ├── index.html     # Dashboard shell
│   ├── css/style.css
│   └── js/app.js
├── server/
│   ├── index.js       # Startup, shutdown, and runtime recovery
│   ├── app.js         # Express middleware and route registration
│   ├── controllers/   # HTTP request handling
│   ├── middleware/    # Authentication, limits, uploads, lifecycle locks
│   ├── routes/        # Authentication, bot, and support routes
│   ├── runtimes/      # Docker and local process runtimes
│   └── services/      # Domain and infrastructure services
└── tests/
    ├── bot-lifecycle-lock.test.js
    └── resource-quota.test.js
```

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

Bot files are available beneath `/api/bots/:id/files*` and `/api/bots/:id/file*`. Dedicated container-console routes serve the authenticated terminal and terminal status features.

### Support

- `POST /api/support/tickets`
- `GET /api/support/tickets`
- `GET /api/support/tickets/:id`
- `POST /api/support/tickets/:id/messages`
- `GET /api/health`

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure the environment

```bash
cp .env.example .env
```

Example configuration:

```env
PORT=3000
NODE_ENV=development

SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=your-email@example.com
SMTP_PASS=your-email-app-password
SMTP_FROM=NEXHOST <your-email@example.com>

NEXHOST_PUBLIC_URL=https://your-domain.com

NEXHOST_MAX_BOTS_PER_ACCOUNT=5
NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT=3
NEXHOST_MAX_RUNNING_BOTS_PLATFORM=100
BOT_RUNTIME_DRIVER=docker
```

Use `BOT_RUNTIME_DRIVER=local` only for development. Local bot runtimes are rejected when `NODE_ENV=production`.

Docker is the default runtime driver. Docker must be installed and accessible before starting bots in Docker mode.

### 3. Start the server

Development mode:

```bash
npm run dev
```

Production-style start:

```bash
npm start
```

Open `http://127.0.0.1:3000`.

### Database check

```bash
npm run db:check
```

SQLite data is stored under `storage/nexhost.sqlite` and is created automatically with the required schema.

## Tests

```bash
npm test
```

The test suite covers bot lifecycle locking and isolated SQLite quota behavior, including per-account bot creation limits, per-account and platform-wide running limits, reservation release, and quota consistency.

## Runtime behavior

- Express binds to `0.0.0.0` and reports `http://127.0.0.1:<PORT>` in the startup banner.
- Startup clears expired sessions, recovers stale bot states, reconciles quota reservations, and starts the support email listener.
- Shutdown stops the support email listener, stops managed bots, and closes SQLite.
- Docker runtimes execute bots in isolated containers; local runtimes execute processes directly on the host.
- Terminal commands are authenticated, rate limited, streamed, cancellable, and rejected when the Docker runtime is unavailable or unsafe input is supplied.
- Upload and lifecycle endpoints require authentication and are subject to validation and lifecycle locking.

## Development status

NEXHOST is suitable for local development and single-instance self-hosting. It should not yet be treated as a hardened, multi-tenant cloud platform. Authentication, secrets, runtime isolation, database resilience, backups, monitoring, and deployment hardening should be reviewed before production use.

## License

Package metadata declares ISC.
