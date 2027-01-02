"use strict";

// Starts the workloads that were running before the panel or the host restarted.
const { query } = require("../../database/postgres");
const manager = require("./process-manager");
const resourceQuota = require("./resource-quota.service");
const botLifecycleLock = require("../middleware/bot-lifecycle-lock");

const RETRY_DELAY_MS = 30 * 1000;
const MAX_ROUNDS = 40;

const ALLOWED = `
    b.keep_running = TRUE AND u.banned_at IS NULL AND u.deletion_pending = 0
    AND NOT EXISTS (SELECT 1 FROM server_subscriptions ss
        WHERE ss.server_id = b.id AND ss.status IN ('suspended','cancelled','expired'))`;

async function allowed(botId) {
    const result = await query(
        `SELECT 1 FROM bots b JOIN users u ON u.id = b.owner_id WHERE b.id = $1 AND ${ALLOWED}`,
        [botId]
    );
    return result.rowCount > 0;
}

async function markServer(botId, status, message, failure = null) {
    await query(
        `UPDATE servers SET status = $2, status_message = $3, failure_message = $4, updated_at = CURRENT_TIMESTAMP
         WHERE bot_id = $1`,
        [botId, status, message, failure]
    );
}

// Returns "restarted", "running", "failed", "skipped", or "deferred" to try again later.
async function restoreOne(bot, runtime) {
    if (botLifecycleLock.isBusy(bot.id)) return "deferred";
    const release = botLifecycleLock.acquire(bot.id);
    if (!release) return "deferred";
    try {
        // The owner may have stopped it while other workloads were starting.
        if (!await allowed(bot.id)) return "skipped";
        let live;
        try {
            // Reads the real container state, and throws while Docker is not ready.
            live = await runtime.getBotStatus(bot.id, bot.owner_id);
        } catch (error) {
            console.error("[WORKLOAD RESTORE] Runtime not ready:", bot.id, error.message);
            return "deferred";
        }
        if (live.status === "running") {
            await markServer(bot.id, "running", "Application is running");
            return "running";
        }
        try {
            await runtime.startBot(bot.id, bot.owner_id);
        } catch (error) {
            console.error("[WORKLOAD RESTORE]", bot.id, error.message);
            await markServer(bot.id, "stopped", "Automatic restart failed. Press Start to try again.",
                String(error.message).slice(0, 1800));
            return "failed";
        }
        // A subscription can lapse or an account be banned while the start is running.
        const current = await query(
            `SELECT 1 FROM bots b JOIN users u ON u.id = b.owner_id WHERE b.id = $1
               AND u.banned_at IS NULL AND u.deletion_pending = 0
               AND NOT EXISTS (SELECT 1 FROM server_subscriptions ss
                   WHERE ss.server_id = b.id AND ss.status IN ('suspended','cancelled','expired'))`,
            [bot.id]
        );
        if (!current.rowCount) {
            await runtime.stopBot(bot.id, bot.owner_id);
            return "skipped";
        }
        await markServer(bot.id, "running", "Application restarted automatically");
        return "restarted";
    } finally {
        release();
    }
}

async function pause(ms, isStopping) {
    for (let waited = 0; waited < ms && !isStopping(); waited += 250) {
        await new Promise(resolve => setTimeout(resolve, 250));
    }
}

async function restoreWorkloads({ isStopping = () => false, runtime = manager, retryDelayMs = RETRY_DELAY_MS, maxRounds = MAX_ROUNDS } = {}) {
    const wanted = await query(
        `SELECT b.id, b.owner_id FROM bots b JOIN users u ON u.id = b.owner_id
         WHERE ${ALLOWED} ORDER BY b.created_at`
    );
    const summary = { restarted: 0, failed: 0 };
    let pending = wanted.rows;
    for (let round = 0; round < maxRounds && pending.length && !isStopping(); round += 1) {
        if (round) await pause(retryDelayMs, isStopping);
        const later = [];
        for (const bot of pending) {
            if (isStopping()) break;
            const outcome = await restoreOne(bot, runtime);
            if (outcome === "deferred") later.push(bot);
            else if (outcome === "restarted") summary.restarted += 1;
            else if (outcome === "failed") summary.failed += 1;
        }
        pending = later;
        if (!isStopping()) await resourceQuota.reconcileBotReservations();
    }
    if (!isStopping()) summary.failed += pending.length;
    return summary;
}

module.exports = { restoreWorkloads };
