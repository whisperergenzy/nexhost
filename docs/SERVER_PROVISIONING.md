# Application server provisioning

NEXHOST now has an application-server provisioning layer alongside the existing bot API.

## Supported source and runtimes

- Public GitHub repository import (HTTPS GitHub repository URL and branch).
- ZIP source upload (25 MB upload limit; archive extraction retains the existing ZIP safety checks).
- Node.js and Python runtime selection.
- Application categories: bot, web, API, and other.

Python dependency installation uses `requirements.txt` when present. Node.js dependency installation uses `package.json` and a lockfile when available.

## Provisioning lifecycle

The authenticated `POST /api/servers` API creates a server record and queues a durable `server_install` job. The dashboard shows a server-installation progress bar while the worker prepares the isolated persistent workspace and verifies that its storage is writable. Only after this operation completes does the server move to `awaiting_source` and queue the server-installation confirmation email. No repository is cloned and no application is started during server installation.

From the dashboard, the owner can connect a GitHub repository (`POST /api/servers/:id/source/github`) or upload a ZIP (`POST /api/servers/:id/source`). These actions queue separate `source_import` jobs with their own progress events. Source import downloads/extracts files and creates a deployment snapshot, but does not install dependencies or start the application. Common entry files are detected when possible. A successful import leaves the server in `stopped` state. The owner must explicitly press **Start** in the dashboard; only then does NEXHOST install dependencies using the isolated Docker builder and start the runtime container. Import failures are shown with the actual error reason and can be retried manually. The GitHub source route supports public repositories and private repositories when the owner supplies a fine-grained GitHub personal access token with read-only Contents access. The token is encrypted at rest using the NEXHOST configuration encryption key and is not returned by server APIs.

The worker recovers jobs left in a processing state by a terminated worker. Server-installation email delivery is tracked separately and retried; email failure does not reverse a successfully prepared workspace.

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

Server workspace preparation and source import require durable storage and the configured PostgreSQL database. Docker access on a Linux host is required when the owner presses Start to install dependencies and run the application. The source-import worker does not attempt Docker/runtime startup. A failed import records the underlying error and can be retried from the dashboard.

The current server runtime starts isolated processes. Public HTTP ingress, reverse-proxy routing, custom hostnames, TLS termination for individual web/API servers, and public port allocation are not implemented by this provisioning layer yet. Web/API categories can be installed and their process can start, but they must not be presented as publicly reachable until ingress is implemented.

Termux can be used to develop the dashboard, prepare server workspaces, and import source files. It is not a production Docker host; application startup requires a suitable Linux host with Docker. Do not configure production secrets in committed files.
