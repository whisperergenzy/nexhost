# NEXHOST

Universal Node.js Bot Hosting Platform.

## Current status

NEXHOST is currently in active development as a local-first, self-hosted bot hosting platform. The repository contains a working Express API, SQLite-backed persistence, bot lifecycle management, archive upload processing, user/session authentication, and a static web dashboard. The overall architecture is oriented around managing bot runtime behavior on a single host, rather than a multi-tenant production cloud deployment.

The project is best described as a functional MVP / early beta for bot hosting orchestration. Core features are in place and the application boots with startup recovery logic for stale bot instances, but production hardening, automated testing, distributed deployment support, and broader operational tooling are still in progress.

Repository composition:

- JavaScript: 75.3%
- CSS: 12.6%
- HTML: 12.1%

## What is included

The codebase currently includes:

- Express API server with security middleware and rate limiting
- User authentication and session handling
- Bot CRUD operations and deployment history
- Bot archive upload processing with validation
- Runtime management for starting, stopping, restarting, and monitoring bot processes
- Static web UI served from the `public/` directory
- SQLite database integration for persistent metadata
- Startup recovery routines to restore stale bot state after restarts

## Tech stack

- JavaScript / Node.js
- Express
- SQLite
- Helmet + Express rate limiting
- Multer for file uploads
- dotenv for environment configuration

## Project structure

```text
.
├── .env.example
├── .gitignore
├── database/
│   ├── check.js
│   └── db.js
├── public/
│   ├── css/
│   ├── js/
│   └── index.html
├── server/
│   ├── app.js
│   ├── index.js
│   ├── controllers/
│   ├── middleware/
│   ├── routes/
│   └── services/
├── package.json
├── package-lock.json
└── storage/
```

## Core features

### Authentication
The API includes a user auth flow for:

- `POST /api/auth/register`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`

### Bot management
Bot lifecycle operations are exposed through:

- `POST /api/bots/`
- `GET /api/bots/`
- `GET /api/bots/:id`
- `PATCH /api/bots/:id`
- `DELETE /api/bots/:id`

### Bot deployment and runtime
The platform includes process control and deployment features:

- `POST /api/bots/:id/upload`
- `POST /api/bots/:id/start`
- `POST /api/bots/:id/stop`
- `POST /api/bots/:id/restart`
- `GET /api/bots/:id/status`
- `GET /api/bots/:id/resources`
- `GET /api/bots/:id/deployments`
- `GET /api/bots/:id/logs`

### Health check

- `GET /api/health`

## Setup

1. Install dependencies:

```bash
npm install
```

2. Configure environment variables:

```bash
cp .env.example .env
```

Example configuration:

```env
PORT=3000
NODE_ENV=development
```

3. Start the server:

```bash
npm run dev
```

or:

```bash
npm start
```

## Runtime notes

- The application is configured to run on `127.0.0.1` on the selected port.
- The server initializes session cleanup and stale bot recovery on startup.
- The app is designed for local development and self-hosted workflow experimentation rather than a hardened multi-tenant cloud deployment.
- The current test script is still a placeholder and no dedicated automated test suite is configured yet.

## Repository status summary

This repository is active and operational as a self-hosted Node.js bot hosting prototype. It is suitable for local development, experimentation, and single-instance hosting workflows, but it is not yet a production-grade platform with full scale, resilience, and operational hardening.

## License

Package metadata declares the project license as `ISC`.
