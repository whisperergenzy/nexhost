const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");

const SERVER_FIELDS = `
    id, owner_id, name, application_type, runtime, entry_file,
    source_type, source_url, source_branch, status, progress,
    status_message, failure_message, created_at, updated_at, ready_at
`;

async function createServer({ id, ownerId, name, applicationType, runtime, entryFile }) {
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid server ID.");
    return withTransaction(async client => {
        await client.query(`
            INSERT INTO servers (
                id, bot_id, owner_id, name, application_type, runtime, entry_file,
                source_type, status, progress, status_message
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,'none','queued',0,'Preparing your server workspace')
        `, [id, id, ownerId, name, applicationType, runtime, entryFile]);
        const jobId = crypto.randomUUID();
        await client.query(`
            INSERT INTO server_provisioning_jobs (id, server_id, owner_id, job_type)
            VALUES ($1, $2, $3, 'server_install')
        `, [jobId, id, ownerId]);
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, job_id, phase, message, progress)
            VALUES ($1, $2, 'queued', 'Server installation queued', 0)
        `, [id, jobId]);
        const result = await client.query(
            `SELECT ${SERVER_FIELDS} FROM servers WHERE id = $1 AND owner_id = $2`,
            [id, ownerId]
        );
        return result.rows[0];
    }, { isolationLevel: "SERIALIZABLE" });
}

async function listServers(ownerId) {
    const result = await query(`
        SELECT s.id, s.owner_id, s.name, s.application_type, s.runtime,
               s.entry_file, s.source_type, s.source_url, s.source_branch,
               COALESCE(sp.cpu_cores,
                   (SELECT NULLIF(p.features->>'cpu_limit', '')::numeric
                    FROM subscriptions sub JOIN payment_plans p ON p.id = sub.plan_id
                    WHERE sub.owner_id = s.owner_id AND sub.status IN ('trialing','active')
                      AND sub.starts_at <= CURRENT_TIMESTAMP
                      AND (sub.ends_at IS NULL OR sub.ends_at > CURRENT_TIMESTAMP)
                    ORDER BY sub.starts_at DESC, sub.created_at DESC LIMIT 1), 0.25) AS cpu_limit,
               COALESCE(sp.memory_mb,
                   (SELECT NULLIF(p.features->>'memory_limit_mb', '')::integer
                    FROM subscriptions sub JOIN payment_plans p ON p.id = sub.plan_id
                    WHERE sub.owner_id = s.owner_id AND sub.status IN ('trialing','active')
                      AND sub.starts_at <= CURRENT_TIMESTAMP
                      AND (sub.ends_at IS NULL OR sub.ends_at > CURRENT_TIMESTAMP)
                    ORDER BY sub.starts_at DESC, sub.created_at DESC LIMIT 1), 256) AS memory_limit_mb,
               COALESCE(sp.included_storage_bytes,
                   (SELECT p.storage_limit_bytes
                    FROM subscriptions sub JOIN payment_plans p ON p.id = sub.plan_id
                    WHERE sub.owner_id = s.owner_id AND sub.status IN ('trialing','active')
                      AND sub.starts_at <= CURRENT_TIMESTAMP
                      AND (sub.ends_at IS NULL OR sub.ends_at > CURRENT_TIMESTAMP)
                    ORDER BY sub.starts_at DESC, sub.created_at DESC LIMIT 1), 1073741824)
                 + COALESCE((SELECT SUM(addon.storage_gb)::bigint * 1073741824
                    FROM server_subscriptions ss2
                    JOIN server_storage_addons addon ON addon.subscription_id = ss2.id
                    WHERE ss2.server_id = s.id AND ss2.status = 'active' AND addon.status = 'active'), 0)
                 AS storage_limit_bytes,
               sp.name AS product_name,
               CASE
                   WHEN s.status IN ('ready', 'running', 'stopped') AND b.status = 'crashed' THEN 'failed'
                   WHEN s.status IN ('ready', 'running') AND b.status = 'stopped' THEN 'stopped'
                   WHEN s.status IN ('ready', 'stopped') AND b.status = 'running' THEN 'running'
                   ELSE s.status
               END AS status,
               s.progress,
               CASE
                   WHEN s.status IN ('ready', 'running', 'stopped') AND b.status = 'crashed'
                       THEN 'Application process stopped unexpectedly'
                   WHEN s.status IN ('ready', 'running') AND b.status = 'stopped'
                       THEN 'Application stopped'
                   WHEN s.status IN ('ready', 'stopped') AND b.status = 'running'
                       THEN 'Application is running'
                   ELSE s.status_message
               END AS status_message,
               s.failure_message, s.created_at, s.updated_at, s.ready_at
        FROM servers s
        JOIN bots b ON b.id = s.bot_id
        LEFT JOIN server_subscriptions ss
            ON ss.server_id = s.id AND ss.status IN ('active','past_due','grace_period')
        LEFT JOIN server_products sp ON sp.id = ss.product_id
        WHERE s.owner_id = $1
        ORDER BY s.created_at DESC
    `, [ownerId]);
    return result.rows;
}

async function getServer(serverId, ownerId) {
    const result = await query(
        `SELECT ${SERVER_FIELDS} FROM servers WHERE id = $1 AND owner_id = $2`,
        [serverId, ownerId]
    );
    return result.rows[0] || null;
}

async function getInstallation(serverId, ownerId) {
    const server = await getServer(serverId, ownerId);
    if (!server) return null;
    const events = await query(`
        SELECT id, level, phase, message, progress, created_at
        FROM server_installation_events
        WHERE server_id = $1 AND phase <> 'console-clear'
        ORDER BY created_at ASC, id ASC
    `, [serverId]);
    return { server, events: events.rows };
}

async function enqueueZipSource(serverId, ownerId, archivePath) {
    return withTransaction(async client => {
        const locked = await client.query(`
            SELECT id, status FROM servers
            WHERE id = $1 AND owner_id = $2
            FOR UPDATE
        `, [serverId, ownerId]);
        const server = locked.rows[0];
        if (!server) return null;
        let canReplaceFailedSource = false;
        if (server.status === "failed") {
            const previous = await client.query(`
                SELECT job_type, status FROM server_provisioning_jobs
                WHERE server_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE
            `, [serverId]);
            canReplaceFailedSource = previous.rows[0]?.job_type === "source_import" &&
                previous.rows[0]?.status === "failed";
        }
        if (server.status !== "awaiting_source" && !canReplaceFailedSource) {
            const error = new Error("This server is not ready to accept a source. Retry server installation first if setup failed.");
            error.code = "SERVER_SOURCE_ALREADY_SET";
            throw error;
        }

        const jobId = crypto.randomUUID();
        await client.query(`
            UPDATE servers
            SET source_type = 'zip', source_url = NULL, source_branch = NULL,
                source_archive_path = $1, source_token_iv = NULL,
                source_token_auth_tag = NULL, source_token_ciphertext = NULL,
                status = 'queued', progress = 0, failure_message = NULL,
                status_message = 'ZIP upload received; file import queued',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2 AND owner_id = $3
        `, [archivePath, serverId, ownerId]);
        await client.query(`
            INSERT INTO server_provisioning_jobs (id, server_id, owner_id)
            VALUES ($1, $2, $3)
        `, [jobId, serverId, ownerId]);
        await client.query(`
            INSERT INTO server_installation_events (server_id, job_id, phase, message, progress)
            VALUES ($1, $2, 'queued', 'Application source uploaded; provisioning queued', 0)
        `, [serverId, jobId]);
        return jobId;
    }, { isolationLevel: "SERIALIZABLE" });
}


async function enqueueGitHubSource(serverId, ownerId, sourceUrl, sourceBranch = "main", encryptedToken = null) {
    return withTransaction(async client => {
        const locked = await client.query(`
            SELECT id, status FROM servers
            WHERE id = $1 AND owner_id = $2
            FOR UPDATE
        `, [serverId, ownerId]);
        const server = locked.rows[0];
        if (!server) return null;
        let canReplaceFailedSource = false;
        if (server.status === "failed") {
            const previous = await client.query(`
                SELECT job_type, status FROM server_provisioning_jobs
                WHERE server_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE
            `, [serverId]);
            canReplaceFailedSource = previous.rows[0]?.job_type === "source_import" &&
                previous.rows[0]?.status === "failed";
        }
        if (server.status !== "awaiting_source" && !canReplaceFailedSource) {
            const error = new Error("A source can only be connected after server installation or changed after a failed source import.");
            error.code = "SERVER_SOURCE_ALREADY_SET";
            throw error;
        }
        const jobId = crypto.randomUUID();
        await client.query(`
            UPDATE servers
            SET source_type = 'github', source_url = $1, source_branch = $2,
                source_archive_path = NULL, source_token_iv = $3,
                source_token_auth_tag = $4, source_token_ciphertext = $5,
                status = 'queued', progress = 0, failure_message = NULL,
                status_message = 'GitHub repository connected; clone queued',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $6 AND owner_id = $7
        `, [
            sourceUrl, sourceBranch,
            encryptedToken?.iv || null, encryptedToken?.auth_tag || null,
            encryptedToken?.ciphertext || null, serverId, ownerId
        ]);
        await client.query(`
            INSERT INTO server_provisioning_jobs (id, server_id, owner_id)
            VALUES ($1, $2, $3)
        `, [jobId, serverId, ownerId]);
        await client.query(`
            INSERT INTO server_installation_events (server_id, job_id, phase, message, progress)
            VALUES ($1, $2, 'queued', 'GitHub repository connected; deployment queued', 0)
        `, [serverId, jobId]);
        return jobId;
    }, { isolationLevel: "SERIALIZABLE" });
}


async function getGitHubRedeploySource(serverId, ownerId) {
    const result = await query(`
        SELECT source_type, source_url, source_branch,
               source_token_iv, source_token_auth_tag, source_token_ciphertext,
               status
        FROM servers
        WHERE id = $1 AND owner_id = $2
    `, [serverId, ownerId]);
    return result.rows[0] || null;
}

async function enqueueLatestGitHubRedeploy(serverId, ownerId) {
    return withTransaction(async client => {
        const result = await client.query(`
            SELECT s.id, s.status, s.source_type, s.source_url, s.source_branch,
                   s.source_token_iv, s.source_token_auth_tag, s.source_token_ciphertext,
                   b.status AS bot_status
            FROM servers s
            JOIN bots b ON b.id = s.bot_id
            WHERE s.id = $1 AND s.owner_id = $2
            FOR UPDATE OF s, b
        `, [serverId, ownerId]);
        const server = result.rows[0];
        if (!server) return null;
        if (server.source_type !== "github" || !server.source_url) {
            const error = new Error("This server does not have a GitHub source connected.");
            error.code = "SERVER_GITHUB_SOURCE_REQUIRED";
            throw error;
        }
        if (server.bot_status !== "stopped" ||
            !["stopped", "ready", "failed"].includes(server.status)) {
            const error = new Error("Stop the server and wait for any current installation or import to finish before redeploying.");
            error.code = "SERVER_REDEPLOY_REQUIRES_STOPPED";
            throw error;
        }
        const pending = await client.query(`
            SELECT id FROM server_provisioning_jobs
            WHERE server_id = $1 AND status IN ('queued', 'processing')
            ORDER BY created_at DESC LIMIT 1
        `, [serverId]);
        if (pending.rowCount) {
            const error = new Error("A server operation is already in progress.");
            error.code = "SERVER_OPERATION_IN_PROGRESS";
            throw error;
        }
        const jobId = crypto.randomUUID();
        await client.query(`
            INSERT INTO server_provisioning_jobs (id, server_id, owner_id, job_type)
            VALUES ($1, $2, $3, 'source_import')
        `, [jobId, serverId, ownerId]);
        await client.query(`
            UPDATE servers
            SET status = 'queued', progress = 0, failure_message = NULL,
                status_message = 'Redeploying latest GitHub commit',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1 AND owner_id = $2
        `, [serverId, ownerId]);
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, job_id, phase, message, progress)
            VALUES ($1, $2, 'queued', 'Latest GitHub commit redeployment queued', 0)
        `, [serverId, jobId]);
        return {
            jobId,
            sourceUrl: server.source_url,
            branch: server.source_branch || "main"
        };
    }, { isolationLevel: "SERIALIZABLE" });
}

async function retryServer(serverId, ownerId) {
    return withTransaction(async client => {
        const serverResult = await client.query(`
            SELECT id, status FROM servers
            WHERE id = $1 AND owner_id = $2
            FOR UPDATE
        `, [serverId, ownerId]);
        const server = serverResult.rows[0];
        if (!server) return null;
        const jobResult = await client.query(`
            SELECT id, job_type, status
            FROM server_provisioning_jobs
            WHERE server_id = $1
            ORDER BY created_at DESC
            LIMIT 1
            FOR UPDATE
        `, [serverId]);
        const job = jobResult.rows[0];
        if (server.status !== "failed" || !job || job.status !== "failed" ||
            !["server_install", "source_import"].includes(job.job_type)) {
            const error = new Error("Only a failed server installation or source import can be retried.");
            error.code = "SERVER_NOT_RETRYABLE";
            throw error;
        }
        await client.query(`
            UPDATE server_provisioning_jobs
            SET status = 'queued', attempts = 0, last_error = NULL,
                available_at = CURRENT_TIMESTAMP, locked_at = NULL,
                locked_by = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
        `, [job.id]);
        await client.query(`
            UPDATE servers
            SET status = 'queued', progress = 0, failure_message = NULL,
                status_message = $1, updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
        `, [
            job.job_type === "server_install"
                ? "Server installation retry queued"
                : "Source import retry queued",
            serverId
        ]);
        await client.query(`
            INSERT INTO server_installation_events (server_id, job_id, phase, message, progress)
            VALUES ($1, $2, 'retry', 'Retry requested by server owner', 0)
        `, [serverId, job.id]);
        return { jobId: job.id, jobType: job.job_type };
    }, { isolationLevel: "SERIALIZABLE" });
}

module.exports = {
    createServer,
    listServers,
    getServer,
    getInstallation,
    enqueueZipSource,
    enqueueGitHubSource,
    enqueueLatestGitHubRedeploy,
    getGitHubRedeploySource,
    retryServer
};
