const botLifecycleLock = require("../middleware/bot-lifecycle-lock");
const { query, withTransaction } = require("../../database/postgres");

function accountError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function createAccountDeletionService({
    verifyPassword,
    deleteBot,
    acquireBotLock = botLifecycleLock.acquire,
    database = { query, withTransaction }
}) {
    if (
        typeof verifyPassword !== "function" ||
        typeof deleteBot !== "function" ||
        typeof acquireBotLock !== "function" ||
        !database ||
        typeof database.query !== "function" ||
        typeof database.withTransaction !== "function"
    ) {
        throw new TypeError("Password verification, bot deletion, lifecycle locking, and PostgreSQL functions are required.");
    }

    async function clearDeletionPending(userId) {
        await database.query(
            "UPDATE users SET deletion_pending = 0 WHERE id = $1",
            [userId]
        );
    }

    async function deleteAccount({ userId, currentPassword, confirmation, skipPasswordVerification = false }) {
        if (typeof userId !== "string" || !userId) {
            throw accountError("ACCOUNT_DELETE_NOT_FOUND", "Account not found.");
        }
        if (confirmation !== "DELETE") {
            throw accountError("ACCOUNT_DELETE_CONFIRMATION", 'Type DELETE exactly to confirm account deletion.');
        }
        if (!skipPasswordVerification && (
            typeof currentPassword !== "string" ||
            currentPassword.length === 0 ||
            currentPassword.length > 128
        )) {
            throw accountError("ACCOUNT_DELETE_PASSWORD", "Enter your current password to continue.");
        }

        const initialResult = await database.query(
            "SELECT id, password_hash FROM users WHERE id = $1",
            [userId]
        );
        const initialUser = initialResult.rows[0];

        if (!initialUser) {
            throw accountError("ACCOUNT_DELETE_NOT_FOUND", "Account not found.");
        }

        if (!skipPasswordVerification) {
            const passwordMatches = await verifyPassword(
                currentPassword,
                initialUser.password_hash
            );
            if (!passwordMatches) {
                throw accountError("ACCOUNT_DELETE_PASSWORD", "Your current password is incorrect.");
            }
        }

        await database.withTransaction(async client => {
            // Serialize administrator deletions so two admins cannot both
            // observe themselves as the last remaining administrator.
            await client.query("SELECT pg_advisory_xact_lock(721, 2)");

            const result = await client.query(
                "SELECT id, role, deletion_pending FROM users WHERE id = $1 FOR UPDATE",
                [userId]
            );
            const user = result.rows[0];

            if (!user) {
                throw accountError("ACCOUNT_DELETE_NOT_FOUND", "Account not found.");
            }
            if (user.deletion_pending) {
                throw accountError("ACCOUNT_DELETE_PENDING", "Account deletion is already in progress.");
            }

            if (user.role === "admin") {
                const admins = await client.query(
                    "SELECT COUNT(*)::integer AS total FROM users WHERE role = 'admin'"
                );
                if (admins.rows[0].total <= 1) {
                    throw accountError(
                        "ACCOUNT_DELETE_LAST_ADMIN",
                        "The last administrator account cannot be deleted. Transfer administrator access first."
                    );
                }
            }

            const marked = await client.query(
                `UPDATE users
                 SET deletion_pending = 1
                 WHERE id = $1 AND deletion_pending = 0
                 RETURNING id`,
                [userId]
            );

            if (!marked.rows[0]) {
                throw accountError("ACCOUNT_DELETE_PENDING", "Account deletion is already in progress.");
            }
        });

        let cleanupPending = false;
        let deletedBots = 0;
        const releaseBotLocks = [];
        const releaseAllBotLocks = () => {
            for (const release of releaseBotLocks.reverse()) {
                try { release(); } catch {}
            }
        };

        try {
            const botResult = await database.query(
                "SELECT id FROM bots WHERE owner_id = $1 ORDER BY created_at, id",
                [userId]
            );
            const bots = botResult.rows;
            deletedBots = bots.length;

            // Reserve every lifecycle lock before stopping or deleting any bot.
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
                await clearDeletionPending(userId);
            } catch (unlockError) {
                console.error("[ACCOUNT DELETE UNLOCK]", unlockError.message);
            }

            if (error.code === "ACCOUNT_DELETE_BOT_BUSY") throw error;
            throw accountError(
                "ACCOUNT_DELETE_CLEANUP_FAILED",
                "The account was not deleted because a hosted bot could not be safely stopped or removed. Any bots already removed stay deleted. Resolve the cleanup issue and try again."
            );
        }

        try {
            await database.withTransaction(async client => {
                await client.query("SELECT pg_advisory_xact_lock(721, 2)");

                const result = await client.query(
                    "SELECT id, role, deletion_pending FROM users WHERE id = $1 FOR UPDATE",
                    [userId]
                );
                const user = result.rows[0];

                if (!user || !user.deletion_pending) {
                    throw accountError("ACCOUNT_DELETE_STATE", "Account deletion could not be completed safely.");
                }

                if (user.role === "admin") {
                    const admins = await client.query(
                        "SELECT COUNT(*)::integer AS total FROM users WHERE role = 'admin'"
                    );
                    if (admins.rows[0].total <= 1) {
                        throw accountError(
                            "ACCOUNT_DELETE_LAST_ADMIN",
                            "The last administrator account cannot be deleted. Transfer administrator access first."
                        );
                    }
                }

                const deleted = await client.query(
                    "DELETE FROM users WHERE id = $1 AND deletion_pending = 1 RETURNING id",
                    [userId]
                );

                if (!deleted.rows[0]) {
                    throw accountError("ACCOUNT_DELETE_STATE", "Account deletion could not be completed safely.");
                }
            });
        } catch (error) {
            try {
                await clearDeletionPending(userId);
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
    const { verifyPassword } = require("./auth.service");
    const botDeletionService = require("./bot-deletion.service");
    const service = createAccountDeletionService({
        verifyPassword,
        deleteBot: botDeletionService.deleteBot,
        acquireBotLock: botLifecycleLock.acquire
    });
    return service.deleteAccount(options);
}

module.exports = { createAccountDeletionService, deleteAccount };
