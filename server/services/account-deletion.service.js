const botLifecycleLock = require("../middleware/bot-lifecycle-lock");

function accountError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function createAccountDeletionService({ db, verifyPassword, deleteBot, acquireBotLock = botLifecycleLock.acquire }) {
    if (!db || typeof db.prepare !== "function" || typeof db.exec !== "function") {
        throw new TypeError("A synchronous SQLite database connection is required.");
    }
    if (
        typeof verifyPassword !== "function" ||
        typeof deleteBot !== "function" ||
        typeof acquireBotLock !== "function"
    ) {
        throw new TypeError("Password verification, bot deletion, and lifecycle locking functions are required.");
    }

    async function deleteAccount({ userId, currentPassword, confirmation }) {
        if (typeof userId !== "string" || !userId) {
            throw accountError("ACCOUNT_DELETE_NOT_FOUND", "Account not found.");
        }
        if (confirmation !== "DELETE") {
            throw accountError("ACCOUNT_DELETE_CONFIRMATION", 'Type DELETE exactly to confirm account deletion.');
        }
        if (
            typeof currentPassword !== "string" ||
            currentPassword.length === 0 ||
            currentPassword.length > 128
        ) {
            throw accountError("ACCOUNT_DELETE_PASSWORD", "Enter your current password to continue.");
        }

        const initialUser = db.prepare(
            "SELECT id, password_hash FROM users WHERE id = ?"
        ).get(userId);
        if (!initialUser) {
            throw accountError("ACCOUNT_DELETE_NOT_FOUND", "Account not found.");
        }

        const passwordMatches = await verifyPassword(
            currentPassword,
            initialUser.password_hash
        );
        if (!passwordMatches) {
            throw accountError("ACCOUNT_DELETE_PASSWORD", "Your current password is incorrect.");
        }

        db.exec("BEGIN IMMEDIATE");
        try {
            const user = db.prepare(
                "SELECT id, role, deletion_pending FROM users WHERE id = ?"
            ).get(userId);
            if (!user) {
                throw accountError("ACCOUNT_DELETE_NOT_FOUND", "Account not found.");
            }
            if (user.deletion_pending) {
                throw accountError("ACCOUNT_DELETE_PENDING", "Account deletion is already in progress.");
            }
            if (user.role === "admin") {
                const admins = db.prepare(
                    "SELECT COUNT(*) AS total FROM users WHERE role = 'admin'"
                ).get().total;
                if (admins <= 1) {
                    throw accountError(
                        "ACCOUNT_DELETE_LAST_ADMIN",
                        "The last administrator account cannot be deleted. Transfer administrator access first."
                    );
                }
            }

            const marked = db.prepare(
                "UPDATE users SET deletion_pending = 1 WHERE id = ? AND deletion_pending = 0"
            ).run(userId);
            if (marked.changes !== 1) {
                throw accountError("ACCOUNT_DELETE_PENDING", "Account deletion is already in progress.");
            }
            db.exec("COMMIT");
        } catch (error) {
            try { db.exec("ROLLBACK"); } catch {}
            throw error;
        }

        let cleanupPending = false;
        let deletedBots = 0;
        const releaseBotLocks = [];
        const releaseAllBotLocks = () => {
            for (const release of releaseBotLocks.reverse()) {
                try { release(); } catch {}
            }
        };

        try {
            const bots = db.prepare(
                "SELECT id FROM bots WHERE owner_id = ? ORDER BY created_at, id"
            ).all(userId);
            deletedBots = bots.length;

            // Reserve every bot lifecycle lock before stopping or deleting any
            // bot. An in-flight start/upload/stop must finish before deletion.
            for (const bot of bots) {
                const release = acquireBotLock(bot.id);
                if (!release) {
                    throw accountError(
                        "ACCOUNT_DELETE_BOT_BUSY",
                        "One of your bots is currently being changed. Wait for that operation to finish, then try again."
                    );
                }
                releaseBotLocks.push(release);
            }

            for (const bot of bots) {
                const result = await deleteBot(bot.id, userId);
                if (result && result.cleanupPending) cleanupPending = true;
            }
        } catch (error) {
            releaseAllBotLocks();
            try {
                db.prepare(
                    "UPDATE users SET deletion_pending = 0 WHERE id = ?"
                ).run(userId);
            } catch (unlockError) {
                console.error("[ACCOUNT DELETE UNLOCK]", unlockError.message);
            }
            if (error.code === "ACCOUNT_DELETE_BOT_BUSY") throw error;
            throw accountError(
                "ACCOUNT_DELETE_CLEANUP_FAILED",
                "The account was not deleted because a hosted bot could not be safely stopped or removed. Any bots already removed stay deleted. Resolve the cleanup issue and try again."
            );
        }

        db.exec("BEGIN IMMEDIATE");
        try {
            const user = db.prepare(
                "SELECT id, role, deletion_pending FROM users WHERE id = ?"
            ).get(userId);
            if (!user || !user.deletion_pending) {
                throw accountError("ACCOUNT_DELETE_STATE", "Account deletion could not be completed safely.");
            }
            if (user.role === "admin") {
                const admins = db.prepare(
                    "SELECT COUNT(*) AS total FROM users WHERE role = 'admin'"
                ).get().total;
                if (admins <= 1) {
                    throw accountError(
                        "ACCOUNT_DELETE_LAST_ADMIN",
                        "The last administrator account cannot be deleted. Transfer administrator access first."
                    );
                }
            }

            const deleted = db.prepare(
                "DELETE FROM users WHERE id = ? AND deletion_pending = 1"
            ).run(userId);
            if (deleted.changes !== 1) {
                throw accountError("ACCOUNT_DELETE_STATE", "Account deletion could not be completed safely.");
            }
            db.exec("COMMIT");
        } catch (error) {
            try { db.exec("ROLLBACK"); } catch {}
            try {
                db.prepare(
                    "UPDATE users SET deletion_pending = 0 WHERE id = ?"
                ).run(userId);
            } catch (unlockError) {
                console.error("[ACCOUNT DELETE UNLOCK]", unlockError.message);
            }
            releaseAllBotLocks();
            throw error;
        }

        releaseAllBotLocks();
        return { deletedBots, cleanupPending };
    }

    return { deleteAccount };
}

async function deleteAccount(options) {
    const { db } = require("../../database/db");
    const { verifyPassword } = require("./auth.service");
    const botDeletionService = require("./bot-deletion.service");
    const service = createAccountDeletionService({
        db,
        verifyPassword,
        deleteBot: botDeletionService.deleteBot,
        acquireBotLock: botLifecycleLock.acquire
    });
    return service.deleteAccount(options);
}

module.exports = { createAccountDeletionService, deleteAccount };
