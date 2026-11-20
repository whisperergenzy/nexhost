# NEXHOST

**Universal Node.js Bot Hosting Platform** — an active, local-first hosting engine for deploying and operating Node.js bots.

## Current status

NEXHOST is in active development and is currently a functional MVP / early beta. The `main` branch contains a working Express 5 API, a SQLite-backed data layer, an embedded web dashboard, bot lifecycle controls, deployment history, file management, Docker and local runtimes, password-reset and email verification flows, support tickets, and support email import.

The server starts on port `3000` by default and binds to `0.0.0.0`. It identifies itself as **NEXHOST v0.3.0**. Startup recovery is performed before the HTTP server begins listening.

Repository composition:

- JavaScript: 75.3%
- CSS: 12.6%
- HTML: 12.1%

## Implemented features

- **Authentication:** registration, login, logout, session handling, password changes, password resets, email verification, and verification resend
- **Bot management:** create, list, inspect, update, delete, upload archives, and import from GitHub
- **Runtime management:** start, stop, restart, status, resource reporting, process logs, stale-bot recovery, lifecycle locking, and atomic account/platform quotas
- **Runtime drivers:** Docker by default, with a production guard against the local driver; `BOT_RUNTIME_DRIVER=local` is available in development
- **Deployment tools:** deployment history and rollback metadata
- **Bot configuration:** startup arguments and encrypted environment variables
- **File management:** list, read, download, create, upload, rename, and delete bot files
- **Database:** SQLite persistence with schema initialization and versioned migrations
- **Support:** support tickets and SMTP/IMAP email integration
- **Web UI:** static dashboard served from `public/`
- **Security:** Helmet, API rate limiting, authentication middleware, upload validation, and bot lifecycle locking

## Tech stack

- Node.js / CommonJS JavaScript
- Express 5
- SQLite via `node:sqlite`
- Helmet and `express-rate-limit`
- Multer and `yauzl` for archive and file uploads
- Nodemailer, IMAPFlow, and Mailparser for email
- Docker runtime integration
- HTML, CSS, and vanilla JavaScript for the dashboard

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
│   ├── index.html     # Single-page dashboard
│   ├── css/style.css
│   └── js/app.js
├── server/
│   ├── index.js       # Startup, shutdown, and runtime recovery
│   ├── app.js         # Express middleware and route registration
│   ├── controllers/   # HTTP request handling
│   ├── middleware/    # Auth, rate limits, uploads, lifecycle locks
│   ├── routes/        # Auth, bot, and support routes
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

Bot files can also be listed, read, downloaded, created, uploaded, renamed, and deleted beneath `/api/bots/:id/files*` and `/api/bots/:id/file*`.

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

The `.env.example` file includes:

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
```

Runtime selection:

```env
BOT_RUNTIME_DRIVER=docker
```

Use `BOT_RUNTIME_DRIVER=local` only for development. Local bot runtimes are rejected when `NODE_ENV=production`.

Docker is the default runtime driver. Ensure Docker is installed and accessible before starting bots in Docker mode.

### 3. Start the server

Development with automatic Node process reload:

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

The test suite covers bot lifecycle locking and isolated SQLite quota behavior, including per-account bot creation limits, per-account and platform-wide running limits, reservation release, and startup reconciliation. GitHub Actions also checks JavaScript syntax and runs `npm test` on pull requests.

## Runtime behavior

- Express binds to `0.0.0.0` and reports `http://127.0.0.1:<PORT>` in the startup banner.
- Startup clears expired sessions, recovers stale bot states, and reconciles runtime quota reservations.
- Shutdown stops the support email listener, stops managed bots, and closes SQLite.
- Docker runtimes are isolated in containers; local runtimes execute bot processes directly on the host.
- Upload and lifecycle endpoints are subject to authentication, rate limits, file validation, and lifecycle locking.

## Development status

NEXHOST is suitable for local development and single-instance self-hosting. It should not yet be treated as a hardened, multi-tenant cloud platform. Review authentication, secrets, runtime isolation, backup strategy, and operational monitoring before exposing it publicly.

## License

Package metadata declares `ISC` as the project license.
