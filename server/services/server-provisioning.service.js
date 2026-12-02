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
                source_type, status, status_message
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,'none','awaiting_source','Server created; connect a source when you are ready')
        `, [id, id, ownerId, name, applicationType, runtime, entryFile]);
        await client.query(`
            INSERT INTO server_installation_events
                (server_id, phase, message, progress)
            VALUES ($1, 'created', 'Server environment created. No application source is connected yet.', 0)
        `, [id]);
        await client.query(`
            INSERT INTO server_notification_attempts
                (server_id, notification_type, recipient, status)
            SELECT $1, 'created', email, 'queued'
            FROM users WHERE id = $2
            ON CONFLICT (server_id, notification_type) DO NOTHING
        `, [id, ownerId]);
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
        WHERE server_id = $1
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
        if (server.status !== "awaiting_source") {
            const error = new Error("This server is not waiting for a ZIP source.");
            error.code = "SERVER_SOURCE_ALREADY_SET";
            throw error;
        }

        const jobId = crypto.randomUUID();
        await client.query(`
            UPDATE servers
            SET source_type = 'zip', source_archive_path = $1, status = 'queued',
                status_message = 'Source uploaded; waiting for provisioning worker',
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
        if (server.status !== "awaiting_source") {
            const error = new Error("A source is already connected or deployment has started.");
            error.code = "SERVER_SOURCE_ALREADY_SET";
            throw error;
        }
        const jobId = crypto.randomUUID();
        await client.query(`
            UPDATE servers
            SET source_type = 'github', source_url = $1, source_branch = $2,
                source_token_iv = $3, source_token_auth_tag = $4,
                source_token_ciphertext = $5,
                status = 'queued', status_message = 'GitHub source connected; deployment queued',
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

module.exports = {
    createServer,
    listServers,
    getServer,
    getInstallation,
    enqueueZipSource,
    enqueueGitHubSource
};
