const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const storage = require("../../storage/paths");
const { query } = require("../../database/postgres");
const botConfigService = require("../services/bot-config.service");
const deploymentService = require("../services/deployment.service");
const { downloadGitHubRepository } = require("../services/github-import.service");
const botDeletionService = require("../services/bot-deletion.service");
const resourceQuotaService = require("../services/resource-quota.service");

const botFields = `
    id,
    owner_id,
    name,
    runtime,
    entry_file,
    status,
    created_at,
    updated_at
`;

async function createBot(req, res) {
    try {
        const { name, entryFile = "index.js", runtime = "node" } = req.body;

        if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{3,32}$/.test(name)) {
            return res.status(400).json({
                success: false,
                message: "Bot name must contain 3-32 letters, numbers, underscores or hyphens."
            });
        }

        if (!["node", "python"].includes(runtime)) {
            return res.status(400).json({
                success: false,
                message: "Choose Node.js or Python runtime."
            });
        }

        const validEntry = runtime === "python"
            ? /^[a-zA-Z0-9_-]+\.py$/i.test(entryFile)
            : /^[a-zA-Z0-9_-]+\.(?:js|cjs|mjs)$/i.test(entryFile);
        if (typeof entryFile !== "string" || !validEntry) {
            return res.status(400).json({
                success: false,
                message: runtime === "python"
                    ? "Python entry file must be a .py filename."
                    : "Node.js entry file must be a .js, .cjs or .mjs filename."
            });
        }

        const id = crypto.randomUUID();

        await resourceQuotaService.createBotRecord({
            id,
            ownerId: req.user.id,
            name,
            runtime,
            entryFile
        });

        const botResult = await query(
            `SELECT ${botFields} FROM bots WHERE id = $1 AND owner_id = $2`,
            [id, req.user.id]
        );
        const bot = botResult.rows[0];

        return res.status(201).json({
            success: true,
            message: "Bot created successfully.",
            bot
        });

    } catch (error) {
        if (error.code === "BOT_ACCOUNT_LIMIT") {
            return res.status(403).json({
                success: false,
                message: error.message
            });
        }

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "You already have a bot with this name."
            });
        }

        console.error("[BOT CREATE]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to create bot."
        });
    }
}

async function listBots(req, res) {
    try {
        const botResult = await query(
            `SELECT
                b.id, b.owner_id, b.name, b.runtime, b.entry_file, b.status,
                b.created_at, b.updated_at,
                s.source_type, s.source_url, s.source_branch,
                s.status AS server_status,
                latest_git.repo_url AS last_git_repo_url,
                latest_git.branch AS last_git_branch,
                latest_git.commit_sha AS last_git_commit_sha
             FROM bots b
             LEFT JOIN servers s ON s.bot_id = b.id AND s.owner_id = b.owner_id
             LEFT JOIN LATERAL (
                SELECT git_source.repo_url, git_source.branch, git_source.commit_sha
                FROM deployments d
                JOIN deployment_git_sources git_source ON git_source.deployment_id = d.id
                WHERE d.bot_id = b.id
                ORDER BY d.version DESC
                LIMIT 1
             ) latest_git ON TRUE
             WHERE b.owner_id = $1
             ORDER BY b.created_at DESC`,
            [req.user.id]
        );
        const bots = botResult.rows;

        return res.json({
            success: true,
            count: bots.length,
            bots
        });

    } catch (error) {
        console.error("[BOT LIST]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to retrieve bots."
        });
    }
}

async function getBot(req, res) {
    try {
        const botResult = await query(
            `SELECT ${botFields} FROM bots WHERE id = $1 AND owner_id = $2`,
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        return res.json({
            success: true,
            bot
        });

    } catch (error) {
        console.error("[BOT GET]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to retrieve bot."
        });
    }
}

async function updateBot(req, res) {
    try {
        const { name, entryFile } = req.body;

        if (name === undefined && entryFile === undefined) {
            return res.status(400).json({
                success: false,
                message: "Provide a name or entryFile to update."
            });
        }

        if (
            name !== undefined &&
            (typeof name !== "string" || !/^[a-zA-Z0-9_-]{3,32}$/.test(name))
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid bot name."
            });
        }

        if (
            entryFile !== undefined &&
            (typeof entryFile !== "string" ||
            !/^[a-zA-Z0-9_-]+\.([cm]?js)$/.test(entryFile))
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid entry file."
            });
        }

        const existingResult = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        const existing = existingResult.rows[0];

        if (!existing) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        if (name !== undefined && entryFile !== undefined) {
            await query(
                `UPDATE bots SET name = $1, entry_file = $2, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $3 AND owner_id = $4`,
                [name, entryFile, req.params.id, req.user.id]
            );

        } else if (name !== undefined) {
            await query(
                `UPDATE bots SET name = $1, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2 AND owner_id = $3`,
                [name, req.params.id, req.user.id]
            );

        } else {
            await query(
                `UPDATE bots SET entry_file = $1, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2 AND owner_id = $3`,
                [entryFile, req.params.id, req.user.id]
            );
        }

        const botResult = await query(
            `SELECT ${botFields} FROM bots WHERE id = $1 AND owner_id = $2`,
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        return res.json({
            success: true,
            message: "Bot updated successfully.",
            bot
        });

    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "A bot with this name already exists."
            });
        }

        console.error("[BOT UPDATE]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to update bot."
        });
    }
}

async function deleteBot(req, res) {
    try {
        const result = await botDeletionService.deleteBot(
            req.params.id,
            req.user.id
        );

        return res.json({
            success: true,
            message: result.cleanupPending
                ? "Bot deleted. Temporary cleanup remains pending."
                : "Bot deleted successfully.",
            cleanupPending: result.cleanupPending
        });
    } catch (error) {
        console.error("[BOT DELETE]", error.message);

        if (error.message === "Bot not found.") {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        if (error.code === "BOT_DELETE_CONFLICT") {
            return res.status(409).json({
                success: false,
                message: error.message
            });
        }

        return res.status(500).json({
            success: false,
            message: "Unable to safely delete bot."
        });
    }
}

async function getBotConfig(req, res) {
    try {
        const botResult = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        return res.json({
            success: true,
            config: await botConfigService.getConfig(bot.id)
        });
    } catch (error) {
        console.error("[BOT CONFIG GET]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to retrieve bot configuration."
        });
    }
}

async function updateBotRuntimeConfig(req, res) {
    try {
        const owned = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        if (!owned.rowCount) {
            return res.status(404).json({ success: false, message: "Bot not found." });
        }
        const config = await botConfigService.updateRuntimeSettings(
            req.params.id,
            req.user.id,
            req.body
        );
        return res.json({
            success: true,
            message: "Runtime settings saved. Restart the application to apply them.",
            config
        });
    } catch (error) {
        return res.status(/Bot not found/.test(error.message) ? 404 : 400).json({
            success: false,
            message: error.message || "Unable to save runtime settings."
        });
    }
}

async function updateBotStartupConfig(req, res) {
    try {
        const botResult = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        const config = await botConfigService.updateStartupArgs(
            bot.id,
            req.body?.startupArgs,
            req.user.id
        );

        return res.json({
            success: true,
            message: "Startup configuration updated.",
            config
        });
    } catch (error) {
        const status = /at most 64|maximum of 64|1,024 characters|must be an array|Bot not found/.test(error.message)
            ? 400 : 500;

        return res.status(status).json({
            success: false,
            message: error.message
        });
    }
}

async function updateBotEnvironment(req, res) {
    try {
        const botResult = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        const config = await botConfigService.setEnvironmentVariables(
            bot.id,
            req.body?.variables,
            req.user.id
        );

        return res.json({
            success: true,
            message: "Environment variables encrypted and saved.",
            config
        });
    } catch (error) {
        const status = /Bot not found/.test(error.message)
            ? 404
            : /Invalid or reserved environment|Invalid environment|maximum of 64|must be an object/.test(error.message)
                ? 400 : 500;

        return res.status(status).json({
            success: false,
            message: error.message
        });
    }
}

async function deleteBotEnvironment(req, res) {
    try {
        const botResult = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        const config = await botConfigService.deleteEnvironmentVariable(
            bot.id,
            req.params.name,
            req.user.id
        );

        return res.json({
            success: true,
            message: "Environment variable deleted.",
            config
        });
    } catch (error) {
        const status = /Bot not found/.test(error.message)
            ? 404
            : /Invalid environment|Environment variable not found/.test(error.message)
                ? 400 : 500;

        return res.status(status).json({
            success: false,
            message: error.message
        });
    }
}

module.exports = {
    createBot,
    listBots,
    getBot,
    updateBot,
    deleteBot,
    uploadBotFiles,
    importGitHubRepository,
    listDeployments,
    rollbackDeployment,
    getBotConfig,
    updateBotRuntimeConfig,
    updateBotStartupConfig,
    updateBotEnvironment,
    deleteBotEnvironment
};

async function uploadBotFiles(req, res) {
    let deployment = null;

    try {
        const botResult = await query(
            `SELECT id, owner_id, entry_file, status
             FROM bots WHERE id = $1 AND owner_id = $2`,
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        if (bot.status === "running") {
            return res.status(409).json({
                success: false,
                message: "Stop the bot before replacing its source files."
            });
        }

        if (!req.file || !Buffer.isBuffer(req.file.buffer)) {
            return res.status(400).json({
                success: false,
                message: "A ZIP archive is required."
            });
        }

        deployment = await deploymentService.createUploadDeployment(
            bot.id,
            req.file.buffer
        );

        const { uploadBotArchive } = require("../services/bot-upload.service");

        const result = await uploadBotArchive(
            bot,
            req.file.buffer,
            deployment
        );

        await query(
            `UPDATE deployments
             SET status = 'stopped', finished_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [deployment.id]
        );

        await query(
            `UPDATE bots SET updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND owner_id = $2`,
            [bot.id, req.user.id]
        );

        return res.json({
            success: true,
            message: result.dependencies?.deferred
                ? "Source uploaded and snapshot saved. Dependency installation is pending until this host has Docker."
                : "Bot source uploaded and snapshot saved.",
            dependencies: result.dependencies,
            upload: {
                botId: bot.id,
                files: result.files,
                extractedBytes: result.extractedBytes,
                snapshotId: result.snapshotId,
                archiveHash: result.archiveHash
            },
            deployment: {
                ...deployment,
                status: "stopped",
                finishedAt: new Date().toISOString()
            }
        });

    } catch (error) {
        if (deployment) {
            try {
                await deploymentService.markDeploymentFailed(
                    deployment.id,
                    error
                );
            } catch (markError) {
                console.error("[DEPLOYMENT FAILURE]", markError.message);
            }
        }

        console.error("[BOT UPLOAD]", error.message);

        return res.status(400).json({
            success: false,
            message: error.message || "Unable to upload bot source."
        });
    }
}



async function importGitHubRepository(req, res) {
    let deployment;

    try {
        const botResult = await query(
            `SELECT id, owner_id, name, runtime, entry_file, status
             FROM bots WHERE id = $1 AND owner_id = $2`,
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        if (bot.status === "running") {
            return res.status(409).json({
                success: false,
                message: "Stop the bot before importing a repository."
            });
        }

        const { repoUrl, branch = "main", token = "" } = req.body || {};

        if (typeof repoUrl !== "string" || !repoUrl.trim()) {
            return res.status(400).json({
                success: false,
                message: "GitHub repository URL is required."
            });
        }

        const imported = await downloadGitHubRepository(
            repoUrl.trim(),
            branch,
            token
        );

        deployment = await deploymentService.createGitDeployment(
            bot.id,
            imported.buffer,
            {
                repoUrl: imported.repoUrl,
                branch: imported.branch,
                commitSha: imported.commitSha
            }
        );

        const { uploadBotArchive } = require("../services/bot-upload.service");

        const result = await uploadBotArchive(
            bot,
            imported.buffer,
            deployment,
            { stripRoot: true }
        );

        await query(
            `UPDATE deployments
             SET status = 'stopped', finished_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [deployment.id]
        );

        await query(
            `UPDATE bots SET updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND owner_id = $2`,
            [bot.id, req.user.id]
        );

        return res.json({
            success: true,
            message: result.dependencies?.deferred
                ? "GitHub source imported and snapshot saved. Dependency installation is pending until this host has Docker."
                : "GitHub repository imported and snapshot saved.",
            dependencies: result.dependencies,
            deployment: {
                ...deployment,
                status: "stopped",
                repoUrl: imported.repoUrl,
                branch: imported.branch,
                commitSha: imported.commitSha,
                files: result.files,
                extractedBytes: result.extractedBytes
            }
        });

    } catch (error) {
        if (deployment) {
            try {
                await deploymentService.markDeploymentFailed(deployment.id, error);
            } catch (markError) {
                console.error("[GITHUB DEPLOYMENT FAILURE]", markError.message);
            }
        }

        console.error("[GITHUB IMPORT]", error.message);

        return res.status(400).json({
            success: false,
            message: error.message || "Unable to import GitHub repository."
        });
    }
}

async function listDeployments(req, res) {
    try {
        const botResult = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        const deployments = await deploymentService.listDeployments(bot.id);

        return res.json({
            success: true,
            botId: bot.id,
            count: deployments.length,
            deployments
        });

    } catch (error) {
        console.error("[DEPLOYMENT LIST]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to retrieve deployment history."
        });
    }
}


async function rollbackDeployment(req, res) {
    let rollback = null;

    try {
        const fs = require("node:fs");
        const path = require("node:path");
        const crypto = require("node:crypto");

        const botResult = await query(
            `SELECT id, owner_id, entry_file, status
             FROM bots WHERE id = $1 AND owner_id = $2`,
            [req.params.id, req.user.id]
        );
        const bot = botResult.rows[0];

        if (!bot) {
            return res.status(404).json({
                success: false,
                message: "Bot not found."
            });
        }

        if (bot.status !== "stopped") {
            return res.status(409).json({
                success: false,
                message: "Stop the bot before rolling back."
            });
        }

        const originalResult = await query(
            `SELECT id, bot_id, version, source_type, source_ref
             FROM deployments WHERE id = $1 AND bot_id = $2`,
            [req.params.deploymentId, bot.id]
        );
        const original = originalResult.rows[0];

        if (!original) {
            return res.status(404).json({
                success: false,
                message: "Deployment version not found."
            });
        }

        const match = String(original.source_ref || "")
            .match(/^sha256:([a-f0-9]{64})$/);

        if (!match) {
            return res.status(400).json({
                success: false,
                message: "Deployment has no valid snapshot hash."
            });
        }

        if (!/^[0-9a-f-]{36}$/i.test(bot.id) ||
            !/^[0-9a-f-]{36}$/i.test(original.id)) {
            throw new Error("Invalid snapshot identifiers.");
        }

        const snapshotPath = path.resolve(
            storage.snapshots,
            bot.id,
            original.id + ".zip"
        );

        const snapshotStat = await fs.promises.lstat(snapshotPath);

        if (!snapshotStat.isFile() || snapshotStat.isSymbolicLink()) {
            throw new Error("Deployment snapshot is not a regular file.");
        }

        const archive = await fs.promises.readFile(snapshotPath);

        const actualHash = crypto
            .createHash("sha256")
            .update(archive)
            .digest("hex");

        if (actualHash !== match[1]) {
            throw new Error("Snapshot integrity verification failed.");
        }

        rollback = await deploymentService.createRollbackDeployment(
            bot.id,
            original
        );

        const { restoreBotArchive } = require("../services/bot-upload.service");

        const result = await restoreBotArchive(bot, archive, { stripRoot: original.source_type === "git" });

        await query(
            `UPDATE deployments
             SET status = 'stopped', finished_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [rollback.id]
        );

        await query(
            `UPDATE bots SET updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND owner_id = $2`,
            [bot.id, req.user.id]
        );

        return res.json({
            success: true,
            message: "Bot successfully rolled back.",
            rollback: {
                deploymentId: rollback.id,
                version: rollback.version,
                rollbackOf: original.id,
                restoredVersion: original.version,
                files: result.files,
                extractedBytes: result.extractedBytes
            }
        });

    } catch (error) {
        if (rollback) {
            try {
                await deploymentService.markDeploymentFailed(
                    rollback.id,
                    error
                );
            } catch (markError) {
                console.error("[ROLLBACK FAILURE]", markError.message);
            }
        }

        console.error("[BOT ROLLBACK]", error.message);

        return res.status(400).json({
            success: false,
            message: error.message || "Unable to roll back deployment."
        });
    }
}
