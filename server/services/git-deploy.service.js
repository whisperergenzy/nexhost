"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { query, withTransaction } = require("../../database/postgres");
const storage = require("../../storage/paths");
const botConfigService = require("./bot-config.service");
const githubClient = require("./github-import.service");
const gitFiles = require("./git-deploy-files.service");
const lifecycleLock = require("../middleware/bot-lifecycle-lock");
const { createNotification } = require("./notification.service");
const {
    validateBranchName,
    normalizeFolder,
    folderToSubpath,
    validateCommitReference,
    parseGitHubRepository,
    shortSha,
    validateGitHubUrl
} = require("./git-validation");

const ACTIVE_STATUSES = ["queued", "installing", "starting"];
const SUCCESS_STATUSES = ["succeeded", "stopped", "running"];
const DEPLOYABLE_SERVER_STATUSES = ["stopped", "ready", "running", "failed"];
const STALE_DEPLOYMENT_MINUTES = 30;

// ---------------------------------------------------------------------------
// Runtime control. Resolved lazily so importing this module never starts or
// even loads a process runtime; tests replace it entirely.
// ---------------------------------------------------------------------------

const defaultRuntime = {
    async isRunning(botId, ownerId) {
        const manager = require("./process-manager");
        const status = await manager.getBotStatus(botId, ownerId);
        return status?.status === "running";
    },

    async stop(botId, ownerId) {
        const manager = require("./process-manager");
        await manager.stopBot(botId, ownerId);
    },

    async start(botId, ownerId) {
        const manager = require("./process-manager");
        const dependencyInstaller = require("./dependency-installer.service");
        await dependencyInstaller.installDependencies(path.join(storage.bots, botId));
        await manager.startBot(botId, ownerId);
    }
};

let dependencies = {
    github: githubClient,
    files: gitFiles,
    runtime: defaultRuntime
};

// Test seam: replace external collaborators (GitHub, filesystem engine, process
// runtime). Returns a function that restores the previous set.
function setDependencies(overrides) {
    const previous = dependencies;
    dependencies = { ...dependencies, ...overrides };
    return () => { dependencies = previous; };
}

function typedError(code, message, status) {
    const error = new Error(message);
    error.code = code;
    if (status) error.status = status;
    return error;
}

function redact(value, token) {
    let text = String(value || "");
    if (token) text = text.split(token).join("[redacted]");
    return text
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}\b/g, "[redacted]")
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
}

function decryptToken(row) {
    if (!row?.source_token_ciphertext) return "";
    return botConfigService.decryptSecret({
        iv: row.source_token_iv,
        auth_tag: row.source_token_auth_tag,
        ciphertext: row.source_token_ciphertext
    });
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

async function loadContext(botId, ownerId) {
    const result = await query(`
        SELECT b.id AS bot_id, b.owner_id, b.name AS bot_name, b.runtime,
               b.entry_file, b.status AS bot_status,
               s.id AS server_id, s.status AS server_status, s.source_type,
               s.source_url, s.source_branch,
               s.source_token_iv, s.source_token_auth_tag, s.source_token_ciphertext,
               u.email AS owner_email
        FROM bots b
        JOIN servers s ON s.bot_id = b.id AND s.owner_id = b.owner_id
        JOIN users u ON u.id = b.owner_id
        WHERE b.id = $1 AND ($2::text IS NULL OR b.owner_id = $2)
    `, [botId, ownerId || null]);
    const row = result.rows[0];
    if (!row) throw typedError("GIT_SERVER_NOT_FOUND", "Server not found.", 404);
    return row;
}

function assertGitConnected(ctx) {
    if (ctx.source_type !== "github" || !ctx.source_url) {
        throw typedError("GIT_NOT_CONNECTED", "Connect a GitHub repository before using Git deployments.", 409);
    }
}

const DEFAULT_SETTINGS = Object.freeze({
    folder: "/",
    auto_deploy: false,
    show_on_github: false,
    restart_after_deploy: false,
    start_if_offline: false,
    webhook_secret_ciphertext: null,
    deployed_deployment_id: null,
    deployed_commit_sha: null,
    pending_commit_sha: null
});

async function getSettingsRow(botId, client) {
    const runner = client || { query };
    const result = await runner.query("SELECT * FROM server_git_settings WHERE bot_id = $1", [botId]);
    return result.rows[0] || { bot_id: botId, ...DEFAULT_SETTINGS };
}

function publicSettings(ctx, row) {
    return {
        branch: ctx.source_branch || "main",
        folder: row.folder || "/",
        autoDeploy: Boolean(row.auto_deploy),
        showOnGitHub: Boolean(row.show_on_github),
        restartAfterDeploy: Boolean(row.restart_after_deploy),
        startIfOffline: Boolean(row.start_if_offline)
    };
}

function mapDeployment(row, currentDeploymentId) {
    const started = row.started_at ? new Date(row.started_at).getTime() : null;
    const finished = row.finished_at ? new Date(row.finished_at).getTime() : null;
    const status = row.status === "stopped" || row.status === "running" ? "succeeded" : row.status;
    return {
        id: row.id,
        version: row.version,
        status,
        trigger: row.trigger_type,
        commitSha: row.commit_sha || null,
        shortSha: shortSha(row.commit_sha),
        commitMessage: row.commit_message || null,
        author: row.commit_author || null,
        committedAt: row.committed_at || null,
        branch: row.branch || null,
        folder: row.folder || "/",
        initiatedBy: row.initiated_by_label || null,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        durationMs: started !== null && finished !== null && finished >= started ? finished - started : null,
        rollbackOf: row.rollback_of || null,
        error: row.error_message || null,
        warning: row.warning_message || null,
        restartAction: row.restart_action || null,
        githubStatusError: row.status_publish_error || null,
        isCurrent: Boolean(currentDeploymentId) && row.id === currentDeploymentId
    };
}

const DEPLOYMENT_SELECT = `
    SELECT d.id, d.version, d.status, d.trigger_type, d.initiated_by_label,
           d.created_at, d.started_at, d.finished_at, d.rollback_of,
           d.error_message, d.warning_message, d.restart_action,
           gs.commit_sha, gs.commit_message, gs.commit_author, gs.committed_at,
           gs.branch, gs.folder, gs.status_publish_error
    FROM deployments d
    JOIN deployment_git_sources gs ON gs.deployment_id = d.id
`;

async function listHistory(botId, ownerId, limit = 50) {
    const ctx = await loadContext(botId, ownerId);
    const settings = await getSettingsRow(ctx.bot_id);
    const result = await query(`
        ${DEPLOYMENT_SELECT}
        WHERE d.bot_id = $1 AND d.source_type = 'git'
        ORDER BY d.version DESC
        LIMIT $2
    `, [ctx.bot_id, Math.min(200, Math.max(1, Number(limit) || 50))]);
    return result.rows.map(row => mapDeployment(row, settings.deployed_deployment_id));
}

async function getDeployment(botId, ownerId, deploymentId) {
    const ctx = await loadContext(botId, ownerId);
    const settings = await getSettingsRow(ctx.bot_id);
    const result = await query(`
        ${DEPLOYMENT_SELECT}
        WHERE d.bot_id = $1 AND d.id = $2 AND d.source_type = 'git'
    `, [ctx.bot_id, deploymentId]);
    if (!result.rowCount) throw typedError("GIT_DEPLOYMENT_NOT_FOUND", "Deployment not found.", 404);
    return mapDeployment(result.rows[0], settings.deployed_deployment_id);
}

async function isBusy(botId) {
    const result = await query(`
        SELECT 1 FROM deployments
        WHERE bot_id = $1 AND source_type = 'git'
          AND status = ANY($2::text[])
          AND created_at > CURRENT_TIMESTAMP - make_interval(mins => $3)
        LIMIT 1
    `, [botId, ACTIVE_STATUSES, STALE_DEPLOYMENT_MINUTES]);
    return result.rowCount > 0;
}

async function getOverview(botId, ownerId) {
    const ctx = await loadContext(botId, ownerId);
    const row = await getSettingsRow(ctx.bot_id);

    if (ctx.source_type !== "github" || !ctx.source_url) {
        return {
            connected: false,
            serverStatus: ctx.server_status,
            message: "No Git repository is connected to this server."
        };
    }

    const repository = parseGitHubRepository(ctx.source_url);
    const history = await listHistory(ctx.bot_id, ownerId, 1);
    const current = row.deployed_deployment_id
        ? await getDeployment(ctx.bot_id, ownerId, row.deployed_deployment_id).catch(() => null)
        : null;

    return {
        connected: true,
        provider: "github",
        repository: {
            owner: repository.owner,
            name: repository.repo,
            fullName: repository.fullName,
            url: `https://github.com/${repository.fullName}`
        },
        settings: publicSettings(ctx, row),
        tokenConfigured: Boolean(ctx.source_token_ciphertext),
        webhook: {
            path: `/api/webhooks/git/${ctx.bot_id}`,
            secretConfigured: Boolean(row.webhook_secret_ciphertext),
            publicUrl: process.env.NEXHOST_PUBLIC_URL
                ? `${process.env.NEXHOST_PUBLIC_URL.replace(/\/+$/, "")}/api/webhooks/git/${ctx.bot_id}`
                : null
        },
        current,
        last: history[0] || null,
        busy: await isBusy(ctx.bot_id),
        serverStatus: ctx.server_status,
        startupFile: ctx.entry_file
    };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function requireBoolean(value, label) {
    if (typeof value !== "boolean") throw typedError("GIT_VALIDATION", `${label} must be true or false.`, 400);
    return value;
}

function generateWebhookSecret() {
    return crypto.randomBytes(32).toString("hex");
}

async function updateSettings(botId, ownerId, input = {}) {
    const ctx = await loadContext(botId, ownerId);
    assertGitConnected(ctx);
    const existing = await getSettingsRow(ctx.bot_id);

    const next = {
        branch: ctx.source_branch || "main",
        folder: existing.folder || "/",
        autoDeploy: Boolean(existing.auto_deploy),
        showOnGitHub: Boolean(existing.show_on_github),
        restartAfterDeploy: Boolean(existing.restart_after_deploy),
        startIfOffline: Boolean(existing.start_if_offline)
    };

    try {
        if (input.branch !== undefined) next.branch = validateBranchName(input.branch);
        if (input.folder !== undefined) next.folder = normalizeFolder(input.folder);
    } catch (error) {
        throw typedError("GIT_VALIDATION", error.message, 400);
    }
    if (input.autoDeploy !== undefined) next.autoDeploy = requireBoolean(input.autoDeploy, "Deploy on every push");
    if (input.showOnGitHub !== undefined) next.showOnGitHub = requireBoolean(input.showOnGitHub, "Show deployments on GitHub");
    if (input.restartAfterDeploy !== undefined) next.restartAfterDeploy = requireBoolean(input.restartAfterDeploy, "Restart after deploying");
    if (input.startIfOffline !== undefined) next.startIfOffline = requireBoolean(input.startIfOffline, "Start if offline");

    const token = decryptToken(ctx);

    const branchChanged = next.branch !== (ctx.source_branch || "main");
    const folderChanged = next.folder !== (existing.folder || "/");

    // Repository access, branch and folder are verified against GitHub using
    // the token saved when the repository was connected before anything is persisted.
    try {
        if (branchChanged || folderChanged) {
            await dependencies.github.getRepositoryAccess(ctx.source_url, token);
        }
        if (branchChanged) {
            await dependencies.github.assertBranchExists(ctx.source_url, next.branch, token);
        }
        if (branchChanged || folderChanged) {
            const exists = await dependencies.github.folderExists(
                ctx.source_url, next.branch, folderToSubpath(next.folder), token
            );
            if (!exists) {
                throw typedError(
                    "GIT_FOLDER_NOT_FOUND",
                    `The folder "${next.folder}" does not exist on branch "${next.branch}".`,
                    400
                );
            }
        }
    } catch (error) {
        if (error.status) throw error;
        throw typedError(error.code || "GIT_VERIFY_FAILED", redact(error.message, token), 400);
    }

    if (next.showOnGitHub && !token) {
        throw typedError(
            "GIT_TOKEN_REQUIRED",
            "Showing deployments on GitHub needs a GitHub access token with permission to write deployments and commit statuses.",
            409
        );
    }

    let newSecret = null;
    let secretColumns = null;
    if (next.autoDeploy && !existing.webhook_secret_ciphertext) {
        newSecret = generateWebhookSecret();
        const encrypted = botConfigService.encryptSecret(newSecret);
        secretColumns = [encrypted.iv, encrypted.auth_tag, encrypted.ciphertext];
    }

    await withTransaction(async client => {
        await client.query(`
            INSERT INTO server_git_settings
                (bot_id, folder, auto_deploy, show_on_github, restart_after_deploy, start_if_offline,
                 webhook_secret_iv, webhook_secret_auth_tag, webhook_secret_ciphertext)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (bot_id) DO UPDATE SET
                folder = EXCLUDED.folder,
                auto_deploy = EXCLUDED.auto_deploy,
                show_on_github = EXCLUDED.show_on_github,
                restart_after_deploy = EXCLUDED.restart_after_deploy,
                start_if_offline = EXCLUDED.start_if_offline,
                webhook_secret_iv = COALESCE(EXCLUDED.webhook_secret_iv, server_git_settings.webhook_secret_iv),
                webhook_secret_auth_tag = COALESCE(EXCLUDED.webhook_secret_auth_tag, server_git_settings.webhook_secret_auth_tag),
                webhook_secret_ciphertext = COALESCE(EXCLUDED.webhook_secret_ciphertext, server_git_settings.webhook_secret_ciphertext),
                pending_commit_sha = CASE WHEN EXCLUDED.auto_deploy THEN server_git_settings.pending_commit_sha ELSE NULL END,
                updated_at = CURRENT_TIMESTAMP
        `, [
            ctx.bot_id, next.folder, next.autoDeploy, next.showOnGitHub,
            next.restartAfterDeploy, next.startIfOffline,
            secretColumns?.[0] || null, secretColumns?.[1] || null, secretColumns?.[2] || null
        ]);

        if (branchChanged) {
            await client.query(
                "UPDATE servers SET source_branch = $1, updated_at = CURRENT_TIMESTAMP WHERE bot_id = $2 AND owner_id = $3",
                [next.branch, ctx.bot_id, ctx.owner_id]
            );
        }
    });

    return { settings: next, webhookSecret: newSecret };
}

async function regenerateWebhookSecret(botId, ownerId) {
    const ctx = await loadContext(botId, ownerId);
    assertGitConnected(ctx);
    const secret = generateWebhookSecret();
    const encrypted = botConfigService.encryptSecret(secret);
    await query(`
        INSERT INTO server_git_settings
            (bot_id, webhook_secret_iv, webhook_secret_auth_tag, webhook_secret_ciphertext)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (bot_id) DO UPDATE SET
            webhook_secret_iv = EXCLUDED.webhook_secret_iv,
            webhook_secret_auth_tag = EXCLUDED.webhook_secret_auth_tag,
            webhook_secret_ciphertext = EXCLUDED.webhook_secret_ciphertext,
            updated_at = CURRENT_TIMESTAMP
    `, [ctx.bot_id, encrypted.iv, encrypted.auth_tag, encrypted.ciphertext]);
    return { webhookSecret: secret };
}

// ---------------------------------------------------------------------------
// Commits
// ---------------------------------------------------------------------------

async function listCommits(botId, ownerId, { page = 1, perPage = 20 } = {}) {
    const ctx = await loadContext(botId, ownerId);
    assertGitConnected(ctx);
    const settings = await getSettingsRow(ctx.bot_id);
    const token = decryptToken(ctx);
    const branch = ctx.source_branch || "main";

    let commits;
    try {
        commits = await dependencies.github.listBranchCommits(ctx.source_url, branch, token, { page, perPage });
    } catch (error) {
        throw typedError(error.code || "GITHUB_API_ERROR", redact(error.message, token), 502);
    }

    return {
        branch,
        page: Number(page) || 1,
        currentCommitSha: settings.deployed_commit_sha || null,
        commits: commits.map(commit => ({
            ...commit,
            isDeployed: commit.sha === settings.deployed_commit_sha
        }))
    };
}

// ---------------------------------------------------------------------------
// Deployment
// ---------------------------------------------------------------------------

async function assertServerReady(ctx) {
    if (!DEPLOYABLE_SERVER_STATUSES.includes(ctx.server_status)) {
        throw typedError(
            "GIT_SERVER_NOT_READY",
            "Wait for the server installation, import or startup to finish before deploying.",
            409
        );
    }
    const pending = await query(`
        SELECT 1 FROM server_provisioning_jobs
        WHERE server_id = $1 AND status IN ('queued', 'processing') LIMIT 1
    `, [ctx.server_id]);
    if (pending.rowCount) {
        throw typedError("GIT_SERVER_NOT_READY", "A server installation or import is still in progress.", 409);
    }
}

async function createDeploymentRecord(plan) {
    const id = crypto.randomUUID();
    try {
        return await withTransaction(async client => {
            const bot = await client.query("SELECT id FROM bots WHERE id = $1 FOR UPDATE", [plan.botId]);
            if (bot.rowCount !== 1) throw typedError("GIT_SERVER_NOT_FOUND", "Server not found.", 404);

            await client.query(`
                UPDATE deployments
                SET status = 'failed', finished_at = CURRENT_TIMESTAMP,
                    error_message = 'The deployment timed out or was interrupted.'
                WHERE bot_id = $1 AND source_type = 'git'
                  AND status = ANY($2::text[])
                  AND created_at < CURRENT_TIMESTAMP - make_interval(mins => $3)
            `, [plan.botId, ACTIVE_STATUSES, STALE_DEPLOYMENT_MINUTES]);

            const latest = await client.query(
                "SELECT COALESCE(MAX(version), 0)::int AS version FROM deployments WHERE bot_id = $1",
                [plan.botId]
            );
            const version = latest.rows[0].version + 1;

            await client.query(`
                INSERT INTO deployments
                    (id, bot_id, version, status, source_type, source_ref, rollback_of,
                     started_at, trigger_type, initiated_by_user_id, initiated_by_label)
                VALUES ($1, $2, $3, 'queued', 'git', NULL, $4, CURRENT_TIMESTAMP, $5, $6, $7)
            `, [
                id, plan.botId, version, plan.rollbackOf || null, plan.trigger,
                plan.initiatedByUserId || null, plan.initiatedByLabel
            ]);

            await client.query(`
                INSERT INTO deployment_git_sources
                    (deployment_id, repo_url, branch, commit_sha, commit_message,
                     commit_author, committed_at, folder)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            `, [
                id, plan.repoUrl, plan.branch, plan.commit.sha, plan.commit.message || null,
                plan.commit.author || null, plan.commit.date || null, plan.folder
            ]);

            return { id, version };
        });
    } catch (error) {
        if (error.code === "23505" && String(error.constraint || "").includes("one_active_git")) {
            throw typedError("GIT_DEPLOY_BUSY", "A deployment is already running for this server.", 409);
        }
        throw error;
    }
}

async function selectRollbackTarget(ctx, settings) {
    if (!settings.deployed_deployment_id) {
        throw typedError("GIT_NO_ROLLBACK_TARGET", "There is no current deployment to roll back from.", 409);
    }
    const current = await query(
        "SELECT version FROM deployments WHERE id = $1 AND bot_id = $2",
        [settings.deployed_deployment_id, ctx.bot_id]
    );
    if (!current.rowCount) {
        throw typedError("GIT_NO_ROLLBACK_TARGET", "The current deployment record is missing.", 409);
    }

    const result = await query(`
        ${DEPLOYMENT_SELECT.replace("gs.status_publish_error", "gs.status_publish_error, gs.repo_url, d.source_ref")}
        WHERE d.bot_id = $1 AND d.source_type = 'git'
          AND d.status = ANY($2::text[])
          AND d.version < $3
          AND gs.commit_sha <> $4
        ORDER BY d.version DESC
        LIMIT 1
    `, [ctx.bot_id, SUCCESS_STATUSES, current.rows[0].version, settings.deployed_commit_sha || ""]);

    if (!result.rowCount) {
        throw typedError("GIT_NO_ROLLBACK_TARGET", "There is no earlier successful deployment to roll back to.", 409);
    }
    return result.rows[0];
}

async function readVerifiedSnapshot(botId, target) {
    const hashMatch = String(target.source_ref || "").match(/^sha256:([a-f0-9]{64})$/);
    if (!hashMatch || !/^[0-9a-f-]{36}$/i.test(target.id)) {
        throw typedError("GIT_SNAPSHOT_MISSING", "The earlier deployment has no saved snapshot. Redeploy its commit from the history instead.", 409);
    }
    const snapshotPath = path.resolve(storage.snapshots, botId, `${target.id}.zip`);
    let info;
    try {
        info = await fs.promises.lstat(snapshotPath);
    } catch {
        throw typedError("GIT_SNAPSHOT_MISSING", "The earlier deployment's snapshot is no longer available. Redeploy its commit from the history instead.", 409);
    }
    if (!info.isFile() || info.isSymbolicLink()) {
        throw typedError("GIT_SNAPSHOT_MISSING", "The earlier deployment's snapshot is not a regular file.", 409);
    }
    const archive = await fs.promises.readFile(snapshotPath);
    const actual = crypto.createHash("sha256").update(archive).digest("hex");
    if (actual !== hashMatch[1]) {
        throw typedError("GIT_SNAPSHOT_CORRUPT", "Snapshot integrity verification failed.", 409);
    }
    return archive;
}

// Validates the request, reserves the server, records the deployment and
// starts the work in the background. Resolves once the deployment is queued;
// `completion` settles when the whole deployment (including restart) is done.
async function startDeployment({
    botId,
    ownerId = null,
    commitSha = null,
    mode = "deploy",
    trigger = "manual",
    initiatedByUserId = null,
    initiatedByLabel = "Unknown"
}) {
    const ctx = await loadContext(botId, ownerId);
    assertGitConnected(ctx);
    await assertServerReady(ctx);

    const release = lifecycleLock.acquire(ctx.bot_id);
    if (!release) throw typedError("GIT_DEPLOY_BUSY", "Another operation is already running for this server.", 409);

    let deployment;
    let plan;
    try {
        const settingsRow = await getSettingsRow(ctx.bot_id);
        const token = decryptToken(ctx);
        const repoUrl = ctx.source_url;
        const branch = ctx.source_branch || "main";
        const settings = {
            folder: settingsRow.folder || "/",
            showOnGitHub: Boolean(settingsRow.show_on_github),
            restartAfterDeploy: Boolean(settingsRow.restart_after_deploy),
            startIfOffline: Boolean(settingsRow.start_if_offline)
        };

        let commit;
        let rollbackTarget = null;
        let rollbackArchive = null;
        let folder = settings.folder;
        let recordedBranch = branch;

        try {
            if (mode === "rollback") {
                rollbackTarget = await selectRollbackTarget(ctx, settingsRow);
                commit = {
                    sha: rollbackTarget.commit_sha,
                    message: rollbackTarget.commit_message,
                    author: rollbackTarget.commit_author,
                    date: rollbackTarget.committed_at
                };
                folder = rollbackTarget.folder || "/";
                recordedBranch = rollbackTarget.branch || branch;
                trigger = "rollback";
                // Verify the stored snapshot now so an unusable rollback is
                // rejected immediately instead of leaving a failed record.
                rollbackArchive = await readVerifiedSnapshot(ctx.bot_id, rollbackTarget);
            } else if (commitSha) {
                const reference = validateCommitReference(commitSha);
                commit = await dependencies.github.resolveCommit(repoUrl, reference, token);
                const onBranch = await dependencies.github.isCommitOnBranch(repoUrl, branch, commit.sha, token);
                if (!onBranch) {
                    throw typedError(
                        "GIT_COMMIT_NOT_ON_BRANCH",
                        `Commit ${shortSha(commit.sha)} is not part of the configured branch "${branch}".`,
                        400
                    );
                }
            } else {
                commit = await dependencies.github.resolveCommit(repoUrl, branch, token);
            }
        } catch (error) {
            if (error.status) throw error;
            if (error.code === "GIT_VALIDATION") throw typedError("GIT_VALIDATION", error.message, 400);
            throw typedError(error.code || "GITHUB_API_ERROR", redact(error.message, token), 400);
        }

        // Without this check an unauthenticated caller could deploy a commit
        // from a repository other than the one connected to the server.
        const repository = parseGitHubRepository(repoUrl);
        plan = {
            botId: ctx.bot_id,
            ownerId: ctx.owner_id,
            serverId: ctx.server_id,
            serverName: ctx.bot_name,
            entryFile: ctx.entry_file,
            repoUrl: `https://github.com/${repository.fullName}`,
            branch: recordedBranch,
            folder,
            commit,
            trigger,
            mode,
            rollbackTarget,
            rollbackArchive,
            rollbackOf: rollbackTarget?.id || null,
            initiatedByUserId,
            initiatedByLabel,
            settings,
            token
        };

        deployment = await createDeploymentRecord(plan);
    } catch (error) {
        release();
        throw error;
    }

    const completion = runDeployment(plan, deployment)
        .catch(error => console.error("[GIT DEPLOY]", ctx.bot_id, error.message))
        .finally(release)
        .then(() => runPendingWebhookDeployment(ctx.bot_id).catch(error =>
            console.error("[GIT DEPLOY PENDING]", ctx.bot_id, error.message)));

    return {
        deployment: {
            id: deployment.id,
            version: deployment.version,
            status: "queued",
            commitSha: plan.commit.sha,
            shortSha: shortSha(plan.commit.sha),
            branch: plan.branch,
            folder: plan.folder,
            trigger: plan.trigger
        },
        completion
    };
}

async function setDeploymentStatus(deploymentId, status, extra = {}) {
    const terminal = ["succeeded", "failed"].includes(status);
    await query(`
        UPDATE deployments
        SET status = $1,
            finished_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP ELSE finished_at END,
            error_message = COALESCE($3, error_message),
            warning_message = COALESCE($4, warning_message),
            restart_action = COALESCE($5, restart_action)
        WHERE id = $6
    `, [
        status, terminal, extra.error || null, extra.warning || null,
        extra.restartAction || null, deploymentId
    ]);
}

async function recordActivity(plan, eventType, title, description, severity) {
    try {
        await query(`
            INSERT INTO server_activity_events
                (owner_id, server_id, server_name, event_type, title, description, severity)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [plan.ownerId, plan.serverId, String(plan.serverName).slice(0, 80), eventType, title,
            String(description || "").slice(0, 500), severity]);
        await query(
            "INSERT INTO server_installation_events (server_id, phase, message, level) VALUES ($1, 'deployment', $2, $3)",
            [plan.serverId, `${title}: ${String(description || "").slice(0, 1800)}`, severity]
        );
        if (severity === "error" || severity === "warning") {
            await createNotification({
                ownerId: plan.ownerId, serverId: plan.serverId, serverName: plan.serverName,
                title, message: description, severity
            });
        }
    } catch (error) {
        console.error("[GIT DEPLOY ACTIVITY]", error.message);
    }
}

async function publishStatus(plan, deployment, state, description) {
    if (!plan.settings.showOnGitHub) return;
    try {
        const existing = await query(
            "SELECT github_deployment_id FROM deployment_git_sources WHERE deployment_id = $1",
            [deployment.id]
        );
        const baseUrl = process.env.NEXHOST_PUBLIC_URL
            ? process.env.NEXHOST_PUBLIC_URL.replace(/\/+$/, "")
            : null;
        const result = await dependencies.github.publishDeploymentStatus(plan.repoUrl, plan.token, {
            sha: plan.commit.sha,
            state,
            description,
            logUrl: baseUrl,
            githubDeploymentId: existing.rows[0]?.github_deployment_id || null
        });
        await query(`
            UPDATE deployment_git_sources
            SET github_deployment_id = COALESCE($1, github_deployment_id), status_publish_error = NULL
            WHERE deployment_id = $2
        `, [result?.githubDeploymentId || null, deployment.id]);
    } catch (error) {
        // Status publishing is best effort: it must never fail a deployment.
        await query(
            "UPDATE deployment_git_sources SET status_publish_error = $1 WHERE deployment_id = $2",
            [redact(error.message, plan.token).slice(0, 500), deployment.id]
        ).catch(() => {});
    }
}

async function runRuntimeBehaviour(plan, startupError) {
    const { restartAfterDeploy, startIfOffline } = plan.settings;
    const runtime = dependencies.runtime;
    const running = await runtime.isRunning(plan.botId, plan.ownerId);

    if (running && !restartAfterDeploy) return { action: "none" };
    if (!running && !startIfOffline) return { action: "none" };
    if (startupError) return { action: "skipped_missing_entry", warning: startupError };

    try {
        if (running) {
            await runtime.stop(plan.botId, plan.ownerId);
            await runtime.start(plan.botId, plan.ownerId);
            await query(
                "UPDATE servers SET status = 'running', failure_message = NULL, status_message = 'Application restarted after deployment', updated_at = CURRENT_TIMESTAMP WHERE bot_id = $1",
                [plan.botId]
            ).catch(() => {});
            return { action: "restarted" };
        }
        await runtime.start(plan.botId, plan.ownerId);
        await query(
            "UPDATE servers SET status = 'running', failure_message = NULL, status_message = 'Application started after deployment', updated_at = CURRENT_TIMESTAMP WHERE bot_id = $1",
            [plan.botId]
        ).catch(() => {});
        return { action: "started" };
    } catch (error) {
        await query(
            "UPDATE servers SET status = 'stopped', status_message = 'Start failed after deployment', failure_message = $1, updated_at = CURRENT_TIMESTAMP WHERE bot_id = $2",
            [redact(error.message, plan.token).slice(0, 1800), plan.botId]
        ).catch(() => {});
        return {
            action: "failed",
            warning: `The deployment succeeded, but the server could not be ${running ? "restarted" : "started"}: ${redact(error.message, plan.token)}`
        };
    }
}

async function runDeployment(plan, deployment) {
    const label = shortSha(plan.commit.sha);
    let staged = null;
    let snapshotPath = null;

    try {
        await setDeploymentStatus(deployment.id, "installing");
        await publishStatus(plan, deployment, "in_progress", `Deploying ${label} from ${plan.branch}`);

        let archive;
        if (plan.mode === "rollback") {
            archive = plan.rollbackArchive;
        } else {
            const downloaded = await dependencies.github.downloadGitHubCommit(plan.repoUrl, plan.commit.sha, plan.token);
            // Never trust the branch/commit labels the user asked for over
            // what GitHub actually served.
            if (downloaded.commitSha !== plan.commit.sha) {
                throw new Error("GitHub served a different commit than the one requested.");
            }
            archive = downloaded.buffer;
        }

        const archiveHash = crypto.createHash("sha256").update(archive).digest("hex");
        const snapshotDirectory = path.join(storage.snapshots, plan.botId);
        await fs.promises.mkdir(snapshotDirectory, { recursive: true, mode: 0o700 });
        snapshotPath = path.join(snapshotDirectory, `${deployment.id}.zip`);
        await fs.promises.writeFile(snapshotPath, archive, { flag: "wx", mode: 0o600 });

        const settingsRow = await getSettingsRow(plan.botId);
        let previousManifest = [];
        if (settingsRow.deployed_deployment_id) {
            const previous = await query(
                "SELECT file_manifest FROM deployment_git_sources WHERE deployment_id = $1",
                [settingsRow.deployed_deployment_id]
            );
            if (Array.isArray(previous.rows[0]?.file_manifest)) previousManifest = previous.rows[0].file_manifest;
        }

        const bot = { id: plan.botId };
        staged = await dependencies.files.stageArchive(bot, archive, { subfolder: folderToSubpath(plan.folder) });
        const applied = await dependencies.files.applyStagedFiles(bot, staged, { previousManifest });

        await withTransaction(async client => {
            await client.query(
                "UPDATE deployments SET source_ref = $1 WHERE id = $2",
                [`sha256:${archiveHash}`, deployment.id]
            );
            await client.query(
                "UPDATE deployment_git_sources SET file_manifest = $1::jsonb WHERE deployment_id = $2",
                [JSON.stringify(applied.manifest), deployment.id]
            );
            await client.query(`
                INSERT INTO server_git_settings (bot_id, deployed_deployment_id, deployed_commit_sha)
                VALUES ($1, $2, $3)
                ON CONFLICT (bot_id) DO UPDATE SET
                    deployed_deployment_id = EXCLUDED.deployed_deployment_id,
                    deployed_commit_sha = EXCLUDED.deployed_commit_sha,
                    updated_at = CURRENT_TIMESTAMP
            `, [plan.botId, deployment.id, plan.commit.sha]);
            await client.query(
                "UPDATE bots SET updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                [plan.botId]
            );
            await client.query(
                "UPDATE servers SET status = 'stopped', failure_message = NULL, updated_at = CURRENT_TIMESTAMP WHERE bot_id = $1 AND status = 'failed'",
                [plan.botId]
            );
        });
        snapshotPath = null; // committed: keep the snapshot

        // The saved Startup configuration is only ever read, never changed.
        const startupError = await dependencies.files.checkStartupFile(plan.botId, plan.entryFile);

        await setDeploymentStatus(deployment.id, "starting");
        const runtimeResult = await runRuntimeBehaviour(plan, startupError);
        const warning = runtimeResult.warning || startupError || null;

        await setDeploymentStatus(deployment.id, "succeeded", {
            warning,
            restartAction: runtimeResult.action
        });

        const actionText = {
            restarted: " The server was restarted.",
            started: " The server was started.",
            none: "",
            skipped_missing_entry: "",
            failed: ""
        }[runtimeResult.action] || "";
        await publishStatus(plan, deployment, "success", `Deployed ${label}.${actionText}`.trim());
        await recordActivity(
            plan,
            plan.mode === "rollback" ? "git_rollback" : "git_deploy",
            plan.mode === "rollback" ? "Rolled back to previous deployment" : "Git deployment succeeded",
            `Commit ${label} on ${plan.branch}.${actionText}${warning ? " Warning: " + warning : ""}`,
            warning ? "warning" : "success"
        );
    } catch (error) {
        const message = redact(error.message || "Deployment failed.", plan.token).slice(0, 1000);
        console.error("[GIT DEPLOY FAILED]", plan.botId, deployment.id, message);
        await setDeploymentStatus(deployment.id, "failed", { error: message }).catch(() => {});
        if (snapshotPath) await fs.promises.rm(snapshotPath, { force: true }).catch(() => {});
        await publishStatus(plan, deployment, "failure", `Deployment of ${label} failed: ${message}`.slice(0, 140));
        await recordActivity(plan, "git_deploy_failed", "Git deployment failed", `Commit ${label}: ${message}`, "error");
    } finally {
        if (staged) await dependencies.files.discardStaging(staged.staging);
    }
}

// ---------------------------------------------------------------------------
// Webhook support (pending push coalescing)
// ---------------------------------------------------------------------------

// Points a connected server at another GitHub repository and deploys the latest
// commit of that repository. The deployed-deployment pointer is kept on purpose:
// the deployment reads the manifest of the previous repository from it and removes
// those files, so nothing from the old repository is left behind.
async function changeRepository({
    botId,
    ownerId = null,
    sourceUrl,
    sourceBranch = "main",
    sourceToken = "",
    initiatedByUserId = null,
    initiatedByLabel = "Unknown"
}) {
    const ctx = await loadContext(botId, ownerId);
    assertGitConnected(ctx);
    await assertServerReady(ctx);

    if (!validateGitHubUrl(sourceUrl)) {
        throw typedError("GIT_VALIDATION", "Enter a valid GitHub repository URL.", 400);
    }
    const url = sourceUrl.trim();
    let branch;
    try {
        branch = validateBranchName(sourceBranch || "main");
    } catch (error) {
        throw typedError(error.code || "GIT_VALIDATION", error.message, 400);
    }
    const token = typeof sourceToken === "string" ? sourceToken : "";
    if (token.length > 500 || /[\x00-\x20\x7f]/.test(token)) {
        throw typedError("GIT_VALIDATION", "Invalid GitHub access token.", 400);
    }

    // Check the new repository before anything is changed, so a bad URL, branch or
    // token leaves the current connection untouched.
    try {
        await githubClient.getRepositoryAccess(url, token);
        await githubClient.assertBranchExists(url, branch, token);
    } catch (error) {
        if (error.code === "GITHUB_API_ERROR") {
            const failure = typedError("GITHUB_ACCESS", error.message, 400);
            failure.field = error.needsToken ? "token" : "url";
            throw failure;
        }
        if (error.code === "GIT_BRANCH_NOT_FOUND") {
            const failure = typedError("GIT_BRANCH_NOT_FOUND", error.message, 400);
            failure.field = "branch";
            throw failure;
        }
        if (error.code === "GITHUB_UNREACHABLE") {
            throw typedError("GITHUB_UNREACHABLE", error.message, 502);
        }
        throw error;
    }

    const release = lifecycleLock.acquire(ctx.bot_id);
    if (!release) throw typedError("GIT_DEPLOY_BUSY", "Another operation is already running for this server.", 409);
    try {
        if (await isBusy(ctx.bot_id)) {
            throw typedError("GIT_DEPLOY_BUSY", "A deployment is already running for this server.", 409);
        }
        const encrypted = token ? botConfigService.encryptSecret(token) : null;
        await withTransaction(async client => {
            await client.query(`
                UPDATE servers
                SET source_url = $1, source_branch = $2,
                    source_token_iv = $3, source_token_auth_tag = $4, source_token_ciphertext = $5,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $6
            `, [
                url, branch,
                encrypted?.iv || null, encrypted?.auth_tag || null, encrypted?.ciphertext || null,
                ctx.server_id
            ]);
            // A commit waiting from the old repository must not be deployed later.
            await client.query(
                "UPDATE server_git_settings SET pending_commit_sha = NULL WHERE bot_id = $1",
                [ctx.bot_id]
            );
        });
    } finally {
        release();
    }

    return startDeployment({
        botId,
        ownerId,
        commitSha: null,
        mode: "deploy",
        trigger: "manual",
        initiatedByUserId,
        initiatedByLabel
    });
}

async function setPendingCommit(botId, sha) {
    await query(`
        UPDATE server_git_settings
        SET pending_commit_sha = $1, updated_at = CURRENT_TIMESTAMP
        WHERE bot_id = $2 AND auto_deploy = TRUE
    `, [sha, botId]);
}

async function runPendingWebhookDeployment(botId) {
    const claimed = await query(`
        UPDATE server_git_settings
        SET pending_commit_sha = NULL
        WHERE bot_id = $1 AND auto_deploy = TRUE AND pending_commit_sha IS NOT NULL
        RETURNING pending_commit_sha, deployed_commit_sha
    `, [botId]);
    const row = claimed.rows[0];
    if (!row || row.pending_commit_sha === row.deployed_commit_sha) return null;
    try {
        return await startDeployment({
            botId,
            commitSha: row.pending_commit_sha,
            trigger: "webhook",
            initiatedByLabel: "GitHub push"
        });
    } catch (error) {
        console.error("[GIT DEPLOY PENDING]", botId, error.message);
        return null;
    }
}

async function getWebhookConfig(botId) {
    const result = await query(`
        SELECT s.bot_id, s.source_type, s.source_url, s.source_branch,
               g.auto_deploy, g.deployed_commit_sha,
               g.webhook_secret_iv, g.webhook_secret_auth_tag, g.webhook_secret_ciphertext
        FROM servers s
        LEFT JOIN server_git_settings g ON g.bot_id = s.bot_id
        WHERE s.bot_id = $1
    `, [botId]);
    const row = result.rows[0];
    if (!row) return null;
    return {
        botId: row.bot_id,
        sourceType: row.source_type,
        sourceUrl: row.source_url,
        branch: row.source_branch || "main",
        autoDeploy: Boolean(row.auto_deploy),
        deployedCommitSha: row.deployed_commit_sha || null,
        secret: row.webhook_secret_ciphertext
            ? botConfigService.decryptSecret({
                iv: row.webhook_secret_iv,
                auth_tag: row.webhook_secret_auth_tag,
                ciphertext: row.webhook_secret_ciphertext
            })
            : null
    };
}

// Automatic deploys without a webhook. GitHub push webhooks need a public
// address, so each auto-deploy server also checks its branch on a timer and
// deploys any new commit through the same path a webhook uses.
const AUTO_DEPLOY_POLL_MS = 3 * 60 * 1000;
const FULL_SHA = /^[0-9a-f]{40}$/;
let autoDeployTimer = null;
let autoDeployBusy = false;
const attemptedAutoDeploys = new Map(); // botId -> commit sha already started in this process

async function pollAutoDeployments() {
    const candidates = await query(`
        SELECT g.bot_id
        FROM server_git_settings g
        JOIN servers s ON s.bot_id = g.bot_id
        WHERE g.auto_deploy = TRUE AND s.source_type = 'github' AND s.source_url IS NOT NULL
    `);
    for (const { bot_id: botId } of candidates.rows) {
        let sha = null;
        try {
            const config = await getWebhookConfig(botId);
            if (!config?.autoDeploy) continue;
            const ctx = await loadContext(botId);
            assertGitConnected(ctx);
            const token = decryptToken(ctx);
            const head = await dependencies.github.resolveCommit(config.sourceUrl, config.branch, token);
            sha = String(head?.sha || "").toLowerCase();
            if (!FULL_SHA.test(sha) || sha === config.deployedCommitSha) continue;
            if (attemptedAutoDeploys.get(botId) === sha) continue;
            attemptedAutoDeploys.set(botId, sha);
            await startDeployment({
                botId,
                commitSha: sha,
                trigger: "webhook",
                initiatedByLabel: "Automatic check of the branch"
            });
        } catch (error) {
            if (error.code === "GIT_DEPLOY_BUSY" && sha) {
                await setPendingCommit(botId, sha);
            } else {
                // Allow a retry on the next check, e.g. once the server is running again.
                attemptedAutoDeploys.delete(botId);
                console.error("[GIT AUTO DEPLOY]", botId, error.code || error.message);
            }
        }
    }
}

async function runAutoDeployCheck() {
    if (autoDeployBusy) return;
    autoDeployBusy = true;
    try {
        await pollAutoDeployments();
    } catch (error) {
        console.error("[GIT AUTO DEPLOY] Check failed:", error.code || error.message);
    } finally {
        autoDeployBusy = false;
    }
}

function startAutoDeployPolling() {
    if (autoDeployTimer) return;
    autoDeployTimer = setInterval(runAutoDeployCheck, AUTO_DEPLOY_POLL_MS);
    autoDeployTimer.unref?.();
}

function stopAutoDeployPolling() {
    if (autoDeployTimer) clearInterval(autoDeployTimer);
    autoDeployTimer = null;
}

module.exports = {
    setDependencies,
    getOverview,
    getDeployment,
    listHistory,
    listCommits,
    updateSettings,
    regenerateWebhookSecret,
    startDeployment,
    changeRepository,
    deployCommit: options => startDeployment({ ...options, mode: "deploy" }),
    rollback: options => startDeployment({ ...options, mode: "rollback" }),
    setPendingCommit,
    getWebhookConfig,
    runPendingWebhookDeployment,
    pollAutoDeployments,
    startAutoDeployPolling,
    stopAutoDeployPolling,
    redact,
    ACTIVE_STATUSES
};
