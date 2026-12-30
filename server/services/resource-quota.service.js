function readLimit(name, fallback) {
    const value = Number(process.env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) {
        throw new Error(`${name} must be a positive integer no greater than 1000000.`);
    }
    return value;
}

function getLimits() {
    return {
        botsPerAccount: readLimit("NEXHOST_MAX_BOTS_PER_ACCOUNT", 2),
        runningPerAccount: readLimit("NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT", 2),
        runningPlatform: readLimit("NEXHOST_MAX_RUNNING_BOTS_PLATFORM", 100)
    };
}

function quotaError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function resolveEntitlementLimits(entitlement, fallbackLimits) {
    if (!entitlement) return { ...fallbackLimits, botsPerAccount: 2, runningPerAccount: 1, storageLimitBytes: 1073741824, planId: null, planName: "Free", cpuLimit: 0.25, memoryLimitMb: 256 };
    if (entitlement.subscription_inactive) {
        return {
            botsPerAccount: 0,
            runningPerAccount: 0,
            runningPlatform: fallbackLimits.runningPlatform,
            planId: entitlement.plan_id || null,
            planName: entitlement.plan_name || null,
            provisioningEnabled: false,
            subscriptionInactive: true,
            cpuLimit: 0,
            memoryLimitMb: 0,
            storageLimitBytes: 0
        };
    }
    const features = entitlement.features && typeof entitlement.features === "object"
        ? entitlement.features
        : {};
    return {
        botsPerAccount: Number(entitlement.server_limit),
        runningPerAccount: Number(entitlement.running_server_limit),
        runningPlatform: fallbackLimits.runningPlatform,
        planId: entitlement.plan_id,
        planName: entitlement.plan_name,
        provisioningEnabled: features.provisioning_enabled !== false,
        cpuLimit: Number.isFinite(Number(features.cpu_limit)) ? Number(features.cpu_limit) : null,
        memoryLimitMb: Number.isFinite(Number(features.memory_limit_mb)) ? Number(features.memory_limit_mb) : null,
        storageLimitBytes: Number.isFinite(Number(entitlement.storage_limit_bytes)) ? Number(entitlement.storage_limit_bytes) : 0
    };
}

async function getAccountEntitlement(client, ownerId) {
    const result = await client.query(`
        SELECT p.id AS plan_id, p.name AS plan_name,
               p.server_limit, p.running_server_limit, p.storage_limit_bytes, p.features
        FROM subscriptions s
        JOIN payment_plans p ON p.id = s.plan_id
        WHERE s.owner_id = $1
          AND s.status IN ('trialing', 'active')
          AND s.starts_at <= CURRENT_TIMESTAMP
          AND (s.ends_at IS NULL OR s.ends_at > CURRENT_TIMESTAMP)
        ORDER BY s.starts_at DESC, s.created_at DESC
        LIMIT 1
        FOR SHARE OF s, p
    `, [ownerId]);
    if (result.rows[0]) return result.rows[0];

    // Preserve legacy local quotas only for accounts that have never entered
    // billing. A lapsed/cancelled subscription must not silently regain them.
    const history = await client.query(
        "SELECT plan_id FROM subscriptions WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 1",
        [ownerId]
    );
    return history.rows[0]
        ? { subscription_inactive: true, plan_id: history.rows[0].plan_id }
        : null;
}

async function assertAccountActive(client, ownerId) {
    const result = await client.query(
        "SELECT deletion_pending, banned_at FROM users WHERE id = $1 FOR UPDATE",
        [ownerId]
    );
    const account = result.rows[0];
    if (!account || account.deletion_pending) {
        throw quotaError("ACCOUNT_DELETION_PENDING", "This account is being deleted and cannot start or create bots.");
    }
    if (account.banned_at) {
        throw quotaError("ACCOUNT_BANNED", "This account is suspended and cannot start or create bots.");
    }
}

async function assertProvisioningEnabled(limits) {
    if (limits.provisioningEnabled === false) {
        throw quotaError(
            limits.subscriptionInactive ? "SUBSCRIPTION_INACTIVE" : "PLAN_PROVISIONING_DISABLED",
            limits.subscriptionInactive
                ? "Your subscription is not active. Renew or choose an available plan before creating or starting servers."
                : "Server provisioning is not enabled for this plan yet. Your existing data has not been changed."
        );
    }
}

async function createBotRecord({ id, ownerId, name, runtime, entryFile }) {
    const { withTransaction } = require("../../database/postgres");
    const fallbackLimits = getLimits();

    return withTransaction(async client => {
        // Serialize server creation for this account to prevent concurrent requests
        // from exceeding either the legacy quota or the subscribed plan limit.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 722)", [String(ownerId)]);
        await assertAccountActive(client, ownerId);
        const entitlement = await getAccountEntitlement(client, ownerId);
        const limits = resolveEntitlementLimits(entitlement, fallbackLimits);
        await assertProvisioningEnabled(limits);

        const countResult = await client.query(
            "SELECT COUNT(*)::integer AS total FROM bots WHERE owner_id = $1",
            [ownerId]
        );
        if (countResult.rows[0].total >= limits.botsPerAccount) {
            throw quotaError(
                "BOT_ACCOUNT_LIMIT",
                (!limits.planId || limits.planId === "free-testing")
                    ? "Free plan servers are finished. Upgrade to a Premium server to enjoy higher CPU, memory, and more server capacity."
                    : `Your ${limits.planName ? `${limits.planName} plan` : "account"} can create up to ${limits.botsPerAccount} servers.`
            );
        }

        await client.query(
            `INSERT INTO bots (id, owner_id, name, runtime, entry_file)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, ownerId, name, runtime, entryFile]
        );
    });
}

async function getRuntimeResourceLimits(ownerId, botId = null) {
    const { query } = require("../../database/postgres");
    if (typeof botId === "string" && botId) {
        const serverResult = await query(
            `SELECT p.cpu_cores, p.memory_mb
             FROM servers s
             JOIN server_subscriptions ss ON ss.server_id=s.id AND ss.user_id=s.owner_id
             JOIN server_products p ON p.id=ss.product_id
             WHERE s.bot_id=$1 AND s.owner_id=$2
               AND ((ss.status='active' AND (ss.current_period_end IS NULL OR ss.current_period_end>CURRENT_TIMESTAMP))
                    OR (ss.status IN ('past_due','grace_period') AND ss.grace_period_end>CURRENT_TIMESTAMP))
             ORDER BY ss.created_at DESC LIMIT 1`,
            [botId,ownerId]
        );
        if (serverResult.rowCount) {
            const cpu=Number(serverResult.rows[0].cpu_cores);
            const memory=Number(serverResult.rows[0].memory_mb);
            if (Number.isFinite(cpu) && cpu>=0.1 && cpu<=64 &&
                Number.isSafeInteger(memory) && memory>=64 && memory<=65536) {
                return { cpuLimit:String(cpu), memoryLimit:`${memory}m` };
            }
        }
    }
    const result = await query(
        `SELECT p.features FROM subscriptions s
         JOIN payment_plans p ON p.id=s.plan_id
         WHERE s.owner_id=$1 AND s.status IN ('trialing','active')
           AND s.starts_at<=CURRENT_TIMESTAMP
           AND (s.ends_at IS NULL OR s.ends_at>CURRENT_TIMESTAMP)
         ORDER BY s.starts_at DESC,s.created_at DESC LIMIT 1`,
        [ownerId]
    );
    const features=result.rows[0]?.features||{};
    const cpu=Number(features.cpu_limit),memory=Number(features.memory_limit_mb);
    return {
        cpuLimit:Number.isFinite(cpu)&&cpu>=0.1&&cpu<=64?String(cpu):(result.rowCount?"1":"0.25"),
        memoryLimit:Number.isSafeInteger(memory)&&memory>=64&&memory<=65536?`${memory}m`:(result.rowCount?"1024m":"256m")
    };
}

async function reserveBotStart(botId, ownerId) {
    const { withTransaction } = require("../../database/postgres");
    const fallbackLimits = getLimits();
    return withTransaction(async client => {
        await client.query("SELECT pg_advisory_xact_lock(721, 1)");
        await assertAccountActive(client, ownerId);
        const botResult = await client.query(
            "SELECT id FROM bots WHERE id=$1 AND owner_id=$2 FOR UPDATE",
            [botId, ownerId]
        );
        if (!botResult.rows[0]) throw new Error("Bot not found.");
        const existing = await client.query(
            "SELECT state FROM bot_runtime_reservations WHERE bot_id=$1",
            [botId]
        );
        if (existing.rows[0]) throw quotaError("BOT_ALREADY_RESERVED", "Bot is already starting or running.");

        const serverEntitlement = await client.query(
            `SELECT ss.id,ss.status,ss.current_period_end,ss.grace_period_end
             FROM servers s
             JOIN server_subscriptions ss ON ss.server_id=s.id AND ss.user_id=s.owner_id
             WHERE s.bot_id=$1 AND s.owner_id=$2
             ORDER BY ss.created_at DESC LIMIT 1 FOR SHARE OF ss`,
            [botId, ownerId]
        );
        let individuallyPaid = false;
        if (serverEntitlement.rowCount) {
            const sub=serverEntitlement.rows[0];
            const now=Date.now();
            const periodActive=!sub.current_period_end || new Date(sub.current_period_end).getTime()>now;
            const graceActive=Boolean(sub.grace_period_end) && new Date(sub.grace_period_end).getTime()>now;
            individuallyPaid=(sub.status==="active" && periodActive) ||
                (["past_due","grace_period"].includes(sub.status) && graceActive);
            if (!individuallyPaid) {
                throw quotaError("SERVER_SUBSCRIPTION_INACTIVE", "This server subscription is not active. Renew the server to start it again.");
            }
        }
        let limits;
        if (individuallyPaid) {
            limits = { runningPlatform: fallbackLimits.runningPlatform };
        } else {
            const entitlement = await getAccountEntitlement(client, ownerId);
            limits = resolveEntitlementLimits(entitlement, fallbackLimits);
            await assertProvisioningEnabled(limits);
            const accountCount = await client.query(
                "SELECT COUNT(*)::integer AS total FROM bot_runtime_reservations WHERE owner_id=$1",
                [ownerId]
            );
            if (accountCount.rows[0].total >= limits.runningPerAccount) {
                throw quotaError(
                    "BOT_RUNNING_ACCOUNT_LIMIT",
                    `Your ${limits.planName ? `${limits.planName} plan` : "account"} can run up to ${limits.runningPerAccount} servers at once.`
                );
            }
        }
        const hostCapacity = require("./host-capacity.service");
        const runtimeLimits = await getRuntimeResourceLimits(ownerId, botId);
        await hostCapacity.assertCanStart({
            memoryLimit: runtimeLimits.memoryLimit,
            cpuLimit: runtimeLimits.cpuLimit
        });
        const platformCount = await client.query("SELECT COUNT(*)::integer AS total FROM bot_runtime_reservations");
        if (platformCount.rows[0].total >= limits.runningPlatform) {
            throw quotaError("BOT_RUNNING_PLATFORM_LIMIT", "The platform has reached its running-server capacity. Please try again later.");
        }
        await client.query(
            `INSERT INTO bot_runtime_reservations (bot_id,owner_id,state)
             VALUES ($1,$2,'starting')`,
            [botId, ownerId]
        );
    });
}

async function markBotRunning(botId) {
    const { query } = require("../../database/postgres");
    await query("UPDATE bot_runtime_reservations SET state = 'running' WHERE bot_id = $1", [botId]);
}

async function releaseBotReservation(botId) {
    const { query } = require("../../database/postgres");
    await query("DELETE FROM bot_runtime_reservations WHERE bot_id = $1", [botId]);
}

async function reconcileBotReservations() {
    const { withTransaction } = require("../../database/postgres");
    return withTransaction(async client => {
        await client.query("SELECT pg_advisory_xact_lock(721, 1)");
        await client.query(`
            DELETE FROM bot_runtime_reservations r
            WHERE NOT EXISTS (
                SELECT 1 FROM bots b
                WHERE b.id = r.bot_id AND b.status = 'running'
            )
        `);
        await client.query(`
            UPDATE bot_runtime_reservations r
            SET state = 'running'
            FROM bots b
            WHERE b.id = r.bot_id AND b.status = 'running'
        `);
        await client.query(`
            INSERT INTO bot_runtime_reservations (bot_id, owner_id, state)
            SELECT id, owner_id, 'running'
            FROM bots
            WHERE status = 'running'
            ON CONFLICT (bot_id) DO NOTHING
        `);
    });
}

module.exports = {
    getLimits,
    resolveEntitlementLimits,
    getAccountEntitlement,
    getRuntimeResourceLimits,
    createBotRecord,
    reserveBotStart,
    markBotRunning,
    releaseBotReservation,
    reconcileBotReservations
};
