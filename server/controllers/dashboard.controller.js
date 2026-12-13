const { query, withTransaction } = require("../../database/postgres");
const manager = require("../runtimes");
const resourceQuotaService = require("../services/resource-quota.service");

async function getUsage(req, res) {
    try {
        const [botsResult, reservationsResult] = await Promise.all([
            query(
                "SELECT id, name, status FROM bots WHERE owner_id = $1 ORDER BY created_at ASC",
                [req.user.id]
            ),
            query(
                "SELECT COUNT(*)::int AS total FROM bot_runtime_reservations WHERE owner_id = $1",
                [req.user.id]
            )
        ]);

        const samples = await Promise.all(botsResult.rows.map(async bot => {
            try {
                return await manager.getBotResourceUsage(bot.id, req.user.id);
            } catch {
                return null;
            }
        }));
        const availableSamples = samples.filter(Boolean);
        const runningSamples = availableSamples.filter(sample => sample.running === true);
        const cpu = runningSamples
            .map(sample => Number(sample.cpuPercent))
            .filter(value => Number.isFinite(value) && value >= 0);
        const memory = runningSamples
            .map(sample => Number(sample.memoryMB))
            .filter(value => Number.isFinite(value) && value >= 0);
        const disk = availableSamples
            .map(sample => sample.diskBytes)
            .filter(value => value != null && Number.isFinite(Number(value)) && Number(value) >= 0)
            .map(Number);
        const limits = await withTransaction(async client => {
            const entitlement = await resourceQuotaService.getAccountEntitlement(client, req.user.id);
            return resourceQuotaService.resolveEntitlementLimits(entitlement, resourceQuotaService.getLimits());
        });

        return res.json({
            success: true,
            usage: {
                servers: botsResult.rows.length,
                running: Number(reservationsResult.rows[0]?.total || 0),
                limits: {
                    servers: limits.botsPerAccount,
                    running: limits.runningPerAccount,
                    storageBytes: limits.storageLimitBytes
                },
                cpuAveragePercent: cpu.length
                    ? Number((cpu.reduce((sum, value) => sum + value, 0) / cpu.length).toFixed(2))
                    : null,
                memoryTotalMB: memory.length
                    ? Number(memory.reduce((sum, value) => sum + value, 0).toFixed(2))
                    : null,
                storageBytes: disk.length
                    ? disk.reduce((sum, value) => sum + value, 0)
                    : null,
                storageMeasuredServers: disk.length,
                sampledAt: new Date().toISOString()
            }
        });
    } catch (error) {
        console.error("[DASHBOARD USAGE]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to retrieve account usage."
        });
    }
}

async function listNotifications(req, res) {
    try {
        await query(
            "DELETE FROM dashboard_notifications WHERE owner_id = $1 AND created_at < CURRENT_TIMESTAMP - INTERVAL '90 days'",
            [req.user.id]
        );
        const [items, unread] = await Promise.all([
            query(
                `SELECT id, server_id, server_name, title, message, severity, read_at, created_at
                 FROM dashboard_notifications
                 WHERE owner_id = $1
                 ORDER BY created_at DESC, id DESC
                 LIMIT 30`,
                [req.user.id]
            ),
            query(
                "SELECT COUNT(*)::int AS total FROM dashboard_notifications WHERE owner_id = $1 AND read_at IS NULL",
                [req.user.id]
            )
        ]);
        return res.json({
            success: true,
            notifications: items.rows,
            unreadCount: Number(unread.rows[0]?.total || 0)
        });
    } catch (error) {
        console.error("[DASHBOARD NOTIFICATIONS]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve notifications." });
    }
}

async function markNotificationRead(req, res) {
    try {
        const result = await query(
            `UPDATE dashboard_notifications
             SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
             WHERE id = $1 AND owner_id = $2
             RETURNING id`,
            [req.params.id, req.user.id]
        );
        if (!result.rowCount) {
            return res.status(404).json({ success: false, message: "Notification not found." });
        }
        return res.json({ success: true });
    } catch (error) {
        console.error("[DASHBOARD NOTIFICATION READ]", error.message);
        return res.status(500).json({ success: false, message: "Unable to update notification." });
    }
}

async function markAllNotificationsRead(req, res) {
    try {
        await query(
            "UPDATE dashboard_notifications SET read_at = CURRENT_TIMESTAMP WHERE owner_id = $1 AND read_at IS NULL",
            [req.user.id]
        );
        return res.json({ success: true });
    } catch (error) {
        console.error("[DASHBOARD NOTIFICATIONS READ ALL]", error.message);
        return res.status(500).json({ success: false, message: "Unable to update notifications." });
    }
}

module.exports = {
    getUsage,
    listNotifications,
    markNotificationRead,
    markAllNotificationsRead
};
