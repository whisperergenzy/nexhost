function readLimit(name, fallback) {
    const value = Number(process.env[name] || fallback);

    if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) {
        throw new Error(`${name} must be a positive integer no greater than 1000000.`);
    }

    return value;
}

function createResourceQuotaService(db) {
    if (!db || typeof db.exec !== "function" || typeof db.prepare !== "function") {
        throw new TypeError("A synchronous SQLite database connection is required.");
    }

    function getLimits() {
        return {
            botsPerAccount: readLimit("NEXHOST_MAX_BOTS_PER_ACCOUNT", 5),
            runningPerAccount: readLimit("NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT", 3),
            runningPlatform: readLimit("NEXHOST_MAX_RUNNING_BOTS_PLATFORM", 100)
        };
    }

    function quotaError(code, message) {
        const error = new Error(message);
        error.code = code;
        return error;
    }

    function assertAccountActive(ownerId) {
        const columns = db.prepare("PRAGMA table_info(users)").all();
        if (!columns.some(column => column.name === "deletion_pending")) return;
        const account = db.prepare(
            "SELECT deletion_pending FROM users WHERE id = ?"
        ).get(ownerId);
        if (!account || account.deletion_pending) {
            throw quotaError(
                "ACCOUNT_DELETION_PENDING",
                "This account is being deleted and cannot start or create bots."
            );
        }
    }

    function createBotRecord({ id, ownerId, name, runtime, entryFile }) {
        const limits = getLimits();

        db.exec("BEGIN IMMEDIATE");

        try {
            assertAccountActive(ownerId);

            const count = db.prepare(
                "SELECT COUNT(*) AS total FROM bots WHERE owner_id = ?"
            ).get(ownerId).total;

            if (count >= limits.botsPerAccount) {
                throw quotaError(
                    "BOT_ACCOUNT_LIMIT",
                    `Your account can create up to ${limits.botsPerAccount} bots.`
                );
            }

            db.prepare(`
                INSERT INTO bots (id, owner_id, name, runtime, entry_file)
                VALUES (?, ?, ?, ?, ?)
            `).run(id, ownerId, name, runtime, entryFile);

            db.exec("COMMIT");
        } catch (error) {
            try {
                db.exec("ROLLBACK");
            } catch {}
            throw error;
        }
    }

    function reserveBotStart(botId, ownerId) {
        const limits = getLimits();

        db.exec("BEGIN IMMEDIATE");

        try {
            assertAccountActive(ownerId);

            const bot = db.prepare(
                "SELECT id FROM bots WHERE id = ? AND owner_id = ?"
            ).get(botId, ownerId);

            if (!bot) {
                throw new Error("Bot not found.");
            }

            const existing = db.prepare(
                "SELECT state FROM bot_runtime_reservations WHERE bot_id = ?"
            ).get(botId);

            if (existing) {
                throw quotaError(
                    "BOT_ALREADY_RESERVED",
                    "Bot is already starting or running."
                );
            }

            const accountCount = db.prepare(
                "SELECT COUNT(*) AS total FROM bot_runtime_reservations WHERE owner_id = ?"
            ).get(ownerId).total;

            if (accountCount >= limits.runningPerAccount) {
                throw quotaError(
                    "BOT_RUNNING_ACCOUNT_LIMIT",
                    `Your account can run up to ${limits.runningPerAccount} bots at once.`
                );
            }

            const platformCount = db.prepare(
                "SELECT COUNT(*) AS total FROM bot_runtime_reservations"
            ).get().total;

            if (platformCount >= limits.runningPlatform) {
                throw quotaError(
                    "BOT_RUNNING_PLATFORM_LIMIT",
                    "The platform has reached its running-bot capacity. Please try again later."
                );
            }

            db.prepare(`
                INSERT INTO bot_runtime_reservations (bot_id, owner_id, state)
                VALUES (?, ?, 'starting')
            `).run(botId, ownerId);

            db.exec("COMMIT");
        } catch (error) {
            try {
                db.exec("ROLLBACK");
            } catch {}
            throw error;
        }
    }

    function markBotRunning(botId) {
        db.prepare(`
            UPDATE bot_runtime_reservations
            SET state = 'running'
            WHERE bot_id = ?
        `).run(botId);
    }

    function releaseBotReservation(botId) {
        db.prepare(
            "DELETE FROM bot_runtime_reservations WHERE bot_id = ?"
        ).run(botId);
    }

    function reconcileBotReservations() {
        db.exec("BEGIN IMMEDIATE");

        try {
            db.exec(`
                DELETE FROM bot_runtime_reservations
                WHERE bot_id NOT IN (
                    SELECT id FROM bots WHERE status = 'running'
                )
            `);

            db.exec(`
                UPDATE bot_runtime_reservations
                SET state = 'running'
                WHERE bot_id IN (
                    SELECT id FROM bots WHERE status = 'running'
                )
            `);

            db.exec(`
                INSERT OR IGNORE INTO bot_runtime_reservations (bot_id, owner_id, state)
                SELECT id, owner_id, 'running'
                FROM bots
                WHERE status = 'running'
            `);

            db.exec("COMMIT");
        } catch (error) {
            try {
                db.exec("ROLLBACK");
            } catch {}
            throw error;
        }
    }

    return {
        getLimits,
        createBotRecord,
        reserveBotStart,
        markBotRunning,
        releaseBotReservation,
        reconcileBotReservations
    };
}

let defaultService;

function getDefaultService() {
    if (!defaultService) {
        const { db } = require("../../database/db");
        defaultService = createResourceQuotaService(db);
    }

    return defaultService;
}

module.exports = {
    createResourceQuotaService,
    getLimits: (...args) => getDefaultService().getLimits(...args),
    createBotRecord: (...args) => getDefaultService().createBotRecord(...args),
    reserveBotStart: (...args) => getDefaultService().reserveBotStart(...args),
    markBotRunning: (...args) => getDefaultService().markBotRunning(...args),
    releaseBotReservation: (...args) => getDefaultService().releaseBotReservation(...args),
    reconcileBotReservations: (...args) => getDefaultService().reconcileBotReservations(...args)
};
