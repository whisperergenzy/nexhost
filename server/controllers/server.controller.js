const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const storage = require("../../storage/paths");
const provisioning = require("../services/server-provisioning.service");
const resourceQuotaService = require("../services/resource-quota.service");
const { query } = require("../../database/postgres");
const runtimeManager = require("../runtimes");
const botDeletionService = require("../services/bot-deletion.service");

const APPLICATION_TYPES = new Set(["bot", "web", "api", "other"]);
const RUNTIMES = new Set(["node", "python"]);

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
            runtime = "node",
            entryFile = runtime === "python" ? "main.py" : "index.js",
            sourceType,
            sourceUrl,
            sourceBranch = "main"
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
        const validEntry = runtime === "node"
            ? /^[A-Za-z0-9_.-]+\.(?:[cm]?js)$/.test(entryFile)
            : /^[A-Za-z0-9_.-]+\.py$/.test(entryFile);
        if (typeof entryFile !== "string" || entryFile.length > 120 || !validEntry || entryFile.includes("..") || entryFile.includes("/")) {
            return res.status(400).json({ success: false, message: runtime === "node" ? "Enter a valid JavaScript entry filename." : "Enter a valid Python entry filename." });
        }
        if (!["github", "zip"].includes(sourceType)) {
            return res.status(400).json({ success: false, message: "Choose GitHub repository or ZIP upload as the source." });
        }
        if (sourceType === "github" && !validateGitHubUrl(sourceUrl)) {
            return res.status(400).json({ success: false, message: "Enter a public GitHub repository URL." });
        }
        if (typeof sourceBranch !== "string" || !/^[A-Za-z0-9._/-]{1,120}$/.test(sourceBranch) || sourceBranch.includes("..")) {
            return res.status(400).json({ success: false, message: "Invalid Git branch name." });
        }

        const id = crypto.randomUUID();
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
            entryFile,
            sourceType,
            sourceUrl: sourceType === "github" ? sourceUrl.trim() : null,
            sourceBranch: sourceType === "github" ? sourceBranch : null
            });
        } catch (error) {
            await query("DELETE FROM bots WHERE id = $1 AND owner_id = $2", [id, req.user.id]).catch(() => {});
            throw error;
        }

        return res.status(201).json({
            success: true,
            message: sourceType === "zip" ? "Server created. Upload its ZIP source to queue installation." : "Server created and provisioning job queued.",
            server
        });
    })().catch(error => {
        if (error.code === "BOT_ACCOUNT_LIMIT") {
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
        if (server.source_type !== "zip" || server.status !== "awaiting_source") {
            return res.status(409).json({ success: false, message: "This server is not waiting for a ZIP source." });
        }

        const sourceDirectory = path.join(storage.root, "server-sources");
        await fs.mkdir(sourceDirectory, { recursive: true, mode: 0o700 });
        archivePath = path.join(sourceDirectory, `${server.id}-${crypto.randomUUID()}.zip`);
        await fs.writeFile(archivePath, req.file.buffer, { flag: "wx", mode: 0o600 });

        await provisioning.enqueueZipSource(server.id, req.user.id, archivePath);
        return res.status(202).json({ success: true, message: "Source uploaded and provisioning job queued." });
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
        await runtimeManager.startBot(server.id, req.user.id);
        await query("UPDATE servers SET status = 'running', status_message = 'Application is running', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [server.id]);
        return res.json({ success: true, message: "Server started." });
    } catch (error) {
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
        await runtimeManager.stopBot(server.id, req.user.id).catch(() => {});
        await runtimeManager.startBot(server.id, req.user.id);
        await query("UPDATE servers SET status = 'running', status_message = 'Application restarted successfully', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [server.id]);
        return res.json({ success: true, message: "Server restarted." });
    } catch (error) {
        console.error("[SERVER RESTART]", error.message);
        return res.status(409).json({ success: false, message: error.message || "Unable to restart server." });
    }
}



async function retryServer(req, res) {
    try {
        const result = await provisioning.retryServer(req.params.id, req.user.id);
        if (!result) return res.status(404).json({ success: false, message: "Server not found." });
        return res.status(202).json({ success: true, message: "Server installation retry queued." });
    } catch (error) {
        const status = error.code === "SERVER_NOT_RETRYABLE" ? 409 : 500;
        return res.status(status).json({ success: false, message: error.message || "Unable to retry server installation." });
    }
}

async function deleteServer(req, res) {
    try {
        const server = await provisioning.getServer(req.params.id, req.user.id);
        if (!server) return res.status(404).json({ success: false, message: "Server not found." });
        const result = await botDeletionService.deleteBot(server.id, req.user.id);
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

module.exports = { createServer, listServers, getServer, getInstallation, uploadSource, startServer, stopServer, restartServer, deleteServer, retryServer };
