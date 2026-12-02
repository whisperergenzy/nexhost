const crypto = require("node:crypto");
const { withTransaction, query } = require("../../database/postgres");

async function createDeployment(botId, options = {}) {
    const {
        sourceType = "upload",
        archiveHash,
        rollbackOf = null,
        gitSource = null
    } = options;

    if (!archiveHash || !/^[a-f0-9]{64}$/.test(archiveHash)) {
        throw new Error("Invalid deployment archive hash.");
    }

    if (!["upload", "git"].includes(sourceType)) {
        throw new Error("Invalid deployment source type.");
    }

    if (sourceType === "git" && (
        !gitSource ||
        typeof gitSource.repoUrl !== "string" ||
        typeof gitSource.branch !== "string" ||
        !/^[a-f0-9]{40,64}$/i.test(gitSource.commitSha || "")
    )) {
        throw new Error("Invalid Git deployment metadata.");
    }

    return withTransaction(async client => {
        const bot = await client.query(
            "SELECT id FROM bots WHERE id = $1 FOR UPDATE",
            [botId]
        );
        if (bot.rowCount !== 1) throw new Error("Bot not found.");

        const latest = await client.query(`
            SELECT COALESCE(MAX(version), 0)::int AS version
            FROM deployments
            WHERE bot_id = $1
        `, [botId]);

        const version = latest.rows[0].version + 1;
        const id = crypto.randomUUID();

        await client.query(`
            INSERT INTO deployments (
                id, bot_id, version, status, source_type,
                source_ref, rollback_of
            )
            VALUES ($1, $2, $3, 'queued', $4, $5, $6)
        `, [
            id, botId, version, sourceType,
            `sha256:${archiveHash}`, rollbackOf
        ]);

        if (sourceType === "git") {
            await client.query(`
                INSERT INTO deployment_git_sources
                    (deployment_id, repo_url, branch, commit_sha)
                VALUES ($1, $2, $3, $4)
            `, [id, gitSource.repoUrl, gitSource.branch, gitSource.commitSha]);
        }

        return {
            id,
            botId,
            version,
            status: "queued",
            sourceType,
            archiveHash,
            rollbackOf
        };
    }, { isolationLevel: "SERIALIZABLE" });
}

async function createUploadDeployment(botId, buffer) {
    const archiveHash = crypto.createHash("sha256").update(buffer).digest("hex");
    return createDeployment(botId, { sourceType: "upload", archiveHash });
}

async function createGitDeployment(botId, buffer, metadata) {
    const archiveHash = crypto.createHash("sha256").update(buffer).digest("hex");
    return createDeployment(botId, {
        sourceType: "git",
        archiveHash,
        gitSource: metadata
    });
}

async function createRollbackDeployment(botId, sourceDeployment) {
    if (!sourceDeployment || sourceDeployment.bot_id !== botId) {
        throw new Error("Invalid rollback source deployment.");
    }

    const match = String(sourceDeployment.source_ref || "")
        .match(/^sha256:([a-f0-9]{64})$/);
    if (!match) throw new Error("Source deployment has no valid archive hash.");

    return createDeployment(botId, {
        sourceType: "upload",
        archiveHash: match[1],
        rollbackOf: sourceDeployment.id
    });
}

async function markDeploymentFailed(deploymentId, error) {
    return query(`
        UPDATE deployments
        SET status = 'failed',
            finished_at = CURRENT_TIMESTAMP,
            error_message = $1
        WHERE id = $2
    `, [
        String(error?.message || error || "Deployment failed").slice(0, 1000),
        deploymentId
    ]);
}

async function listDeployments(botId) {
    const result = await query(`
        SELECT
            deployments.id,
            deployments.bot_id,
            deployments.version,
            deployments.status,
            deployments.source_type,
            deployments.source_ref,
            deployments.rollback_of,
            deployments.started_at,
            deployments.finished_at,
            deployments.error_message,
            deployments.created_at,
            git_source.repo_url,
            git_source.branch,
            git_source.commit_sha
        FROM deployments
        LEFT JOIN deployment_git_sources AS git_source
            ON git_source.deployment_id = deployments.id
        WHERE deployments.bot_id = $1
        ORDER BY deployments.version DESC
    `, [botId]);
    return result.rows;
}

module.exports = {
    createUploadDeployment,
    createGitDeployment,
    createRollbackDeployment,
    markDeploymentFailed,
    listDeployments
};
