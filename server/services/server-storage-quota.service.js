const fs = require("node:fs");
const { query } = require("../../database/postgres");

const FREE_SERVER_STORAGE_BYTES = 1024 * 1024 * 1024;

async function getServerStorageLimitBytes(botId) {
    const result = await query(
        `SELECT p.included_storage_bytes
         FROM servers s
         JOIN server_subscriptions ss
           ON ss.server_id = s.id AND ss.user_id = s.owner_id
         JOIN server_products p ON p.id = ss.product_id
         WHERE s.bot_id = $1
           AND (
             (ss.status = 'active' AND
               (ss.current_period_end IS NULL OR ss.current_period_end > CURRENT_TIMESTAMP))
             OR
             (ss.status IN ('past_due', 'grace_period') AND ss.grace_period_end > CURRENT_TIMESTAMP)
           )
         ORDER BY ss.created_at DESC
         LIMIT 1`,
        [botId]
    );

    if (!result.rowCount) return FREE_SERVER_STORAGE_BYTES;
    const bytes = Number(result.rows[0].included_storage_bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
        throw new Error("The server storage entitlement is invalid.");
    }
    return bytes;
}

async function getDirectorySize(directory) {
    let total = 0;
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = require("node:path").join(directory, entry.name);
        const info = await fs.promises.lstat(fullPath);
        if (info.isSymbolicLink()) continue;
        if (info.isFile()) total += info.size;
        else if (info.isDirectory()) total += await getDirectorySize(fullPath);
        if (!Number.isSafeInteger(total)) {
            throw new Error("Server storage usage exceeds the supported accounting range.");
        }
    }
    return total;
}

async function assertProjectedStorage(botId, directory, addedBytes, replacedBytes = 0) {
    if (!Number.isSafeInteger(addedBytes) || addedBytes < 0 ||
        !Number.isSafeInteger(replacedBytes) || replacedBytes < 0) {
        throw new Error("Invalid storage usage calculation.");
    }

    const [usedBytes, limitBytes] = await Promise.all([
        getDirectorySize(directory),
        getServerStorageLimitBytes(botId)
    ]);
    const projectedBytes = Math.max(0, usedBytes - replacedBytes) + addedBytes;

    if (projectedBytes > limitBytes) {
        const error = new Error(
            `This server's storage allowance is ${(limitBytes / 1024 ** 3).toFixed(2)} GB. Free up storage before adding more files.`
        );
        error.code = "SERVER_STORAGE_LIMIT_EXCEEDED";
        error.limitBytes = limitBytes;
        error.usedBytes = usedBytes;
        throw error;
    }
    return { usedBytes, projectedBytes, limitBytes };
}

async function assertDirectoryWithinLimit(botId, directory) {
    const usedBytes = await getDirectorySize(directory);
    const limitBytes = await getServerStorageLimitBytes(botId);
    if (usedBytes > limitBytes) {
        const error = new Error(
            `Deployment exceeds this server's storage allowance of ${(limitBytes / 1024 ** 3).toFixed(2)} GB.`
        );
        error.code = "SERVER_STORAGE_LIMIT_EXCEEDED";
        error.limitBytes = limitBytes;
        error.usedBytes = usedBytes;
        throw error;
    }
    return { usedBytes, limitBytes };
}

module.exports = {
    FREE_SERVER_STORAGE_BYTES,
    getServerStorageLimitBytes,
    getDirectorySize,
    assertProjectedStorage,
    assertDirectoryWithinLimit
};
