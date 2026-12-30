const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const storage = require("../../storage/paths");
const provisioning = require("../services/server-provisioning.service");
const resourceQuotaService = require("../services/resource-quota.service");
const { query, withTransaction } = require("../../database/postgres");
const runtimeManager = require("../runtimes");
const botDeletionService = require("../services/bot-deletion.service");
const botConfigService = require("../services/bot-config.service");
const github = require("../services/github-import.service");
const dependencyInstaller = require("../services/dependency-installer.service");
const ingress = require("../services/ingress.service");
const { createNotification } = require("../services/notification.service");

const APPLICATION_TYPES = new Set(["bot", "web", "api", "other"]);
const RUNTIMES = new Set(["node", "python"]);

async function recordServerActivity(ownerId, serverId, serverName, eventType, title, description = "", severity = "info") {
    try {
        await query(
            `INSERT INTO server_activity_events
                (owner_id, server_id, server_name, event_type, title, description, severity)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [ownerId, serverId || null, String(serverName || "Server").slice(0, 80),
                eventType, title, String(description || "").slice(0, 500), severity]
        );
        if (severity !== "info") {
            await createNotification({
                ownerId,
                serverId,
                serverName,
                title,
                message: description,
                severity
            });
        }
    } catch (error) {
        // Activity history must never cause an otherwise successful server
        // operation to fail if the event store is temporarily unavailable.
        console.error("[SERVER ACTIVITY]", error.message);
    }
}

async function listUptime(req, res) {
    try {
        const rangeHours = ({ "24h": 24, "7d": 168, "30d": 720 })[req.query.range] || 720;
        const result = await query(`
            WITH sample_stats AS (
                SELECT server_id,
                    COUNT(*) FILTER (WHERE state IN ('up', 'down'))::int AS observed_checks,
                    COUNT(*) FILTER (WHERE state = 'up')::int AS up_checks,
                    MAX(checked_at) AS last_checked_at
                FROM server_uptime_checks
                WHERE owner_id = $1
                  AND checked_at >= CURRENT_TIMESTAMP - ($2 * INTERVAL '1 hour')
                GROUP BY server_id
            ),
            incident_stats AS (
                SELECT server_id, COUNT(*)::int AS incident_count
                FROM server_uptime_incidents
                WHERE owner_id = $1
                  AND started_at >= CURRENT_TIMESTAMP - ($2 * INTERVAL '1 hour')
                GROUP BY server_id
            )
            SELECT s.id, s.name,
                CASE
                    WHEN b.status = 'crashed' OR s.status = 'failed' THEN 'down'
                    WHEN b.status = 'running' THEN 'up'
                    WHEN s.status = 'stopped' OR b.status = 'stopped' THEN 'paused'
                    ELSE 'unknown'
                END AS current_state,
                COALESCE(ss.observed_checks, 0) AS observed_checks,
                COALESCE(ss.up_checks, 0) AS up_checks,
                CASE WHEN COALESCE(ss.observed_checks, 0) > 0
                    THEN ROUND(100.0 * ss.up_checks / ss.observed_checks, 2)
                    ELSE NULL END AS uptime_percent,
                ss.last_checked_at,
                COALESCE(ins.incident_count, 0) AS incident_count,
                oi.started_at AS open_incident_started_at
            FROM servers s
            JOIN bots b ON b.id = s.bot_id
            LEFT JOIN sample_stats ss ON ss.server_id = s.id
            LEFT JOIN incident_stats ins ON ins.server_id = s.id
            LEFT JOIN server_uptime_incidents oi
                ON oi.server_id = s.id AND oi.owner_id = $1 AND oi.resolved_at IS NULL
            WHERE s.owner_id = $1
            ORDER BY s.created_at DESC
        `, [req.user.id, rangeHours]);

        const incidents = await query(`
            SELECT i.id, i.server_id, s.name AS server_name,
                i.started_at, i.resolved_at, i.resolution,
                CASE WHEN i.resolved_at IS NULL THEN NULL
                    ELSE GREATEST(0, EXTRACT(EPOCH FROM (i.resolved_at - i.started_at)))::bigint
                END AS duration_seconds
            FROM server_uptime_incidents i
            JOIN servers s ON s.id = i.server_id
            WHERE i.owner_id = $1
            ORDER BY i.started_at DESC
            LIMIT 20
        `, [req.user.id]);

        const bucket = rangeHours === 24 ? "hour" : "day";
        const history = await query(`
            SELECT server_id,
                date_trunc('${bucket}', checked_at) AS bucket,
                COUNT(*) FILTER (WHERE state IN ('up', 'down'))::int AS observed,
                COUNT(*) FILTER (WHERE state = 'up')::int AS up
            FROM server_uptime_checks
            WHERE owner_id = $1
              AND checked_at >= CURRENT_TIMESTAMP - ($2 * INTERVAL '1 hour')
            GROUP BY server_id, date_trunc('${bucket}', checked_at)
            ORDER BY bucket ASC
        `, [req.user.id, rangeHours]);

        return res.json({
            success: true,
            range: rangeHours === 24 ? "24h" : rangeHours === 168 ? "7d" : "30d",
            sampledEverySeconds: 60,
            bucket,
            servers: result.rows,
            incidents: incidents.rows,
            history: history.rows
        });
    } catch (error) {
        console.error("[SERVER UPTIME]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve server uptime history." });
    }
}

async function listActivity(req, res) {
    try {
        const requestedLimit = Number.parseInt(req.query.limit, 10);
        const limit = Number.isFinite(requestedLimit)
            ? Math.min(50, Math.max(1, requestedLimit))
            : 12;
        const result = await query(
            `SELECT id, server_id, server_name, event_type, title, description, severity, created_at
             FROM server_activity_events
             WHERE owner_id = $1
             ORDER BY created_at DESC, id DESC
             LIMIT $2`,
            [req.user.id, limit]
        );
        return res.json({ success: true, events: result.rows });
    } catch (error) {
        console.error("[SERVER ACTIVITY LIST]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve server activity." });
    }
}

function validateGitHubUrl(value) {
    if (typeof value !== "string" || value.length > 500) return false;
    try {
        const url = new URL(value);
        return url.protocol === "https:" &&
            url.hostname.toLowerCase() === "github.com" &&
            !url.port && !url.search && !url.hash &&
            !url.username && !url.password &&
            /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname);
    } catch {
        return false;
    }
}

function createServer(req, res) {
    (async () => {
        const {
            name,
            applicationType = "other",
            runtime = "node"
        } = req.body || {};

        if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9 _-]{2,47}$/.test(name.trim())) {
            return res.status(400).json({ success: false, message: "Server name must be 3-48 characters and use letters, numbers, spaces, underscores or hyphens." });
        }
        if (!APPLICATION_TYPES.has(applicationType)) {
            return res.status(400).json({ success: false, message: "Choose a supported application type." });
        }
        if (!RUNTIMES.has(runtime)) {
            return res.status(400).json({ success: false, message: "Choose Node.js or Python." });
        }

        const id = crypto.randomUUID();
        const entryFile = runtime === "python" ? "main.py" : "index.js";
        await resourceQuotaService.createBotRecord({
            id,
            ownerId: req.user.id,
            name: name.trim(),
            runtime,
            entryFile
        });

        let server;
        try {
            server = await provisioning.createServer({
                id,
                ownerId: req.user.id,
                name: name.trim(),
                applicationType,
                runtime,
                entryFile
            });
            await recordServerActivity(req.user.id, id, name.trim(), "server_created", "Server created", `${runtime === "python" ? "Python" : "Node.js"} · ${applicationType.toUpperCase()} · Workspace installation queued`, "success");
        } catch (error) {
            await query("DELETE FROM bots WHERE id = $1 AND owner_id = $2", [id, req.user.id]).catch(() => {});
            throw error;
        }

        return res.status(201).json({
            success: true,
            message: "Server installation has started. A confirmation email will be sent when it is complete.",
            server
        });
    })().catch(error => {
        if (["BOT_ACCOUNT_LIMIT", "PLAN_PROVISIONING_DISABLED", "SUBSCRIPTION_INACTIVE"].includes(error.code)) {
            return res.status(403).json({ success: false, message: error.message });
        }
        if (error.code === "23505") {
            return res.status(409).json({ success: false, message: "You already have a server with this name." });
        }
        console.error("[SERVER CREATE]", error.message);
        return res.status(500).json({ success: false, message: "Unable to create server." });
    });
}

async function listServers(req, res) {
    try {
        const servers = await provisioning.listServers(req.user.id);
        return res.json({ success: true, count: servers.length, servers });
    } catch (error) {
        console.error("[SERVER LIST]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve servers." });
    }
}

async function getServer(req, res) {
    try {
        const server = await provisioning.getServer(req.params.id, req.user.id);
        if (!server) return res.status(404).json({ success: false, message: "Server not found." });
        return res.json({ success: true, server });
    } catch (error) {
        console.error("[SERVER GET]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve server." });
    }
}

async function getInstallation(req, res) {
    try {
        const installation = await provisioning.getInstallation(req.params.id, req.user.id);
        if (!installation) return res.status(404).json({ success: false, message: "Server not found." });
        return res.json({ success: true, ...installation });
    } catch (error) {
        console.error("[SERVER INSTALLATION]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve installation status." });
    }
}


async function connectGitHubSource(req, res) {
    try {
        const { sourceUrl, sourceBranch = "main", sourceToken = "" } = req.body || {};
        if (!validateGitHubUrl(sourceUrl)) {
            return res.status(400).json({ success: false, message: "Enter a valid GitHub repository URL." });
        }
        if (typeof sourceBranch !== "string" ||
            !/^[A-Za-z0-9._/-]{1,120}$/.test(sourceBranch) ||
            sourceBranch.includes("..")) {
            return res.status(400).json({ success: false, message: "Invalid Git branch name." });
        }
        if (typeof sourceToken !== "string" || sourceToken.length > 500 ||
            /[\x00-\x20\x7f]/.test(sourceToken)) {
            return res.status(400).json({ success: false, message: "Invalid GitHub access token." });
        }
        // Check access with GitHub now, so a private repository without a usable
        // token is reported on the form instead of failing later in the background.
        try {
            await github.getRepositoryAccess(sourceUrl.trim(), sourceToken);
            await github.assertBranchExists(sourceUrl.trim(), sourceBranch.trim(), sourceToken);
        } catch (error) {
            if (error.code === "GITHUB_API_ERROR") {
                return res.status(400).json({
                    success: false,
                    code: "GITHUB_ACCESS",
                    field: error.needsToken ? "token" : "url",
                    message: error.message
                });
            }
            if (error.code === "GIT_BRANCH_NOT_FOUND") {
                return res.status(400).json({ success: false, code: "GIT_BRANCH_NOT_FOUND", field: "branch", message: error.message });
            }
            if (error.code === "GITHUB_UNREACHABLE") {
                return res.status(502).json({ success: false, code: "GITHUB_UNREACHABLE", message: error.message });
            }
            throw error;
        }
        const encryptedToken = sourceToken
            ? botConfigService.encryptSecret(sourceToken)
            : null;
        const jobId = await provisioning.enqueueGitHubSource(
            req.params.id, req.user.id, sourceUrl.trim(), sourceBranch.trim(), encryptedToken
        );
        if (!jobId) return res.status(404).json({ success: false, message: "Server not found." });
        const server = await provisioning.getServer(req.params.id, req.user.id);
        await recordServerActivity(req.user.id, req.params.id, server?.name, "source_github", "GitHub source connected", `${sourceUrl.trim()} · branch ${sourceBranch.trim()}`, "info");
        return res.status(202).json({ success: true, message: "Repository clone queued. The server will remain stopped until you press Start.", jobId });
    } catch (error) {
        if (error.code === "SERVER_SOURCE_ALREADY_SET") {
            return res.status(409).json({ success: false, message: error.message });
        }
        console.error("[SERVER GITHUB SOURCE]", error.message);
        return res.status(500).json({ success: false, message: "Unable to connect GitHub source." });
    }
}

async function uploadSource(req, res) {
    let archivePath;
    try {
        if (!req.file || !Buffer.isBuffer(req.file.buffer)) {
            return res.status(400).json({ success: false, message: "A ZIP archive is required." });
        }
        const signature = req.file.buffer.subarray(0, 4);
        if (signature[0] !== 0x50 || signature[1] !== 0x4b ||
            ![0x03, 0x05, 0x07].includes(signature[2]) ||
            ![0x04, 0x06, 0x08].includes(signature[3])) {
            return res.status(400).json({ success: false, message: "The uploaded file is not a valid ZIP archive." });
        }

        const server = await provisioning.getServer(req.params.id, req.user.id);
        if (!server) return res.status(404).json({ success: false, message: "Server not found." });
        if (!["awaiting_source", "failed"].includes(server.status)) {
            return res.status(409).json({ success: false, message: "This server is not waiting for a ZIP source." });
        }

        const sourceDirectory = path.join(storage.root, "server-sources");
        await fs.mkdir(sourceDirectory, { recursive: true, mode: 0o700 });
        archivePath = path.join(sourceDirectory, `${server.id}-${crypto.randomUUID()}.zip`);
        await fs.writeFile(archivePath, req.file.buffer, { flag: "wx", mode: 0o600 });

        await provisioning.enqueueZipSource(server.id, req.user.id, archivePath);
        await recordServerActivity(req.user.id, server.id, server.name, "source_zip", "Source archive uploaded", "ZIP source import queued; the server remains stopped until started.", "info");
        return res.status(202).json({ success: true, message: "ZIP upload received. File import is queued; the server will remain stopped until you press Start." });
    } catch (error) {
        if (archivePath) await fs.rm(archivePath, { force: true }).catch(() => {});
        if (error.code === "SERVER_SOURCE_ALREADY_SET") {
            return res.status(409).json({ success: false, message: error.message });
        }
        console.error("[SERVER SOURCE]", error.message);
        return res.status(500).json({ success: false, message: "Unable to store server source." });
    }
}


async function startServer(req, res) {
    try {
        const server = await provisioning.getServer(req.params.id, req.user.id);
        if (!server) return res.status(404).json({ success: false, message: "Server not found." });
        if (!["stopped", "ready"].includes(server.status) || server.source_type === "none") {
            return res.status(409).json({ success: false, message: "Connect and import your application source before starting this server." });
        }
        await query("UPDATE servers SET status = 'starting', status_message = 'Installing application dependencies before startup', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [server.id]);
        await dependencyInstaller.installDependencies(path.join(storage.bots, server.id));
        await runtimeManager.startBot(server.id, req.user.id);
        await query("UPDATE servers SET status = 'running', progress = 100, failure_message = NULL, status_message = 'Application is running', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [server.id]);
        await recordServerActivity(req.user.id, server.id, server.name, "server_started", "Server started", "Application process is running.", "success");
        return res.json({ success: true, message: "Server started." });
    } catch (error) {
        await query(`
            UPDATE servers
            SET status = 'stopped', status_message = 'Start failed. Review the error and try again.',
                failure_message = $1, updated_at = CURRENT_TIMESTAMP
            WHERE id = $2 AND owner_id = $3
        `, [String(error.message || error).slice(0, 1800), req.params.id, req.user.id]).catch(() => {});
        const failedServer = await provisioning.getServer(req.params.id, req.user.id).catch(() => null);
        await recordServerActivity(req.user.id, req.params.id, failedServer?.name, "server_start_failed", "Server start failed", String(error.message || error), "error");
        console.error("[SERVER START]", error.message);
        return res.status(409).json({ success: false, message: error.message || "Unable to start server." });
    }
}

async function stopServer(req, res) {
    try {
        const server = await provisioning.getServer(req.params.id, req.user.id);
        if (!server) return res.status(404).json({ success: false, message: "Server not found." });
        await runtimeManager.stopBot(server.id, req.user.id);
        await query("UPDATE servers SET status = 'stopped', status_message = 'Application stopped', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [server.id]);
        await recordServerActivity(req.user.id, server.id, server.name, "server_stopped", "Server stopped", "Application process was stopped.", "warning");
        return res.json({ success: true, message: "Server stopped." });
    } catch (error) {
        console.error("[SERVER STOP]", error.message);
        return res.status(409).json({ success: false, message: error.message || "Unable to stop server." });
    }
}

async function restartServer(req, res) {
    try {
        const server = await provisioning.getServer(req.params.id, req.user.id);
        if (!server) return res.status(404).json({ success: false, message: "Server not found." });
        if (!["running", "ready"].includes(server.status)) {
            return res.status(409).json({ success: false, message: "This server is not running. Use Start to launch it." });
        }
        await runtimeManager.stopBot(server.id, req.user.id).catch(() => {});
        await runtimeManager.startBot(server.id, req.user.id);
        await query("UPDATE servers SET status = 'running', failure_message = NULL, status_message = 'Application restarted successfully', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [server.id]);
        await recordServerActivity(req.user.id, server.id, server.name, "server_restarted", "Server restarted", "Application process restarted successfully.", "success");
        return res.json({ success: true, message: "Server restarted." });
    } catch (error) {
        console.error("[SERVER RESTART]", error.message);
        return res.status(409).json({ success: false, message: error.message || "Unable to restart server." });
    }
}



async function getIngress(req, res) {
    try {
        const row = await ingress.getForOwner(req.params.id, req.user.id);
        if (!row) return res.status(404).json({ success: false, message: "Server not found." });
        return res.json({ success: true, ingress: ingress.describe(row) });
    } catch (error) {
        console.error("[INGRESS GET]", error.message);
        return res.status(500).json({ success: false, message: "Unable to load the web address settings." });
    }
}

async function updateIngress(req, res) {
    try {
        const body = req.body || {};
        const changes = {};
        if (body.appPort !== undefined) changes.appPort = body.appPort;
        if (body.publicEnabled !== undefined) {
            if (typeof body.publicEnabled !== "boolean") return res.status(400).json({ success: false, message: "publicEnabled must be true or false." });
            changes.publicEnabled = body.publicEnabled;
        }
        const row = await ingress.update(req.params.id, req.user.id, changes);
        if (!row) return res.status(404).json({ success: false, message: "Server not found." });
        const info = ingress.describe(row);
        return res.json({
            success: true,
            ingress: info,
            restartRequired: row.bot_status === "running" && changes.appPort !== undefined,
            message: row.bot_status === "running" && changes.appPort !== undefined
                ? "Saved. Restart the server to apply the new port."
                : "Saved."
        });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ success: false, message: error.message });
        console.error("[INGRESS UPDATE]", error.message);
        return res.status(500).json({ success: false, message: "Unable to save the web address settings." });
    }
}

async function retryServer(req, res) {
    try {
        const result = await provisioning.retryServer(req.params.id, req.user.id);
        if (!result) return res.status(404).json({ success: false, message: "Server not found." });
        const server = await provisioning.getServer(req.params.id, req.user.id);
        await recordServerActivity(req.user.id, req.params.id, server?.name, "server_retry", "Retry queued", result.jobType === "server_install" ? "Server installation retry queued." : "Source import retry queued.", "info");
        return res.status(202).json({ success: true, message: result.jobType === "server_install" ? "Server installation retry queued." : "Source import retry queued." });
    } catch (error) {
        const status = error.code === "SERVER_NOT_RETRYABLE" ? 409 : 500;
        return res.status(status).json({ success: false, message: error.message || "Unable to retry server installation." });
    }
}

async function renameServer(req, res) {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const hasInvalidCharacter = name.includes("/") ||
        name.includes("\\") ||
        Array.from(name).some(character => {
            const code = character.charCodeAt(0);
            return code < 32 || code === 127;
        });
    if (name.length < 3 || name.length > 80 || hasInvalidCharacter) {
        return res.status(400).json({
            success: false,
            message: "Server name must be 3–80 characters and cannot contain path separators or control characters."
        });
    }

    try {
        const server = await withTransaction(async client => {
            const existing = await client.query(
                "SELECT id, bot_id FROM servers WHERE id = $1 AND owner_id = $2 FOR UPDATE",
                [req.params.id, req.user.id]
            );
            const current = existing.rows[0];
            if (!current) return null;

            const botResult = await client.query(
                "UPDATE bots SET name = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND owner_id = $3 RETURNING id",
                [name, current.bot_id, req.user.id]
            );
            if (!botResult.rowCount) {
                const error = new Error("Server application record was not found.");
                error.code = "SERVER_BOT_RECORD_MISSING";
                throw error;
            }

            const result = await client.query(
                "UPDATE servers SET name = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND owner_id = $3 RETURNING id, name",
                [name, req.params.id, req.user.id]
            );
            return result.rows[0] || null;
        });

        if (!server) {
            return res.status(404).json({
                success: false,
                message: "Server not found."
            });
        }

        await recordServerActivity(req.user.id, server.id, server.name, "server_renamed", "Server renamed", `New name: ${server.name}`, "success");
        return res.json({
            success: true,
            message: "Server renamed.",
            server
        });
    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "You already have a server with that name. Choose a different name."
            });
        }
        if (error.code === "SERVER_BOT_RECORD_MISSING") {
            console.error("[SERVER RENAME]", error.message);
            return res.status(409).json({
                success: false,
                message: "This server's application record is inconsistent. Contact support before retrying."
            });
        }
        console.error("[SERVER RENAME]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to rename server."
        });
    }
}

async function deleteServer(req, res) {
    try {
        const server = await provisioning.getServer(req.params.id, req.user.id);
        if (!server) return res.status(404).json({ success: false, message: "Server not found." });
        const result = await botDeletionService.deleteBot(server.id, req.user.id);
        await recordServerActivity(req.user.id, server.id, server.name, "server_deleted", "Server deleted", result.cleanupPending ? "Server removed; temporary storage cleanup remains pending." : "Server and its managed files were deleted.", "warning");
        return res.json({
            success: true,
            message: result.cleanupPending
                ? "Server deleted. Temporary cleanup remains pending."
                : "Server deleted successfully.",
            cleanupPending: result.cleanupPending
        });
    } catch (error) {
        console.error("[SERVER DELETE]", error.message);
        if (error.message === "Bot not found.") {
            return res.status(404).json({ success: false, message: "Server not found." });
        }
        if (error.code === "BOT_DELETE_CONFLICT") {
            return res.status(409).json({ success: false, message: error.message });
        }
        return res.status(500).json({ success: false, message: "Unable to safely delete server." });
    }
}

function backupFailure(res, error, label) {
    const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (status >= 500) console.error(label, error.message);
    return res.status(status).json({ success: false, code: error.code, message: status >= 500 ? "The backup request failed." : error.message });
}

async function listBackups(req, res) {
    try { return res.json({ success: true, ...(await require("../services/server-backup.service").listBackups(req.params.id, req.user.id)) }); }
    catch (error) { return backupFailure(res, error, "[BACKUPS LIST]"); }
}
async function createBackup(req, res) {
    try { return res.status(201).json({ success: true, backup: await require("../services/server-backup.service").createBackup(req.params.id, req.user.id, "manual") }); }
    catch (error) { return backupFailure(res, error, "[BACKUP CREATE]"); }
}
async function downloadBackup(req, res) {
    try {
        const file = await require("../services/server-backup.service").getBackupFile(req.params.id, req.user.id, req.params.backupId);
        return res.download(file.filePath, file.downloadName);
    } catch (error) { return backupFailure(res, error, "[BACKUP DOWNLOAD]"); }
}
async function restoreBackup(req, res) {
    try { await require("../services/server-backup.service").restoreBackup(req.params.id, req.user.id, req.params.backupId); return res.json({ success: true, message: "Backup restored." }); }
    catch (error) { return backupFailure(res, error, "[BACKUP RESTORE]"); }
}
async function deleteBackup(req, res) {
    try { await require("../services/server-backup.service").deleteBackup(req.params.id, req.user.id, req.params.backupId); return res.json({ success: true }); }
    catch (error) { return backupFailure(res, error, "[BACKUP DELETE]"); }
}


module.exports = {
    getIngress,
    updateIngress,
    listBackups,
    createBackup,
    downloadBackup,
    restoreBackup,
    deleteBackup,
    createServer,
    listServers,
    listActivity,
    listUptime,
    getServer,
    getInstallation,
    connectGitHubSource,
    uploadSource,
    startServer,
    stopServer,
    restartServer,
    deleteServer,
    retryServer,
    renameServer
};
