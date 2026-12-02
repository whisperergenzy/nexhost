const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const { downloadGitHubRepository } = require("./github-import.service");
const deploymentService = require("./deployment.service");
const { uploadBotArchive } = require("./bot-upload.service");
const runtimeManager = require("../runtimes");
const { sendServerReadyEmail, sendServerCreatedEmail } = require("./email.service");
const botConfigService = require("./bot-config.service");

const WORKER_ID = `server-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
const POLL_INTERVAL_MS = 2500;
const STALE_JOB_MS = 15 * 60 * 1000;
let timer = null;
let busy = false;

async function recordEvent(serverId, jobId, phase, message, level = "info", progress = null) {
    await query(`
        INSERT INTO server_installation_events
            (server_id, job_id, phase, message, level, progress)
        VALUES ($1, $2, $3, $4, $5, $6)
    `, [serverId, jobId, phase, String(message).slice(0, 2000), level, progress]);
}

async function setPhase(serverId, jobId, status, progress, message) {
    await withTransaction(async client => {
        await client.query(`
            UPDATE servers SET status = $1, progress = $2,
                status_message = $3, updated_at = CURRENT_TIMESTAMP
            WHERE id = $4
        `, [status, progress, message, serverId]);
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, job_id, phase, message, progress)
            VALUES ($1, $2, $3, $4, $5)
        `, [serverId, jobId, status, message, progress]);
    });
}

async function claimJob() {
    return withTransaction(async client => {
        const result = await client.query(`
            SELECT j.id AS job_id, j.server_id
            FROM server_provisioning_jobs j
            WHERE j.status = 'queued' AND j.available_at <= CURRENT_TIMESTAMP
            ORDER BY j.created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1
        `);
        const job = result.rows[0];
        if (!job) return null;
        await client.query(`
            UPDATE server_provisioning_jobs
            SET status = 'processing', attempts = attempts + 1,
                locked_at = CURRENT_TIMESTAMP, locked_by = $1,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
        `, [WORKER_ID, job.job_id]);
        return job;
    });
}

async function failJob(job, error) {
    const message = String(error?.message || error || "Provisioning failed").slice(0, 1800);
    const state = await query(
        "SELECT attempts, max_attempts FROM server_provisioning_jobs WHERE id = $1",
        [job.job_id]
    );
    const attempts = Number(state.rows[0]?.attempts || 1);
    const maxAttempts = Number(state.rows[0]?.max_attempts || 3);
    const retry = attempts < maxAttempts;
    const delayMs = Math.min(5 * 60 * 1000, 15000 * (2 ** Math.max(0, attempts - 1)));

    await withTransaction(async client => {
        if (retry) {
            await client.query(`
                UPDATE servers SET status = 'queued', progress = 0,
                    status_message = $1, failure_message = $2,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $3
            `, [`Installation failed; retry ${attempts + 1} of ${maxAttempts} is scheduled`, message, job.server_id]);
            await client.query(`
                UPDATE bots SET status = 'stopped', updated_at = CURRENT_TIMESTAMP
                WHERE id = $1
            `, [job.server_id]);
            await client.query(`
                UPDATE deployments SET status = 'failed', finished_at = CURRENT_TIMESTAMP,
                    error_message = $1
                WHERE bot_id = $2 AND status IN ('queued', 'installing', 'starting', 'stopped')
            `, [message, job.server_id]);
            await client.query(`
                UPDATE server_provisioning_jobs
                SET status = 'queued', last_error = $1,
                    available_at = CURRENT_TIMESTAMP + ($2 * INTERVAL '1 millisecond'),
                    locked_at = NULL, locked_by = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE id = $3
            `, [message, delayMs, job.job_id]);
        } else {
            await client.query(`
                UPDATE servers SET status = 'failed', progress = 100,
                    status_message = 'Installation failed after retry attempts',
                    failure_message = $1, updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
            `, [message, job.server_id]);
            await client.query(`
                UPDATE bots SET status = 'crashed', updated_at = CURRENT_TIMESTAMP
                WHERE id = $1 AND status <> 'running'
            `, [job.server_id]);
            await client.query(`
                UPDATE deployments SET status = 'failed', finished_at = CURRENT_TIMESTAMP,
                    error_message = $1
                WHERE bot_id = $2 AND status IN ('queued', 'installing', 'starting', 'stopped')
            `, [message, job.server_id]);
            await client.query(`
                UPDATE server_provisioning_jobs
                SET status = 'failed', last_error = $1, locked_at = NULL,
                    locked_by = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
            `, [message, job.job_id]);
        }
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, job_id, phase, message, level, progress)
            VALUES ($1, $2, $3, $4, $5, $6)
        `, [job.server_id, job.job_id, retry ? "retry" : "failed",
            retry ? `Attempt ${attempts} failed; retry scheduled: ${message}` : message,
            retry ? "warning" : "error", retry ? 0 : 100]);
    });
    console.error("[SERVER PROVISIONING]", job.server_id, retry ? "retry scheduled:" : "failed:", message);
}

async function processJob(job) {
    let deployment = null;
    const result = await query(`
        SELECT s.*, b.owner_id AS bot_owner_id, b.name AS bot_name,
               b.runtime AS bot_runtime, b.entry_file AS bot_entry_file,
               u.email AS owner_email
        FROM servers s
        JOIN bots b ON b.id = s.bot_id
        JOIN users u ON u.id = s.owner_id
        WHERE s.id = $1
    `, [job.server_id]);
    const server = result.rows[0];
    if (!server) throw new Error("Server or associated runtime record no longer exists.");

    const bot = {
        id: server.bot_id,
        owner_id: server.bot_owner_id,
        name: server.bot_name,
        runtime: server.bot_runtime,
        entry_file: server.bot_entry_file
    };

    let archive;
    let gitMetadata = null;
    if (server.source_type === "github") {
        await setPhase(server.id, job.job_id, "provisioning", 10, "Downloading GitHub repository");
        const githubToken = server.source_token_ciphertext
            ? botConfigService.decryptSecret({
                iv: server.source_token_iv,
                auth_tag: server.source_token_auth_tag,
                ciphertext: server.source_token_ciphertext
            })
            : "";
        const imported = await downloadGitHubRepository(
            server.source_url,
            server.source_branch || "main",
            githubToken
        );
        archive = imported.buffer;
        gitMetadata = imported;
    } else if (server.source_type === "zip" && server.source_archive_path) {
        await setPhase(server.id, job.job_id, "provisioning", 10, "Preparing uploaded ZIP source");
        archive = await fs.readFile(server.source_archive_path);
    } else {
        throw new Error("Server source is missing or unsupported.");
    }

    await setPhase(server.id, job.job_id, "installing", 35, "Extracting source and installing dependencies");
    deployment = gitMetadata
        ? await deploymentService.createGitDeployment(bot.id, archive, {
            repoUrl: gitMetadata.repoUrl,
            branch: gitMetadata.branch,
            commitSha: gitMetadata.commitSha
        })
        : await deploymentService.createUploadDeployment(bot.id, archive);

    const uploaded = await uploadBotArchive(bot, archive, deployment, {
        stripRoot: Boolean(gitMetadata)
    });

    await query(`
        UPDATE deployments
        SET status = 'stopped', finished_at = CURRENT_TIMESTAMP
        WHERE id = $1
    `, [deployment.id]);

    await query("UPDATE bots SET updated_at = CURRENT_TIMESTAMP WHERE id = $1", [bot.id]);
    await setPhase(server.id, job.job_id, "starting", 85, "Starting application and checking runtime");
    await runtimeManager.startBot(bot.id, server.owner_id);

    // A detached Docker start only proves that the container was created.
    // Give the application a short stabilization window and verify that its
    // main process is still alive before declaring provisioning successful.
    const startupGraceMs = Math.max(
        1000,
        Math.min(15000, Number(process.env.SERVER_STARTUP_GRACE_MS) || 5000)
    );
    await new Promise(resolve => setTimeout(resolve, startupGraceMs));
    const runtimeStatus = await runtimeManager.getBotStatus(bot.id, server.owner_id);
    if (!runtimeStatus || runtimeStatus.status !== "running" || runtimeStatus.running === false) {
        const error = new Error(
            runtimeStatus?.status === "crashed"
                ? "Application process exited during startup. Check the server console logs and entry file."
                : `Application did not remain running during startup (status: ${runtimeStatus?.status || "unknown"}).`
        );
        error.code = "SERVER_STARTUP_UNSTABLE";
        throw error;
    }

    await withTransaction(async client => {
        await client.query(`
            UPDATE servers SET status = 'ready', progress = 100,
                status_message = 'Application started successfully',
                failure_message = NULL, ready_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
        `, [server.id]);
        await client.query(`
            UPDATE server_provisioning_jobs
            SET status = 'completed', locked_at = NULL, locked_by = NULL,
                last_error = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
        `, [job.job_id]);
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, job_id, phase, message, level, progress)
            VALUES ($1, $2, 'ready', 'Application started and passed runtime verification', 'success', 100)
        `, [server.id, job.job_id]);
        await client.query(`
            INSERT INTO server_notification_attempts
                (server_id, notification_type, recipient, status)
            VALUES ($1, 'ready', $2, 'queued')
            ON CONFLICT (server_id, notification_type) DO NOTHING
        `, [server.id, server.owner_email]);
    });

    if (server.source_archive_path) {
        await fs.rm(server.source_archive_path, { force: true }).catch(() => {});
    }

    console.log("[SERVER PROVISIONING] Ready:", server.id, uploaded.files, "files");
}

async function runNotifications() {
    const pending = await query(`
        SELECT n.id, n.server_id, n.recipient, n.notification_type, s.name
        FROM server_notification_attempts n
        JOIN servers s ON s.id = n.server_id
        WHERE n.notification_type IN ('created', 'ready')
          AND n.status IN ('queued', 'failed')
          AND n.attempts < 5
          AND (n.status = 'queued' OR n.updated_at < CURRENT_TIMESTAMP - INTERVAL '2 minutes')
          AND (
              (n.notification_type = 'created' AND s.status = 'awaiting_source')
              OR
              (n.notification_type = 'ready' AND s.status IN ('ready', 'running', 'stopped'))
          )
        ORDER BY n.created_at
        LIMIT 5
    `);
    for (const notification of pending.rows) {
        const claimed = await query(`
            UPDATE server_notification_attempts
            SET status = 'sending', attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
            WHERE id = $1 AND status IN ('queued', 'failed') AND attempts < 5
            RETURNING id
        `, [notification.id]);
        if (!claimed.rowCount) continue;
        try {
            const serverDetails = {
                id: notification.server_id,
                name: notification.name
            };
            if (notification.notification_type === "created") {
                await sendServerCreatedEmail(notification.recipient, serverDetails);
            } else {
                await sendServerReadyEmail(notification.recipient, serverDetails);
            }
            await query(`
                UPDATE server_notification_attempts
                SET status = 'sent', sent_at = CURRENT_TIMESTAMP,
                    last_error = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE id = $1
            `, [notification.id]);
        } catch (error) {
            await query(`
                UPDATE server_notification_attempts
                SET status = 'failed', last_error = $1,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
            `, [String(error.message || error).slice(0, 1000), notification.id]);
            console.error("[SERVER EMAIL]", notification.server_id, notification.notification_type, error.message);
        }
    }
}

async function runOnce() {
    if (busy) return;
    busy = true;
    try {
        await runNotifications().catch(error => {
            console.error("[SERVER NOTIFICATIONS]", error.message);
        });
        const job = await claimJob();
        if (!job) return;
        try {
            await processJob(job);
        } catch (error) {
            if (error.code === "ENOENT") {
                error.message = "Docker is not available on this host. A Linux host with Docker is required to install and run application servers.";
            }
            await failJob(job, error);
            if (error.deploymentId) {
                await deploymentService.markDeploymentFailed(error.deploymentId, error).catch(() => {});
            }
        }
    } catch (error) {
        console.error("[SERVER WORKER]", error.message);
    } finally {
        busy = false;
    }
}

async function start() {
    await query(`
        UPDATE server_notification_attempts
        SET status = 'failed', last_error = 'Notification worker restarted during delivery',
            updated_at = CURRENT_TIMESTAMP
        WHERE status = 'sending'
          AND updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'
    `);
    await query(`
        UPDATE server_provisioning_jobs
        SET status = 'queued', locked_at = NULL, locked_by = NULL,
            available_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE status = 'processing'
          AND locked_at < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 millisecond')
    `, [STALE_JOB_MS]);
    if (timer) return;
    timer = setInterval(runOnce, POLL_INTERVAL_MS);
    timer.unref?.();
    await runOnce();
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

module.exports = { start, stop, runOnce };
