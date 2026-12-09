const { query, withTransaction } = require("../../database/postgres");

const POLL_INTERVAL_MS = 60 * 1000;
const SAMPLE_RETENTION_DAYS = 90;
let timer = null;
let busy = false;
let lastCleanupAt = 0;

async function collectServerStates() {
    const result = await query(`
        SELECT s.id AS server_id, s.owner_id, s.name,
            CASE
                WHEN b.status = 'crashed' OR s.status = 'failed' THEN 'down'
                WHEN b.status = 'running' THEN 'up'
                WHEN s.status = 'stopped' OR b.status = 'stopped' THEN 'paused'
                ELSE 'unknown'
            END AS state
        FROM servers s
        JOIN bots b ON b.id = s.bot_id
        JOIN users u ON u.id = s.owner_id
        WHERE u.banned_at IS NULL AND u.deletion_pending = 0
        ORDER BY s.created_at
    `);
    return result.rows;
}

async function recordServerCheck(server) {
    await withTransaction(async client => {
        const lock = await client.query(
            "SELECT pg_try_advisory_xact_lock(hashtext($1), 22022) AS locked",
            [server.server_id]
        );
        if (!lock.rows[0]?.locked) return;

        const previous = await client.query(`
            SELECT state FROM server_uptime_checks
            WHERE server_id = $1
            ORDER BY checked_at DESC, id DESC
            LIMIT 1
        `, [server.server_id]);
        const previousState = previous.rows[0]?.state || null;

        await client.query(`
            INSERT INTO server_uptime_checks (server_id, owner_id, state, checked_at)
            VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
        `, [server.server_id, server.owner_id, server.state]);

        if (server.state === "down") {
            await client.query(`
                INSERT INTO server_uptime_incidents (server_id, owner_id, started_at)
                VALUES ($1, $2, CURRENT_TIMESTAMP)
                ON CONFLICT (server_id) WHERE resolved_at IS NULL DO NOTHING
            `, [server.server_id, server.owner_id]);
        } else if (previousState === "down") {
            const resolution = server.state === "paused"
                ? "Server was intentionally stopped"
                : server.state === "up"
                    ? "Application process recovered"
                    : "Server left the failed state";
            await client.query(`
                UPDATE server_uptime_incidents
                SET resolved_at = CURRENT_TIMESTAMP, resolution = $2
                WHERE server_id = $1 AND resolved_at IS NULL
            `, [server.server_id, resolution]);
        }
    });
}

async function cleanupOldSamples() {
    await query(`
        DELETE FROM server_uptime_checks
        WHERE checked_at < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 day')
    `, [SAMPLE_RETENTION_DAYS]);
    lastCleanupAt = Date.now();
}

async function runOnce() {
    if (busy) return;
    busy = true;
    try {
        const servers = await collectServerStates();
        for (const server of servers) {
            try {
                await recordServerCheck(server);
            } catch (error) {
                console.error("[UPTIME MONITOR]", server.server_id, error.code || error.message);
            }
        }
        if (Date.now() - lastCleanupAt >= 24 * 60 * 60 * 1000) {
            await cleanupOldSamples().catch(error => {
                console.error("[UPTIME MONITOR] Sample cleanup failed:", error.code || error.message);
            });
        }
    } catch (error) {
        console.error("[UPTIME MONITOR] Poll failed:", error.code || error.message);
    } finally {
        busy = false;
    }
}

async function start() {
    if (timer) return;
    await runOnce();
    timer = setInterval(runOnce, POLL_INTERVAL_MS);
    timer.unref?.();
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

module.exports = { start, stop, runOnce, recordServerCheck };
