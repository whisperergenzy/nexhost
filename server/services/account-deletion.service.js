const botLifecycleLock = require("../middleware/bot-lifecycle-lock");
const fs = require("node:fs/promises");
const path = require("node:path");
const storage = require("../../storage/paths");
const { query, withTransaction } = require("../../database/postgres");
const { auditAccountDeletion } = require("./account-deletion-audit.service");

async function removeServerSourceArchives(archivePaths) {
    if (!archivePaths.length) return;
    const sourceDirectory = path.resolve(storage.root, "server-sources");
    let directoryStat;
    try {
        directoryStat = await fs.lstat(sourceDirectory);
    } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
    }
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
        throw new Error("Unsafe server source storage directory detected.");
    }
    const realDirectory = await fs.realpath(sourceDirectory);
    if (realDirectory !== sourceDirectory) {
        throw new Error("Server source storage path validation failed.");
    }

    for (const archivePath of archivePaths) {
        if (typeof archivePath !== "string" || path.dirname(path.resolve(archivePath)) !== sourceDirectory) {
            throw new Error("Unsafe server source archive path detected.");
        }
        const resolved = path.resolve(archivePath);
        let stat;
        try {
            stat = await fs.lstat(resolved);
        } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
        }
        if (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(resolved) !== resolved) {
            throw new Error("Unsafe server source archive detected.");
        }
        await fs.unlink(resolved);
    }
}

function accountError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function createAccountDeletionService({
    verifyPassword,
    deleteBot,
    acquireBotLock = botLifecycleLock.acquire,
    database = { query, withTransaction },
    runDeletionAudit = auditAccountDeletion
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

            // Payment records reference users and orders with ON DELETE
            // RESTRICT so they survive for audit. Refuse before any hosted
            // resource is removed, rather than failing at the final DELETE
            // after bots have already been destroyed.
            const openPayment = await client.query(
                `SELECT 1 FROM payment_transactions t JOIN payment_orders o ON o.id = t.order_id
                 WHERE o.owner_id = $1 AND o.status = 'pending'
                   AND t.provider IN ('mtn_momo','orange_money') AND t.status IN ('pending','failed')
                   AND t.created_at > CURRENT_TIMESTAMP - INTERVAL '24 hours' LIMIT 1`,
                [userId]
            );
            if (openPayment.rowCount) {
                throw accountError(
                    "ACCOUNT_DELETE_PAYMENT_PENDING",
                    "A mobile money payment is still being processed. Try again in 24 hours."
                );
            }

            const billing = await client.query(
                `SELECT (
                    EXISTS (SELECT 1 FROM payment_receipts WHERE user_id = $1)
                    OR EXISTS (SELECT 1 FROM payment_refund_requests WHERE user_id = $1)
                    OR EXISTS (SELECT 1 FROM server_subscriptions WHERE user_id = $1)
                    OR EXISTS (
                        SELECT 1 FROM payment_reconciliation_events e
                        WHERE e.actor_id = $1
                           OR e.order_id IN (SELECT id FROM payment_orders WHERE owner_id = $1)
                    )
                ) AS has_billing_records`,
                [userId]
            );
            if (billing.rows[0]?.has_billing_records) {
                throw accountError(
                    "ACCOUNT_DELETE_BILLING_RECORDS",
                    "This account has payment records that must be retained for audit, so it cannot be deleted automatically. Contact NEXHOST Support to close it."
                );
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
            const sourceResult = await database.query(
                "SELECT source_archive_path FROM servers WHERE owner_id = $1 AND source_archive_path IS NOT NULL",
                [userId]
            );
            const sourceArchives = sourceResult.rows.map(row => row.source_archive_path);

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

            await removeServerSourceArchives(sourceArchives);

            const audit = await runDeletionAudit({
                userId,
                botIds: bots.map(bot => bot.id),
                sourceArchives,
                database
            });

            if (!audit.passed) {
                console.error("[ACCOUNT DELETE AUDIT FAILED]", audit.failures);
                throw accountError(
                    "ACCOUNT_DELETE_CLEANUP_FAILED",
                    "Account deletion was stopped because some hosted resources could not be verified as removed. Contact NEXHOST Support before retrying."
                );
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
