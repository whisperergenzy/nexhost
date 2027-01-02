const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const notifications = require("./notification.service");
const botLifecycleLock = require("../middleware/bot-lifecycle-lock");
const manager = require("./process-manager");

// Rules (agreed with the owner):
//  - When a paid period ends without renewal: 1 day of grace, server keeps running.
//  - After grace: the server is stopped. Files and backups are kept 7 days.
//  - After those 7 days: the server and its files are deleted.
//  - A customer who cancels is stopped at period end (no grace), same 7 days.
const GRACE_HOURS = 24;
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
           ss.purge_after, ss.cancel_at_period_end, ss.auto_renew, ss.amount_minor, ss.currency,
           ss.billing_interval, s.name AS server_name, ss.current_period_end::text AS period_key
    FROM server_subscriptions ss
    JOIN servers s ON s.id = ss.server_id AND s.owner_id = ss.user_id`;

// Renews a server from the account balance. Returns false when the balance cannot cover it,
// so the caller falls back to the grace period. Each period is debited at most once.
// `applied` is filled in with what happened to a scheduled downgrade.
async function tryBalanceRenewal(row, applied = {}) {
    const periodEnd = new Date(row.current_period_end).toISOString();
    const referenceId = "renewal:" + row.id + ":" + periodEnd;
    try {
        await withTransaction(async client => {
            // Lock the balance first, in the same order as a payment from balance.
            await client.query(
                "SELECT 1 FROM account_balances WHERE owner_id = $1 AND currency = $2 FOR UPDATE",
                [row.user_id, row.currency]
            );
            // Read the plan under a lock, so a downgrade scheduled a moment ago counts.
            const current = (await client.query(
                `SELECT server_id, product_id, downgrade_product_id, amount_minor, currency, billing_interval
                 FROM server_subscriptions
                 WHERE id = $1 AND status = 'active' AND current_period_end = $2::timestamptz FOR UPDATE`,
                // The database keeps microseconds, which a JavaScript Date would drop.
                [row.id, row.period_key || row.current_period_end]
            )).rows[0];
            if (!current) throw new Error("PERIOD_CHANGED");

            let productId = current.product_id;
            let amount = Number(current.amount_minor);
            const outcome = { downgraded: false, downgradeUnavailable: false };
            if (current.downgrade_product_id) {
                const price = await require("./payment-billing.service").priceScheduledDowngrade(client, {
                    productId: current.downgrade_product_id, serverId: current.server_id, ownerId: row.user_id,
                    currency: current.currency, interval: current.billing_interval
                });
                if (price === null) {
                    outcome.downgradeUnavailable = true;
                } else {
                    productId = current.downgrade_product_id;
                    amount = price;
                    outcome.downgraded = true;
                }
            }

            const debit = await client.query(
                `UPDATE account_balances SET balance_minor = balance_minor - $3, updated_at = CURRENT_TIMESTAMP
                 WHERE owner_id = $1 AND currency = $2 AND balance_minor >= $3
                 RETURNING balance_minor`,
                [row.user_id, current.currency, amount]
            );
            if (!debit.rowCount) throw new Error("INSUFFICIENT_BALANCE");
            const ledger = await client.query(
                `INSERT INTO account_balance_ledger (id, owner_id, currency, amount_minor, kind, reference_id)
                 VALUES ($1,$2,$3,$4,'debit',$5)
                 ON CONFLICT (reference_id, kind) WHERE reference_id IS NOT NULL DO NOTHING
                 RETURNING id`,
                [crypto.randomUUID(), row.user_id, current.currency, -amount, referenceId]
            );
            if (!ledger.rowCount) throw new Error("PERIOD_ALREADY_DEBITED");
            await client.query(
                `UPDATE server_subscriptions SET
                    product_id = $2, amount_minor = $3,
                    downgrade_product_id = CASE WHEN $4 THEN NULL ELSE downgrade_product_id END,
                    current_period_start = current_period_end,
                    current_period_end = current_period_end + (CASE WHEN billing_interval = 'yearly'
                        THEN INTERVAL '1 year' ELSE INTERVAL '1 month' END),
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1`,
                [row.id, productId, amount, outcome.downgraded]
            );
            Object.assign(applied, outcome);
        });
        return true;
    } catch (error) {
        if (!["INSUFFICIENT_BALANCE", "PERIOD_ALREADY_DEBITED", "PERIOD_CHANGED"].includes(error.message)) {
            console.error("[LIFECYCLE] Balance renewal failed:", error.code || error.message);
        }
        return false;
    }
}

// Runtime limits are read at start, so a running server is restarted to take its new size.
async function applyNewSize(row) {
    const release = botLifecycleLock.acquire(row.server_id);
    if (!release) return false;
    try {
        if ((await manager.getBotStatus(row.server_id, row.user_id)).status !== "running") return true;
        await manager.stopBot(row.server_id, row.user_id);
        try {
            await manager.startBot(row.server_id, row.user_id);
        } catch (error) {
            // Try again at the next panel restart, and tell the owner now.
            await query("UPDATE bots SET keep_running = TRUE WHERE id = $1", [row.server_id]);
            await query("UPDATE servers SET status = 'stopped', status_message = 'Restart after downgrade failed. Press Start to try again.' WHERE bot_id = $1", [row.server_id]);
            throw error;
        }
        return true;
    } catch (error) {
        console.error("[LIFECYCLE] Restart after downgrade failed:", error.code || error.message);
        return false;
    } finally {
        release();
    }
}

async function expireEndedPeriods(summary) {
    const ended = await query(
        `${BASE} WHERE ss.status = 'active' AND ss.current_period_end <= CURRENT_TIMESTAMP LIMIT 100`
    );
    for (const row of ended.rows) {
        const cancelled = row.cancel_at_period_end === true;
        const applied = {};
        if (!cancelled && row.auto_renew === true && await tryBalanceRenewal(row, applied)) {
            summary.renewed += 1;
            let sizeNote = "";
            if (applied.downgraded) {
                sizeNote = await applyNewSize(row)
                    ? " Your downgrade has been applied."
                    : " Your downgrade is now billed. Restart the server to apply the new size.";
            }
            await notify(row, "Server renewed", `${row.server_name} was renewed from your account balance.${sizeNote}`, "info");
            if (applied.downgradeUnavailable) {
                await notify(row, "Downgrade not applied",
                    `${row.server_name} was renewed on its current plan because the smaller plan is no longer available.`);
            }
            continue;
        }
        const moved = await query(
            cancelled
                ? `UPDATE server_subscriptions SET status='cancelled', purge_after = current_period_end + make_interval(days => $2),
                       auto_renew=FALSE, updated_at=CURRENT_TIMESTAMP
                   WHERE id=$1 AND status='active'
                     AND current_period_end <= CURRENT_TIMESTAMP RETURNING id`
                : `UPDATE server_subscriptions SET status='grace_period', grace_period_end = current_period_end + make_interval(hours => $2),
                       updated_at=CURRENT_TIMESTAMP
                   WHERE id=$1 AND status='active'
                     AND current_period_end <= CURRENT_TIMESTAMP RETURNING id`,
            [row.id, cancelled ? RETENTION_DAYS : GRACE_HOURS]
        );
        if (!moved.rowCount) continue;
        if (cancelled) {
            summary.cancelled += 1;
            await stopServer(row);
            await notify(row, "Server stopped", `${row.server_name} was cancelled and has stopped. Its files are kept for ${RETENTION_DAYS} days; renew to keep it.`);
        } else {
            summary.graced += 1;
            const lowBalance = row.auto_renew === true;
            await notify(row, "Renew your server today", lowBalance
                ? `${row.server_name} has expired and your balance did not cover the renewal. Top up and renew within ${GRACE_HOURS} hours to avoid it stopping.`
                : `${row.server_name} has expired. It keeps running for ${GRACE_HOURS} hours, then stops. Renew now to avoid downtime.`);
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
               AND grace_period_end <= CURRENT_TIMESTAMP RETURNING id`,
            [row.id, RETENTION_DAYS]
        );
        if (!moved.rowCount) continue;
        summary.suspended += 1;
        await stopServer(row);
        await notify(row, "Server stopped", `${row.server_name} stopped because it was not renewed. Your files and backups are kept for ${RETENTION_DAYS} days. Renew to start it again.`);
    }
}

async function purgeExpired(summary) {
    const due = await query(
        `${BASE} WHERE ss.status IN ('suspended','cancelled','expired') AND ss.purge_after IS NOT NULL
                AND ss.purge_after <= CURRENT_TIMESTAMP LIMIT 20`
    );
    for (const row of due.rows) {
        try {
            // Claim the server first, so a renewal paid during deletion is credited to
            // the balance. A failed deletion is retried on the next pass.
            const claimed = await query(
                `UPDATE server_subscriptions SET status='expired', updated_at=CURRENT_TIMESTAMP
                 WHERE id=$1 AND status IN ('suspended','cancelled','expired')
                   AND purge_after <= CURRENT_TIMESTAMP RETURNING id`, [row.id]
            );
            if (!claimed.rowCount) continue;
            await require("./bot-deletion.service").deleteBot(row.server_id, row.user_id);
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
    const summary = { renewed: 0, graced: 0, cancelled: 0, suspended: 0, purged: 0, reminders: 0, backups: 0 };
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

module.exports = { start, stop, runOnce, runLifecyclePass, tryBalanceRenewal, GRACE_HOURS, RETENTION_DAYS };
