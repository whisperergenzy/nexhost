# PostgreSQL cutover and durable storage

## Current safety status

PostgreSQL migrations and the guarded SQLite import utility are present on
`feature/postgresql-migration`. Application startup is intentionally blocked.
Do not set `DATABASE_URL` on the live service or deploy this branch as the
production application until the remaining conversion and cutover checks pass.

The import utility does not copy bot source files, deployment ZIP snapshots,
runtime logs, or encryption keys. Those are separate storage assets.

## Required production infrastructure

NEXHOST's Docker runtime requires all of the following:

- A PostgreSQL database with a private connection URL.
- A Linux host running the NEXHOST application.
- Docker Engine available to the application process, with permission to use it.
- A durable filesystem volume mounted on that same host and visible to the
  Docker daemon. The bot runtime bind-mounts bot directories into isolated
  containers.
- Enough volume capacity for bot source, snapshots, logs, and deletion
  quarantine data.

A Render persistent disk is one possible filesystem option on a plan that
supports it. A free ephemeral filesystem is not sufficient. A persistent disk
does not itself provide Docker Engine access; verify Docker availability and
permissions independently before choosing the host.

Object storage by itself is not a drop-in replacement for the bot directory:
the current runtime requires a real host path that Docker can bind-mount.
A future object-storage adapter would need a local durable cache/synchronization
design and is not implemented here.

## Storage layout

Set `NEXHOST_STORAGE_DIR` to the mounted persistent volume directory, for
example `/var/data/nexhost`. NEXHOST resolves these paths beneath that root:

- `bots/` — extracted customer bot source, mounted read-only into Docker.
- `snapshots/` — deployment ZIP archives used by rollback.
- `logs/` — runtime logs.
- `.delete-quarantine/` — temporary recovery data during bot deletion.
- `config-encryption.key` — the existing 32-byte AES-256-GCM key.
- `nexhost.sqlite` — the legacy SQLite database, if it is stored in this root.

Keep the same storage root mounted at the same path after every restart and
deploy. Do not store it inside the application checkout or a temporary
container filesystem.

## Preserve existing data before cutover

1. Stop the application and all bot containers so files and database rows are
   not changing during the copy.
2. Take a separate backup of the SQLite database and the complete storage
   directory. Keep the original backup unchanged until the new deployment has
   been verified.
3. Provision and mount the durable volume. Copy the complete existing storage
   contents into it, preserving file names, permissions, and directory layout.
   Do not copy only `bots/`: snapshots, logs, quarantine recovery data, and
   the encryption key also matter.
4. Set `NEXHOST_STORAGE_DIR` to the mounted path. If the SQLite database is
   still at its old location, set `NEXHOST_SQLITE_PATH` to that exact old
   database path for the import command.
5. If encrypted bot environment variables exist, set
   `NEXHOST_CONFIG_ENCRYPTION_KEY` to the base64 encoding of the original
   32-byte key. The import preflight verifies that it matches the copied key
   file. Never generate a replacement key for existing ciphertext.
6. Configure `DATABASE_URL` privately in the host's environment. Do not put
   credentials in Git, issue comments, or chat.
7. Run `npm run db:migrate:sqlite` first. This is a dry run and prints row
   counts and a source fingerprint. It does not import data.
8. Review the counts and confirm that bot source folders and deployment
   snapshots are already present on the durable volume. Then, during a
   maintenance window, run the command with `--apply`,
   `--confirm-fingerprint=<exact-fingerprint-from-dry-run>`, and
   `--storage-backup-verified` when bot records exist.
9. Confirm the import's table counts and keep the SQLite backup. Never delete
   the original SQLite file as part of this procedure.

The migration command must run on the host that can read the source SQLite
file and the durable storage volume. Do not run it from a separate Termux
checkout unless that checkout has an exact, verified copy of the source
database and storage assets.

## Still required before enabling application startup

- Complete conversion of all remaining SQLite service/runtime operations.
- Review migration SQL against the complete production SQLite schema.
- Validate the import using a representative backup, including foreign keys,
  row counts, encrypted configuration, timestamps, and OAuth/support records.
- Test PostgreSQL transaction and concurrency behavior.
- Verify Docker Engine availability, network isolation, bind mounts, quotas,
  restart recovery, rollback, and bot deletion on the chosen host.
- Complete a rollback plan that can restore the original application, SQLite
  database, and storage backup without data loss.

Until those checks are complete, keep the PostgreSQL startup safety gate in
place and do not point the live service at the new database.
