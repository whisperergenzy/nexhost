const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const manager = require("./process-manager");

const storage = require("../../storage/paths");
const STORAGE = storage.root;
const BOTS = storage.bots;
const SNAPSHOTS = storage.snapshots;
const LOGS = storage.logs;
const QUARANTINE = storage.quarantine;
const DEPENDENCY_STATE = path.join(STORAGE, "dependency-state");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function conflict(message) {
    const error = new Error(message);
    error.code = "BOT_DELETE_CONFLICT";
    return error;
}

function checkDirectory(dir, optional = false) {
    let stat;

    try {
        stat = fs.lstatSync(dir);
    } catch (error) {
        if (optional && error.code === "ENOENT") return false;
        throw error;
    }

    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw conflict("Unsafe storage directory detected.");
    }

    if (fs.realpathSync(dir) !== dir) {
        throw conflict("Storage directory path validation failed.");
    }

    return true;
}

function checkTarget(file, type) {
    let stat;

    try {
        stat = fs.lstatSync(file);
    } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
    }

    if (
        stat.isSymbolicLink() ||
        (type === "directory" && !stat.isDirectory()) ||
        (type === "file" && !stat.isFile())
    ) {
        throw conflict("Unsafe bot storage item detected.");
    }

    return true;
}

function restore(moves) {
    const failures = [];

    for (const item of [...moves].reverse()) {
        try {
            if (!fs.existsSync(item.saved)) continue;
            if (fs.existsSync(item.original)) {
                throw new Error("Original path already exists.");
            }
            fs.renameSync(item.saved, item.original);
        } catch (error) {
            failures.push(error.message);
        }
    }

    return failures;
}

async function deleteBot(botId, ownerId) {
    if (typeof botId !== "string" || !UUID.test(botId)) {
        throw conflict("Invalid bot ID.");
    }

    const botResult = await query(
        "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
        [botId, ownerId]
    );
    const bot = botResult.rows[0] || null;

    if (!bot) throw new Error("Bot not found.");

    checkDirectory(STORAGE);
    checkDirectory(BOTS);
    checkDirectory(SNAPSHOTS, true);
    checkDirectory(LOGS, true);
    checkDirectory(DEPENDENCY_STATE, true);

    const targets = [
        { path: path.join(BOTS, botId), type: "directory", name: "bot" },
        { path: path.join(SNAPSHOTS, botId), type: "directory", name: "snapshots" },
        { path: path.join(LOGS, botId + ".log"), type: "file", name: "runtime.log" },
        { path: path.join(LOGS, botId + ".log.1"), type: "file", name: "runtime.log.1" },
        { path: path.join(DEPENDENCY_STATE, botId + ".json"), type: "file", name: "dependency-state.json" }
    ];

    for (const item of targets) {
        checkTarget(item.path, item.type);
    }

    // Stop must succeed before any bot data is moved.
    try {
        await manager.stopBot(botId, ownerId);
    } catch (error) {
        throw conflict("Bot shutdown failed. Deletion cancelled.");
    }

    checkDirectory(STORAGE);
    checkDirectory(BOTS);
    checkDirectory(SNAPSHOTS, true);
    checkDirectory(LOGS, true);
    checkDirectory(DEPENDENCY_STATE, true);

    if (!fs.existsSync(QUARANTINE)) {
        fs.mkdirSync(QUARANTINE, { mode: 0o700 });
    }

    checkDirectory(QUARANTINE);

    const quarantine = fs.mkdtempSync(
        path.join(QUARANTINE, botId + "-" + crypto.randomUUID() + "-")
    );

    const moves = [];
    let committed = false;

    try {
        for (const item of targets) {
            if (!checkTarget(item.path, item.type)) continue;

            const saved = path.join(quarantine, item.name);
            fs.renameSync(item.path, saved);
            moves.push({ original: item.path, saved });
        }

        await withTransaction(async client => {
            const result = await client.query(
                "DELETE FROM bots WHERE id = $1 AND owner_id = $2",
                [botId, ownerId]
            );

            if (result.rowCount !== 1) {
                throw new Error("Bot record changed during deletion.");
            }
        });
        committed = true;
    } catch (error) {
        if (!committed) {
            const failures = restore(moves);

            if (failures.length) {
                console.error("[DELETE RESTORE FAILED]", quarantine, failures);
                throw conflict("Deletion failed. Recovery data was preserved.");
            }

            try {
                fs.rmSync(quarantine, { recursive: true, force: false });
            } catch (cleanupError) {
                console.error("[DELETE TEMP CLEANUP]", cleanupError.message);
            }
        }

        throw error;
    }

    try {
        await require("./server-backup.service").purgeBackups(botId);
    } catch (error) {
        console.error("[DELETE BACKUP CLEANUP]", error.message);
    }

    try {
        fs.rmSync(quarantine, { recursive: true, force: false });
        return { cleanupPending: false };
    } catch (error) {
        console.error("[DELETE CLEANUP PENDING]", quarantine, error.message);
        return { cleanupPending: true };
    }
}

module.exports = { deleteBot };
