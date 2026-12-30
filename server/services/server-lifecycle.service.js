const { query } = require("../../database/postgres");
const notifications = require("./notification.service");
const manager = require("./process-manager");

// Rules (agreed with the owner):
//  - When a paid period ends without renewal: 3 days of grace, server keeps running.
//  - After grace: the server is stopped. Files and backups are kept 7 days.
//  - After those 7 days: the server and its files are deleted.
//  - A customer who cancels is stopped at period end (no grace), same 7 days.
const GRACE_HOURS = 72;
const RETENTION_DAYS = 7;
const POLL_INTERVAL_MS = 5 * 60 * 1000;
const REMINDERS = [
    { kind: "3-days", hours: 72, minHours: 24, title: "Server renews in 3 days" },
    { kind: "1-day", hours: 24, minHours: 0, title: "Server expires tomorrow" }
];

let timer = null;
let busy = false;

async function notify(row, title, message, severity = "warning") {
    try {
        await notifications.createNotification({
            ownerId: row.user_id, serverId: row.server_id, serverName: row.server_name || "Server",
            title, message, severity
        });
    } catch (error) {
        console.error("[LIFECYCLE] Notification failed:", error.code || error.message);
    }
}

async function stopServer(row) {
    try {
        await manager.stopBot(row.server_id, row.user_id);
    } catch (error) {
        console.error("[LIFECYCLE] Could not stop a lapsed server:", error.code || error.message);
    }
}

const BASE = `
    SELECT ss.id, ss.user_id, ss.server_id, ss.status, ss.current_period_end, ss.grace_period_end,
           ss.purge_after, ss.cancel_at_period_end, s.name AS server_name
    FROM server_subscriptions ss
    JOIN servers s ON s.id = ss.server_id AND s.owner_id = ss.user_id`;

async function expireEndedPeriods(summary) {
    const ended = await query(
        `${BASE} WHERE ss.status = 'active' AND ss.current_period_end <= CURRENT_TIMESTAMP LIMIT 100`
    );
    for (const row of ended.rows) {
        const cancelled = row.cancel_at_period_end === true;
        const moved = await query(
            cancelled
                ? `UPDATE server_subscriptions SET status='cancelled', purge_after = current_period_end + make_interval(days => $2),
                       auto_renew=FALSE, updated_at=CURRENT_TIMESTAMP
                   WHERE id=$1 AND status='active'
                     AND current_period_end=$3
                     AND current_period_end <= CURRENT_TIMESTAMP RETURNING id`
                : `UPDATE server_subscriptions SET status='grace_period', grace_period_end = current_period_end + make_interval(hours => $2),
                       updated_at=CURRENT_TIMESTAMP
                   WHERE id=$1 AND status='active'
                     AND current_period_end=$3
                     AND current_period_end <= CURRENT_TIMESTAMP RETURNING id`,
            [row.id, cancelled ? RETENTION_DAYS : GRACE_HOURS, row.current_period_end]
        );
        if (!moved.rowCount) continue;
        if (cancelled) {
            summary.cancelled += 1;
            await stopServer(row);
            await notify(row, "Server stopped", `${row.server_name} was cancelled and has stopped. Its files are kept for ${RETENTION_DAYS} days; renew to keep it.`);
        } else {
            summary.graced += 1;
            await notify(row, "Renew your server within 3 days", `${row.server_name} has expired. It keeps running for ${GRACE_HOURS} hours, then stops. Renew now to avoid downtime.`);
        }
    }
}

async function suspendEndedGrace(summary) {
    const ended = await query(
        `${BASE} WHERE ss.status IN ('grace_period','past_due') AND ss.grace_period_end <= CURRENT_TIMESTAMP LIMIT 100`
    );
    for (const row of ended.rows) {
        const moved = await query(
            `UPDATE server_subscriptions SET status='suspended',
                 purge_after = grace_period_end + make_interval(days => $2), updated_at=CURRENT_TIMESTAMP
             WHERE id=$1 AND status IN ('grace_period','past_due')
               AND grace_period_end=$3
               AND grace_period_end <= CURRENT_TIMESTAMP RETURNING id`,
            [row.id, RETENTION_DAYS, row.grace_period_end]
        );
        if (!moved.rowCount) continue;
        summary.suspended += 1;
        await stopServer(row);
        await notify(row, "Server stopped", `${row.server_name} stopped because it was not renewed. Your files and backups are kept for ${RETENTION_DAYS} days. Renew to start it again.`);
    }
}

async function purgeExpired(summary) {
    const due = await query(
        `${BASE} WHERE ss.status IN ('suspended','cancelled') AND ss.purge_after IS NOT NULL
                AND ss.purge_after <= CURRENT_TIMESTAMP LIMIT 20`
    );
    for (const row of due.rows) {
        try {
            await require("./bot-deletion.service").deleteBot(row.server_id, row.user_id);
            await query(
                `UPDATE server_subscriptions SET status='expired', updated_at=CURRENT_TIMESTAMP
                 WHERE id=$1`, [row.id]
            );
            summary.purged += 1;
            await notify({ ...row, server_id: null }, "Server deleted", `${row.server_name} was deleted because it was not renewed within ${RETENTION_DAYS} days.`, "error");
        } catch (error) {
            console.error("[LIFECYCLE] Purge failed:", error.code || error.message);
        }
    }
}

async function sendReminders(summary) {
    for (const reminder of REMINDERS) {
        const due = await query(
            `${BASE} WHERE ss.status='active' AND ss.current_period_end > CURRENT_TIMESTAMP + make_interval(hours => $2)
                    AND ss.current_period_end <= CURRENT_TIMESTAMP + make_interval(hours => $1) LIMIT 200`,
            [reminder.hours, reminder.minHours]
        );
        for (const row of due.rows) {
            const claimed = await query(
                `INSERT INTO server_billing_notices (subscription_id, period_end, kind)
                 VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING kind`,
                [row.id, row.current_period_end, reminder.kind]
            );
            if (!claimed.rowCount) continue;
            summary.reminders += 1;
            const when = new Date(row.current_period_end).toLocaleDateString("en-GB");
            await notify(row, reminder.title, `${row.server_name} ${row.cancel_at_period_end ? "ends" : "expires"} on ${when}. Renew from Billing to keep it running.`);
        }
    }
}

async function runLifecyclePass({ backups = true } = {}) {
    const summary = { graced: 0, cancelled: 0, suspended: 0, purged: 0, reminders: 0, backups: 0 };
    await expireEndedPeriods(summary);
    await suspendEndedGrace(summary);
    await purgeExpired(summary);
    await sendReminders(summary);
    if (backups) summary.backups = await require("./server-backup.service").runAutomaticBackups();
    return summary;
}

async function runOnce() {
    if (busy) return;
    busy = true;
    try {
        // Every step is guarded by a status check, so a second instance cannot
        // apply the same transition twice.
        await runLifecyclePass();
    } catch (error) {
        console.error("[LIFECYCLE] Pass failed:", error.code || error.message);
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

module.exports = { start, stop, runOnce, runLifecyclePass, GRACE_HOURS, RETENTION_DAYS };
