# Application server provisioning

NEXHOST now has an application-server provisioning layer alongside the existing bot API.

## Supported source and runtimes

- Public GitHub repository import (HTTPS GitHub repository URL and branch).
- ZIP source upload (25 MB upload limit; archive extraction retains the existing ZIP safety checks).
- Node.js and Python runtime selection.
- Application categories: bot, web, API, and other.

Python dependency installation uses `requirements.txt` when present. Node.js dependency installation uses `package.json` and a lockfile when available.

## Provisioning lifecycle

The authenticated `POST /api/servers` API creates an empty server workspace in PostgreSQL with status `awaiting_source`. It does not create a provisioning job, clone a repository, install dependencies, or start a runtime. A durable server-created email is queued independently and confirms workspace creation only. From the server dashboard, the owner can connect a GitHub repository (`POST /api/servers/:id/source/github`) or upload a ZIP (`POST /api/servers/:id/source`). Connecting a source creates a durable provisioning job. The background worker claims jobs with `FOR UPDATE SKIP LOCKED`, records installation events, retrieves or reads the source, creates a deployment snapshot, installs dependencies with the existing isolated Docker builder, starts the runtime container, verifies that it remains running, and only then marks the application ready and queues a separate deployment-ready email. The GitHub source route supports public repositories and private repositories when the owner supplies a fine-grained GitHub personal access token with read-only Contents access. The token is encrypted at rest using the NEXHOST configuration encryption key and is not returned by server APIs.

The worker recovers jobs left in a processing state by a terminated worker. Ready-email delivery is tracked separately and retried; email failure does not reverse a successful server start.

## API

- `GET /api/servers`
- `POST /api/servers`
- `GET /api/servers/:id`
- `GET /api/servers/:id/installation`
- `POST /api/servers/:id/source` (multipart field: `file`)
- `POST /api/servers/:id/start`
- `POST /api/servers/:id/stop`
- `POST /api/servers/:id/restart`

All routes require an authenticated session and scope records to the current account.

## Host requirements and current boundaries

Provisioning and runtime execution require a Linux host with Docker access, durable storage, and the configured PostgreSQL database. The worker deliberately fails a job rather than claiming success if Docker/runtime startup fails.

The current server runtime starts isolated processes. Public HTTP ingress, reverse-proxy routing, custom hostnames, TLS termination for individual web/API servers, and public port allocation are not implemented by this provisioning layer yet. Web/API categories can be installed and their process can start, but they must not be presented as publicly reachable until ingress is implemented.

The local Termux development environment is not a production Docker host. Use a suitable Linux deployment host for actual server installation. Do not configure production secrets in committed files.
