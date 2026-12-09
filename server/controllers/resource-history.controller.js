const { query } = require("../../database/postgres");
const manager = require("../services/process-manager");

const HISTORY_WINDOW_HOURS = 24;
const MAX_HISTORY_POINTS = 1440;

async function collect(req, res) {
    try {
        const recent = await query(
            `SELECT MAX(sampled_at) AS last_sampled_at
             FROM resource_usage_history
             WHERE owner_id = $1`,
            [req.user.id]
        );
        const lastSampledAt = recent.rows[0]?.last_sampled_at
            ? new Date(recent.rows[0].last_sampled_at).getTime()
            : 0;
        if (lastSampledAt && Date.now() - lastSampledAt < 60 * 1000) {
            return res.json({ success: true, recorded: false, throttled: true });
        }

        await query(
            "DELETE FROM resource_usage_history WHERE owner_id = $1 AND sampled_at < CURRENT_TIMESTAMP - INTERVAL '24 hours'",
            [req.user.id]
        );

        const botsResult = await query(
            "SELECT id FROM bots WHERE owner_id = $1 ORDER BY created_at ASC",
            [req.user.id]
        );
        const samples = await Promise.all(botsResult.rows.map(async bot => {
            try {
                return await manager.getBotResourceUsage(bot.id, req.user.id);
            } catch {
                return null;
            }
        }));

        const running = samples.filter(sample => sample?.running === true);
        const cpu = running
            .map(sample => sample.cpuPercent)
            .filter(value => value != null && Number.isFinite(Number(value)) && Number(value) >= 0)
            .map(Number);
        const memory = running
            .map(sample => sample.memoryMB)
            .filter(value => value != null && Number.isFinite(Number(value)) && Number(value) >= 0)
            .map(Number);

        if (!cpu.length && !memory.length) {
            return res.json({ success: true, recorded: false, message: "No running resource samples are available." });
        }

        await query(
            `INSERT INTO resource_usage_history
                (owner_id, sampled_at, average_cpu_percent, total_memory_mb)
             VALUES ($1, date_trunc('minute', CURRENT_TIMESTAMP), $2, $3)
             ON CONFLICT (owner_id, sampled_at) DO NOTHING`,
            [
                req.user.id,
                cpu.length ? cpu.reduce((sum, value) => sum + value, 0) / cpu.length : null,
                memory.length ? memory.reduce((sum, value) => sum + value, 0) : null
            ]
        );

        await query(
            "DELETE FROM resource_usage_history WHERE owner_id = $1 AND sampled_at < CURRENT_TIMESTAMP - INTERVAL '24 hours'",
            [req.user.id]
        );

        return res.json({ success: true, recorded: true });
    } catch (error) {
        console.error("[RESOURCE HISTORY COLLECT]", error.code || "unknown");
        return res.status(500).json({ success: false, message: "Unable to record resource history." });
    }
}

async function list(req, res) {
    try {
        await query(
            "DELETE FROM resource_usage_history WHERE owner_id = $1 AND sampled_at < CURRENT_TIMESTAMP - INTERVAL '24 hours'",
            [req.user.id]
        );
        const result = await query(
            `SELECT sampled_at, average_cpu_percent, total_memory_mb
             FROM resource_usage_history
             WHERE owner_id = $1
               AND sampled_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
             ORDER BY sampled_at ASC
             LIMIT $2`,
            [req.user.id, MAX_HISTORY_POINTS]
        );
        return res.json({
            success: true,
            windowHours: HISTORY_WINDOW_HOURS,
            samples: result.rows.map(row => ({
                at: new Date(row.sampled_at).getTime(),
                cpu: row.average_cpu_percent == null ? null : Number(row.average_cpu_percent),
                memoryMB: row.total_memory_mb == null ? null : Number(row.total_memory_mb)
            }))
        });
    } catch (error) {
        console.error("[RESOURCE HISTORY LIST]", error.code || "unknown");
        return res.status(500).json({ success: false, message: "Unable to retrieve resource history." });
    }
}

module.exports = { collect, list };
