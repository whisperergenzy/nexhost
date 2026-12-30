const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { query, withTransaction } = require("../../database/postgres");
const storage = require("../../storage/paths");
const manager = require("./process-manager");

const BACKUP_ROOT = path.join(storage.root, "backups");
const KEEP_BACKUPS = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXCLUDES = ["node_modules", "__pycache__", ".venv"];

function backupError(statusCode, code, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    return error;
}

// The backup store is local disk for now. Everything that touches the file
// system goes through these helpers so an off-server store (an S3 bucket) can
// replace them without changing the rest of the service.
const store = {
    dir(serverId) {
        if (!UUID.test(serverId)) throw backupError(400, "INVALID_SERVER", "Invalid server ID.");
        return path.join(BACKUP_ROOT, serverId);
    },
    file(serverId, fileName) {
        if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(fileName)) throw backupError(400, "INVALID_BACKUP", "Invalid backup file.");
        return path.join(this.dir(serverId), fileName);
    },
    async remove(serverId, fileName) {
        await fs.promises.rm(this.file(serverId, fileName), { force: true });
    },
    async removeAll(serverId) {
        await fs.promises.rm(this.dir(serverId), { recursive: true, force: true });
    }
};

function run(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "", stderr = "";
        child.stdout.on("data", chunk => { if (stdout.length < 1e6) stdout += chunk; });
        child.stderr.on("data", chunk => { if (stderr.length < 4000) stderr += chunk; });
        child.on("error", reject);
        child.on("close", code => code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `${command} exited with ${code}`)));
    });
}

function serverDir(serverId) {
    if (!UUID.test(serverId)) throw backupError(400, "INVALID_SERVER", "Invalid server ID.");
    return path.join(storage.bots, serverId);
}

async function loadServer(serverId, ownerId) {
    const result = await query(
        `SELECT s.id, s.name, ss.status AS subscription_status, ss.current_period_end, ss.grace_period_end
         FROM servers s
         LEFT JOIN server_subscriptions ss ON ss.server_id = s.id AND ss.user_id = s.owner_id
         WHERE s.id = $1 AND s.owner_id = $2`,
        [serverId, ownerId]
    );
    if (!result.rowCount) throw backupError(404, "SERVER_NOT_FOUND", "Server not found.");
    return result.rows[0];
}

function isPaid(row) {
    const now = Date.now();
    if (row.subscription_status === "active") {
        return !row.current_period_end || new Date(row.current_period_end).getTime() > now;
    }
    if (["past_due", "grace_period"].includes(row.subscription_status)) {
        return Boolean(row.grace_period_end) && new Date(row.grace_period_end).getTime() > now;
    }
    return false;
}

async function listBackups(serverId, ownerId) {
    const server = await loadServer(serverId, ownerId);
    const rows = await query(
        `SELECT id, kind, size_bytes, created_at FROM server_backups
         WHERE server_id = $1 AND owner_id = $2 ORDER BY created_at DESC, id`,
        [serverId, ownerId]
    );
    return { paid: isPaid(server), keep: KEEP_BACKUPS, backups: rows.rows };
}

async function pruneOld(serverId) {
    const old = await query(
        `SELECT id, file_name FROM server_backups WHERE server_id = $1
         ORDER BY created_at DESC, id OFFSET $2`,
        [serverId, KEEP_BACKUPS]
    );
    for (const row of old.rows) {
        await store.remove(serverId, row.file_name);
        await query("DELETE FROM server_backups WHERE id = $1", [row.id]);
    }
}

async function createBackup(serverId, ownerId, kind = "manual") {
    if (!["manual", "automatic"].includes(kind)) throw backupError(400, "INVALID_KIND", "Invalid backup type.");
    const server = await loadServer(serverId, ownerId);
    if (!isPaid(server)) {
        throw backupError(402, "BACKUPS_PAID_ONLY", "Backups are included with paid servers. Upgrade this server to use them.");
    }
    const source = serverDir(serverId);
    let info;
    try { info = await fs.promises.lstat(source); } catch { info = null; }
    if (!info || !info.isDirectory() || info.isSymbolicLink()) {
        throw backupError(409, "NOTHING_TO_BACK_UP", "This server has no files to back up yet.");
    }
    const id = crypto.randomUUID();
    const fileName = `${new Date().toISOString().replace(/[:.]/g, "-")}-${kind}-${id.slice(0, 8)}.tar.gz`;
    const dir = store.dir(serverId);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const target = store.file(serverId, fileName);
    try {
        await run("tar", [
            "-czf", target,
            ...EXCLUDES.flatMap(name => ["--exclude", name]),
            "-C", source, "."
        ]);
        const stat = await fs.promises.stat(target);
        await query(
            `INSERT INTO server_backups (id, server_id, owner_id, kind, file_name, size_bytes)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [id, serverId, ownerId, kind, fileName, stat.size]
        );
        await pruneOld(serverId);
        return { id, kind, size_bytes: stat.size };
    } catch (error) {
        await fs.promises.rm(target, { force: true });
        throw error;
    }
}

async function getBackupFile(serverId, ownerId, backupId) {
    await loadServer(serverId, ownerId);
    const result = await query(
        "SELECT file_name, created_at FROM server_backups WHERE id = $1 AND server_id = $2 AND owner_id = $3",
        [backupId, serverId, ownerId]
    );
    if (!result.rowCount) throw backupError(404, "BACKUP_NOT_FOUND", "Backup not found.");
    const filePath = store.file(serverId, result.rows[0].file_name);
    await fs.promises.access(filePath);
    return { filePath, downloadName: `${serverId.slice(0, 8)}-${result.rows[0].file_name}` };
}

async function deleteBackup(serverId, ownerId, backupId) {
    await loadServer(serverId, ownerId);
    const result = await query(
        "DELETE FROM server_backups WHERE id = $1 AND server_id = $2 AND owner_id = $3 RETURNING file_name",
        [backupId, serverId, ownerId]
    );
    if (!result.rowCount) throw backupError(404, "BACKUP_NOT_FOUND", "Backup not found.");
    await store.remove(serverId, result.rows[0].file_name);
}

function unsafeEntry(entry) {
    const clean = entry.replace(/^\.\//, "");
    return path.isAbsolute(entry) || clean.split("/").includes("..");
}

async function restoreBackup(serverId, ownerId, backupId) {
    const server = await loadServer(serverId, ownerId);
    if (!isPaid(server)) throw backupError(402, "BACKUPS_PAID_ONLY", "Renew this server before restoring a backup.");
    const { filePath } = await getBackupFile(serverId, ownerId, backupId);
    const status = await query("SELECT status FROM bots WHERE id = $1 AND owner_id = $2", [serverId, ownerId]);
    if (status.rows[0]?.status !== "stopped") {
        throw backupError(409, "SERVER_RUNNING", "Stop the server before restoring a backup.");
    }
    // Look inside before extracting anything: only plain relative paths.
    const listing = (await run("tar", ["-tzf", filePath])).split("\n").filter(Boolean);
    if (listing.some(unsafeEntry)) throw backupError(422, "UNSAFE_BACKUP", "This backup contains unsafe paths and was not restored.");

    const target = serverDir(serverId);
    const staging = `${target}.restore-${crypto.randomUUID().slice(0, 8)}`;
    const previous = `${target}.before-restore-${crypto.randomUUID().slice(0, 8)}`;
    await fs.promises.mkdir(staging, { mode: 0o700 });
    try {
        await run("tar", ["-xzf", filePath, "--no-same-owner", "--no-same-permissions", "-C", staging]);
        // Keep dependencies: they are excluded from backups, so carry them over.
        for (const name of EXCLUDES) {
            const old = path.join(target, name);
            if (fs.existsSync(old) && !fs.existsSync(path.join(staging, name))) {
                await fs.promises.rename(old, path.join(staging, name));
            }
        }
        await fs.promises.rename(target, previous).catch(error => { if (error.code !== "ENOENT") throw error; });
        try {
            await fs.promises.rename(staging, target);
        } catch (error) {
            await fs.promises.rename(previous, target).catch(() => {});
            throw error;
        }
        await fs.promises.rm(previous, { recursive: true, force: true });
    } catch (error) {
        await fs.promises.rm(staging, { recursive: true, force: true });
        throw error;
    }
    return { restored: true };
}

// Called by the lifecycle worker. One automatic backup per paid server per day.
async function runAutomaticBackups({ limit = 5 } = {}) {
    const due = await query(
        `SELECT s.id AS server_id, s.owner_id
         FROM servers s
         JOIN server_subscriptions ss ON ss.server_id = s.id AND ss.user_id = s.owner_id
         WHERE ss.status = 'active' AND (ss.current_period_end IS NULL OR ss.current_period_end > CURRENT_TIMESTAMP)
           AND NOT EXISTS (
               SELECT 1 FROM server_backups b
               WHERE b.server_id = s.id AND b.kind = 'automatic'
                 AND b.created_at > CURRENT_TIMESTAMP - INTERVAL '23 hours')
         ORDER BY s.created_at LIMIT $1`,
        [limit]
    );
    let made = 0;
    for (const row of due.rows) {
        try {
            await createBackup(row.server_id, row.owner_id, "automatic");
            made += 1;
        } catch (error) {
            if (error.code !== "NOTHING_TO_BACK_UP") {
                console.error("[BACKUP] Automatic backup failed:", error.code || error.message);
            }
        }
    }
    return made;
}

async function purgeBackups(serverId) {
    await query("DELETE FROM server_backups WHERE server_id = $1", [serverId]);
    await store.removeAll(serverId);
}

module.exports = {
    purgeBackups,
    KEEP_BACKUPS, store, listBackups, createBackup, getBackupFile, deleteBackup,
    restoreBackup, runAutomaticBackups, isPaid
};
