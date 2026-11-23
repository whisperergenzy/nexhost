# Production infrastructure and configuration checklist

This guide prepares a host for NEXHOST's PostgreSQL deployment. It is not a deployment recipe that should be run blindly: production host, domain, secrets, and a persistent volume must be provisioned first. PostgreSQL cutover startup is intentionally gated in `database/postgres.js` until the data and storage transfer are verified.

## 1. Host prerequisites

Provision a Linux host with:
- Node.js matching the project's supported runtime and npm.
- Docker Engine and its Compose plugin (NEXHOST uses Docker to run bot workloads).
- PostgreSQL 16 or a managed PostgreSQL service with TLS.
- A persistent disk/volume mounted outside the checkout.
- A public domain and HTTPS reverse proxy (Caddy, nginx, or provider-managed ingress).

Keep PostgreSQL private: do not expose its port publicly. Restrict SSH and administrative access.

## 2. Persistent storage

Create a dedicated volume mount, for example `/var/lib/nexhost-data`, owned by the application service account and not inside the Git checkout. The application expects the configured storage root to contain these directories/files:
- `bots/`
- `snapshots/`
- `logs/`
- `.delete-quarantine/`
- `config-encryption.key` (preserve the existing key when migrating encrypted bot configuration)

Configure `NEXHOST_STORAGE_DIR` to the mounted root. Do not copy the example path literally if the provider uses another mount point. Backups must be stored separately from the application volume.

## 3. Environment variables

Copy `.env.example` to a private environment file or configure variables in the hosting platform's secret manager. Never commit the real values.

Required before a production launch:
- `NODE_ENV=production`
- `PORT` set to the internal application port (default 3000)
- `DATABASE_URL` set to the PostgreSQL connection string
- `DATABASE_SSL=true` when the PostgreSQL endpoint requires TLS (certificate validation remains enabled)
- `NEXHOST_STORAGE_DIR` set to the durable mounted volume
- `NEXHOST_CONFIG_ENCRYPTION_KEY` set to the existing original key, encoded as base64, if bot config encryption uses the external key
- `NEXHOST_PUBLIC_URL` set to the final HTTPS origin
- SMTP settings and OAuth client secrets set only if those features will be enabled

Use strong unique secrets for OAuth state and other application secrets. Do not place secret values in deployment logs or issue comments.

## 4. PostgreSQL

- Provision a dedicated database and least-privilege application role.
- Use a TLS-capable endpoint and keep `DATABASE_SSL=true` when required.
- Restrict inbound connections to the application host/network.
- Set up scheduled PostgreSQL backups with retention and off-host storage.
- Verify backup restore rehearsals into a separate empty database before cutover.

## 5. Reverse proxy and health check

Expose only the reverse proxy on public ports 80/443. Forward to the application port on loopback or a private network. Configure HTTPS and renewal, request-size limits appropriate for bot uploads, and forwarding headers carefully.

The app's current health endpoint is `GET /api/health`. It reports that the HTTP API is responding; it is not a PostgreSQL or cutover readiness check. Use `npm run db:postgres:readiness` separately for migration-readiness diagnostics.

## 6. Pre-deployment acceptance

Do not launch/cut over until all are confirmed on the actual host:
- [ ] Host/Node/Docker runtime installed and versioned.
- [ ] Durable volume mounted; directories and key copied with restrictive permissions.
- [ ] Production secrets loaded from secret manager/private file.
- [ ] PostgreSQL connectivity and TLS verified.
- [ ] DNS and HTTPS reverse proxy operational.
- [ ] Backup created and restore rehearsal verified.
- [ ] `npm run db:postgres:readiness` reports all required checks passed.
- [ ] PostgreSQL startup safety gate has been explicitly reviewed against verified data and storage transfer; do not bypass it prematurely.

## 7. Deployment/rollback boundary

Provisioning, DNS, firewall, secrets, and volume mounting require access to the actual hosting provider and target machine. This repository change documents the required configuration, but it does not claim those external resources have been created. Keep the SQLite source and verified backups intact until production cutover has passed smoke checks and rollback is documented.
