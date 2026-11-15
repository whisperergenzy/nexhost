const crypto = require("node:crypto");
const { db } = require("../../database/db");

function createDeployment(botId, options = {}) {
    const {
        sourceType = "upload",
        archiveHash,
        rollbackOf = null,
        gitSource = null
    } = options;

    if (!archiveHash || !/^[a-f0-9]{64}$/.test(archiveHash)) {
        throw new Error("Invalid deployment archive hash.");
    }

    db.exec("BEGIN IMMEDIATE");

    try {
        const latest = db.prepare(`
            SELECT COALESCE(MAX(version), 0) AS version
            FROM deployments
            WHERE bot_id = ?
        `).get(botId);

        const version = latest.version + 1;
        const id = crypto.randomUUID();

        db.prepare(`
            INSERT INTO deployments (
                id,
                bot_id,
                version,
                status,
                source_type,
                source_ref,
                rollback_of
            )
            VALUES (?, ?, ?, 'queued', ?, ?, ?)
        `).run(
            id,
            botId,
            version,
            sourceType,
            `sha256:${archiveHash}`,
            rollbackOf
        );

        if (sourceType === "git") {
            if (
                !gitSource ||
                typeof gitSource.repoUrl !== "string" ||
                typeof gitSource.branch !== "string" ||
                !/^[a-f0-9]{40,64}$/i.test(gitSource.commitSha || "")
            ) {
                throw new Error("Invalid Git deployment metadata.");
            }

            db.prepare(
                "INSERT INTO deployment_git_sources (deployment_id, repo_url, branch, commit_sha) VALUES (?, ?, ?, ?)"
            ).run(id, gitSource.repoUrl, gitSource.branch, gitSource.commitSha);
        }

        db.exec("COMMIT");

        return {
            id,
            botId,
            version,
            status: "queued",
            sourceType,
            archiveHash,
            rollbackOf
        };

    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

function createUploadDeployment(botId, buffer) {
    const archiveHash = crypto
        .createHash("sha256")
        .update(buffer)
        .digest("hex");

    return createDeployment(botId, {
        sourceType: "upload",
        archiveHash
    });
}

function createGitDeployment(botId, buffer, metadata) {
    const archiveHash = crypto
        .createHash("sha256")
        .update(buffer)
        .digest("hex");

    return createDeployment(botId, {
        sourceType: "git",
        archiveHash,
        gitSource: metadata
    });
}

function createRollbackDeployment(botId, sourceDeployment) {
    if (!sourceDeployment || sourceDeployment.bot_id !== botId) {
        throw new Error("Invalid rollback source deployment.");
    }

    const match = String(sourceDeployment.source_ref || "")
        .match(/^sha256:([a-f0-9]{64})$/);

    if (!match) {
        throw new Error("Source deployment has no valid archive hash.");
    }

    return createDeployment(botId, {
        sourceType: "upload",
        archiveHash: match[1],
        rollbackOf: sourceDeployment.id
    });
}

function markDeploymentFailed(deploymentId, error) {
    db.prepare(`
        UPDATE deployments
        SET status = 'failed',
            finished_at = CURRENT_TIMESTAMP,
            error_message = ?
        WHERE id = ?
    `).run(
        String(error?.message || error || "Deployment failed").slice(0, 1000),
        deploymentId
    );
}

function listDeployments(botId) {
    return db.prepare(`
        SELECT
            id,
            bot_id,
            version,
            status,
            source_type,
            source_ref,
            rollback_of,
            started_at,
            finished_at,
            error_message,
            deployments.created_at,
            git_source.repo_url,
            git_source.branch,
            git_source.commit_sha
        FROM deployments
        LEFT JOIN deployment_git_sources AS git_source
            ON git_source.deployment_id = deployments.id
        WHERE deployments.bot_id = ?
        ORDER BY version DESC
    `).all(botId);
}

module.exports = {
    createUploadDeployment,
    createGitDeployment,
    createRollbackDeployment,
    markDeploymentFailed,
    listDeployments
};
