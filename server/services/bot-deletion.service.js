const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { db } = require("../../database/db");
const manager = require("./process-manager");

const STORAGE = path.resolve(__dirname, "../../storage");
const BOTS = path.join(STORAGE, "bots");
const SNAPSHOTS = path.join(STORAGE, "snapshots");
const LOGS = path.join(STORAGE, "logs");
const QUARANTINE = path.join(STORAGE, ".delete-quarantine");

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

    const bot = db.prepare(
        "SELECT id FROM bots WHERE id = ? AND owner_id = ?"
    ).get(botId, ownerId);

    if (!bot) throw new Error("Bot not found.");

    checkDirectory(STORAGE);
    checkDirectory(BOTS);
    checkDirectory(SNAPSHOTS, true);
    checkDirectory(LOGS, true);

    const targets = [
        { path: path.join(BOTS, botId), type: "directory", name: "bot" },
        { path: path.join(SNAPSHOTS, botId), type: "directory", name: "snapshots" },
        { path: path.join(LOGS, botId + ".log"), type: "file", name: "runtime.log" },
        { path: path.join(LOGS, botId + ".log.1"), type: "file", name: "runtime.log.1" }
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

        db.exec("BEGIN IMMEDIATE");

        try {
            const result = db.prepare(
                "DELETE FROM bots WHERE id = ? AND owner_id = ?"
            ).run(botId, ownerId);

            if (result.changes !== 1) {
                throw new Error("Bot record changed during deletion.");
            }

            db.exec("COMMIT");
            committed = true;
        } catch (error) {
            try {
                db.exec("ROLLBACK");
            } catch (rollbackError) {
                console.error("[DELETE ROLLBACK]", rollbackError.message);
            }
            throw error;
        }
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
        fs.rmSync(quarantine, { recursive: true, force: false });
        return { cleanupPending: false };
    } catch (error) {
        console.error("[DELETE CLEANUP PENDING]", quarantine, error.message);
        return { cleanupPending: true };
    }
}

module.exports = { deleteBot };
