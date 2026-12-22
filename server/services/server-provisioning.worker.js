const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const { downloadGitHubRepository } = require("./github-import.service");
const deploymentService = require("./deployment.service");
const { uploadBotArchive } = require("./bot-upload.service");
const { sendServerReadyEmail, sendServerCreatedEmail } = require("./email.service");
const botConfigService = require("./bot-config.service");
const storage = require("../../storage/paths");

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
        const updated = await client.query(`
                UPDATE servers SET status = $1, progress = $2,
                    status_message = $3, updated_at = CURRENT_TIMESTAMP
                WHERE id = $4
                  AND EXISTS (
                      SELECT 1 FROM users
                      WHERE users.id = servers.owner_id
                        AND users.banned_at IS NULL
                        AND users.deletion_pending = 0
                  )
                RETURNING id
            `, [status, progress, message, serverId]);
            if (!updated.rowCount) throw new Error("Account is suspended or deleting; provisioning has been stopped.");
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
            SELECT j.id AS job_id, j.server_id, j.job_type
            FROM server_provisioning_jobs j
            JOIN servers s ON s.id = j.server_id
            JOIN users u ON u.id = s.owner_id
            WHERE j.status = 'queued' AND j.available_at <= CURRENT_TIMESTAMP
              AND u.banned_at IS NULL AND u.deletion_pending = 0
            ORDER BY j.created_at
            FOR UPDATE OF j SKIP LOCKED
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
    const message = String(error?.message || error || "Operation failed").slice(0, 1800);
    const failedStatus = job.job_type === "server_install" ? "Server installation failed" : "Source import failed";
    await withTransaction(async client => {
        await client.query(`
            UPDATE servers SET status = 'failed', progress = 0,
                status_message = $1, failure_message = $2,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $3
        `, [failedStatus, message, job.server_id]);
        await client.query(`
            UPDATE bots SET status = 'stopped', updated_at = CURRENT_TIMESTAMP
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
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, job_id, phase, message, level, progress)
            VALUES ($1, $2, 'failed', $3, 'error', 0)
        `, [job.server_id, job.job_id, message]);
        const serverResult = await client.query(
            "SELECT owner_id, name FROM servers WHERE id = $1",
            [job.server_id]
        );
        const server = serverResult.rows[0];
        if (server) {
            await client.query(`
                INSERT INTO server_activity_events
                    (owner_id, server_id, server_name, event_type, title, description, severity)
                VALUES ($1, $2, $3, 'provisioning_failed', $4, $5, 'error')
            `, [server.owner_id, job.server_id, server.name, failedStatus, message.slice(0, 500)]);
        }
    });
    console.error("[SERVER WORKER]", job.job_type, job.server_id, "failed:", message);
}

async function loadServerForJob(serverId) {
    const result = await query(`
        SELECT s.*, b.owner_id AS bot_owner_id, b.name AS bot_name,
               b.runtime AS bot_runtime, b.entry_file AS bot_entry_file,
               u.email AS owner_email
        FROM servers s
        JOIN bots b ON b.id = s.bot_id
        JOIN users u ON u.id = s.owner_id
        WHERE s.id = $1
          AND u.banned_at IS NULL
          AND u.deletion_pending = 0
    `, [serverId]);
    const server = result.rows[0];
    if (!server) throw new Error("Server or associated runtime record no longer exists.");
    return server;
}

async function completeJob(job, serverId, status, message) {
    await withTransaction(async client => {
        const updated = await client.query(`
                UPDATE servers SET status = $1, progress = 100,
                    status_message = $2, failure_message = NULL,
                    ready_at = CASE WHEN $1 = 'awaiting_source' THEN CURRENT_TIMESTAMP ELSE ready_at END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $3
                  AND EXISTS (
                      SELECT 1 FROM users
                      WHERE users.id = servers.owner_id
                        AND users.banned_at IS NULL
                        AND users.deletion_pending = 0
                  )
                RETURNING id
            `, [status, message, serverId]);
            if (!updated.rowCount) throw new Error("Account is suspended or deleting; provisioning has been stopped.");
        await client.query(`
            UPDATE server_provisioning_jobs
            SET status = 'completed', locked_at = NULL, locked_by = NULL,
                last_error = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
        `, [job.job_id]);
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, job_id, phase, message, level, progress)
            VALUES ($1, $2, 'completed', $3, 'success', 100)
        `, [serverId, job.job_id, message]);
        const serverResult = await client.query(
            "SELECT owner_id, name FROM servers WHERE id = $1",
            [serverId]
        );
        const server = serverResult.rows[0];
        if (server) {
            const isServerReady = status === "awaiting_source";
            await client.query(`
                INSERT INTO server_activity_events
                    (owner_id, server_id, server_name, event_type, title, description, severity)
                VALUES ($1, $2, $3, $4, $5, $6, 'success')
            `, [
                server.owner_id,
                serverId,
                server.name,
                isServerReady ? "server_ready" : "source_imported",
                isServerReady ? "Server installation completed" : "Application source imported",
                String(message).slice(0, 500)
            ]);
        }
    });
}

async function processServerInstall(job) {
    const server = await loadServerForJob(job.server_id);
    await setPhase(server.id, job.job_id, "provisioning", 20, "Preparing isolated server storage");
    const directories = [
        storage.bots,
        storage.snapshots,
        storage.logs,
        require("node:path").join(storage.bots, server.bot_id),
        require("node:path").join(storage.snapshots, server.bot_id)
    ];
    for (let index = 0; index < directories.length; index++) {
        await fs.mkdir(directories[index], { recursive: true, mode: 0o700 });
        const progress = 20 + Math.round(((index + 1) / directories.length) * 65);
        await setPhase(server.id, job.job_id, "installing", progress,
            index < 3 ? "Preparing persistent storage" : "Preparing isolated server workspace");
    }
    const checkFile = require("node:path").join(storage.bots, server.bot_id, ".nexhost-write-check");
    await fs.writeFile(checkFile, "ok", { flag: "w", mode: 0o600 });
    await fs.rm(checkFile, { force: true });
    await query("UPDATE bots SET status = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [server.bot_id]);
    await completeJob(job, server.id, "awaiting_source",
        "Server installation completed. Connect a GitHub repository or upload a ZIP to add your application.");
    await query(`
        INSERT INTO server_notification_attempts (server_id, notification_type, recipient, status)
        VALUES ($1, 'created', $2, 'queued')
        ON CONFLICT (server_id, notification_type) DO NOTHING
    `, [server.id, server.owner_email]);
    console.log("[SERVER INSTALL] Workspace ready:", server.id);
}

async function processSourceImport(job) {
    const server = await loadServerForJob(job.server_id);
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
        await setPhase(server.id, job.job_id, "provisioning", 10, "Connecting to GitHub and downloading repository");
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
            githubToken,
            async (downloadedBytes, totalBytes) => {
                const ratio = totalBytes > 0
                    ? Math.min(1, downloadedBytes / totalBytes)
                    : Math.min(0.9, downloadedBytes / (25 * 1024 * 1024));
                const progress = 10 + Math.round(ratio * 18);
                await setPhase(
                    server.id,
                    job.job_id,
                    "provisioning",
                    progress,
                    totalBytes > 0
                        ? `Downloading GitHub repository (${Math.round(ratio * 100)}%)`
                        : "Downloading GitHub repository"
                );
            }
        );
        archive = imported.buffer;
        gitMetadata = imported;
        await setPhase(server.id, job.job_id, "provisioning", 30, "Repository downloaded. Preparing application files");
    } else if (server.source_type === "zip" && server.source_archive_path) {
        await setPhase(server.id, job.job_id, "provisioning", 10, "Reading uploaded ZIP archive");
        archive = await fs.readFile(server.source_archive_path);
    } else {
        throw new Error("No valid GitHub repository or ZIP source was provided.");
    }

    await setPhase(server.id, job.job_id, "installing", 45, "Extracting files and checking the application entry file");
    const deployment = gitMetadata
        ? await deploymentService.createGitDeployment(bot.id, archive, {
            repoUrl: gitMetadata.repoUrl,
            branch: gitMetadata.branch,
            commitSha: gitMetadata.commitSha
        })
        : await deploymentService.createUploadDeployment(bot.id, archive);
    const uploaded = await uploadBotArchive(bot, archive, deployment, {
        stripRoot: Boolean(gitMetadata),
        requireEntryFile: false,
        installDependencies: false,
        onProgress: async (processed, total) => {
            const ratio = Math.min(1, processed / Math.max(1, total));
            const progress = 45 + Math.round(ratio * 40);
            await setPhase(
                server.id,
                job.job_id,
                "installing",
                progress,
                `Importing application files (${processed} of ${total})`
            );
        }
    });
    if (uploaded.entryFile && uploaded.entryFile !== bot.entry_file) {
        await query("UPDATE bots SET entry_file = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [uploaded.entryFile, bot.id]);
        await query("UPDATE servers SET entry_file = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [uploaded.entryFile, server.id]);
    }
    await query(`
        UPDATE deployments
        SET status = 'stopped', finished_at = CURRENT_TIMESTAMP
        WHERE id = $1
    `, [deployment.id]);
    await query("UPDATE bots SET status = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [bot.id]);
    if (gitMetadata?.commitSha) {
        // The first clone is the deployed commit shown in the Git Deployments workspace.
        await query(`
            INSERT INTO server_git_settings (bot_id, deployed_deployment_id, deployed_commit_sha)
            VALUES ($1, $2, $3)
            ON CONFLICT (bot_id) DO UPDATE SET
                deployed_deployment_id = EXCLUDED.deployed_deployment_id,
                deployed_commit_sha = EXCLUDED.deployed_commit_sha,
                updated_at = CURRENT_TIMESTAMP
        `, [bot.id, deployment.id, gitMetadata.commitSha]);
    }
    await completeJob(job, server.id, "stopped",
        "Source imported successfully. Your application is stopped. Press Start when you are ready to run it.");
    if (server.source_archive_path) {
        await fs.rm(server.source_archive_path, { force: true }).catch(() => {});
    }
    console.log("[SOURCE IMPORT] Files imported:", server.id, uploaded.files, "files");
}

async function processJob(job) {
    if (job.job_type === "server_install") return processServerInstall(job);
    if (job.job_type === "source_import") return processSourceImport(job);
    throw new Error(`Unsupported server job type: ${job.job_type}`);
}

async function runNotifications() {
    const pending = await query(`
        SELECT n.id, n.server_id, n.recipient, n.notification_type, s.name
        FROM server_notification_attempts n
        JOIN servers s ON s.id = n.server_id
        JOIN users u ON u.id = s.owner_id
        WHERE u.banned_at IS NULL
          AND u.deletion_pending = 0
          AND n.notification_type IN ('created', 'ready')
          AND n.status IN ('queued', 'failed')
          AND n.attempts < 5
          AND (n.status = 'queued' OR n.updated_at < CURRENT_TIMESTAMP - INTERVAL '2 minutes')
          AND (
              (n.notification_type = 'created' AND s.ready_at IS NOT NULL)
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
