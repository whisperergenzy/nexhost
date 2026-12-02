const manager = require("../services/process-manager");
const dependencyInstaller = require("../services/dependency-installer.service");
const path = require("node:path");
const storage = require("../../storage/paths");
const { query } = require("../../database/postgres");

function handleError(res, error) {
    const status = error.message === "Bot not found."
        ? 404
        : error.code === "BOT_NOT_RUNNING"
            ? 409
            : error.code === "BOT_TERMINAL_BUSY"
                ? 429
                : error.code === "BOT_RUNNING_PLATFORM_LIMIT"
            ? 503
            : error.code === "BOT_RUNNING_ACCOUNT_LIMIT"
                ? 429
                : error.code === "BOT_ALREADY_RESERVED"
                    ? 409
                    : 400;

    return res.status(status).json({
        success: false,
        message: error.message || "Process operation failed."
    });
}

async function start(req, res) {
    try {
        const ownedBot = await query(
            "SELECT id FROM bots WHERE id = $1 AND owner_id = $2",
            [req.params.id, req.user.id]
        );
        if (!ownedBot.rowCount) throw new Error("Bot not found.");
        await dependencyInstaller.installDependencies(path.join(storage.bots, req.params.id));
        const result = await manager.startBot(req.params.id, req.user.id);

        return res.json({
            success: true,
            message: "Dependencies checked and application started successfully.",
            process: result
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function stop(req, res) {
    try {
        const result = await manager.stopBot(req.params.id, req.user.id);

        return res.json({
            success: true,
            message: "Bot stopped successfully.",
            process: result
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function status(req, res) {
    try {
        return res.json({
            success: true,
            process: await manager.getBotStatus(req.params.id, req.user.id)
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function clearLogs(req, res) {
    try {
        if (typeof manager.clearBotLogs !== "function") {
            return res.status(501).json({ success: false, message: "Log clearing is not supported by this runtime." });
        }
        await manager.clearBotLogs(req.params.id, req.user.id);
        return res.json({ success: true, message: "Console logs cleared." });
    } catch (error) {
        return handleError(res, error);
    }
}

async function logs(req, res) {
    try {
        const result = await manager.getBotLogs(
            req.params.id,
            req.user.id
        );

        return res.json({
            success: true,
            botId: req.params.id,
            logs: result
        });
    } catch (error) {
        return handleError(res, error);
    }
}

module.exports = { start, stop, status, logs, clearLogs };

module.exports.restart = async function(req, res) {
    try {
        await manager.stopBot(req.params.id, req.user.id);
        await dependencyInstaller.installDependencies(path.join(storage.bots, req.params.id));
        const result = await manager.startBot(req.params.id, req.user.id);

        return res.json({
            success: true,
            message: "Bot restarted successfully.",
            process: result
        });
    } catch (error) {
        return handleError(res, error);
    }
};



module.exports.terminalStatus = async function(req, res) {
    try {
        const processStatus = await manager.getBotStatus(req.params.id, req.user.id);
        const terminalAvailable = typeof manager.runBotTerminalCommand === "function";

        return res.json({
            success: true,
            terminalAvailable,
            botStatus: processStatus.status,
            message: terminalAvailable
                ? null
                : "The interactive terminal is unavailable because this NEXHOST instance is using the local runtime. Deploy NEXHOST on a Linux host with Docker to enable it."
        });
    } catch (error) {
        return handleError(res, error);
    }
};

module.exports.terminal = async function(req, res) {
    if (typeof manager.runBotTerminalCommand !== "function") {
        return res.status(503).json({
            success: false,
            message: "The interactive terminal requires the Docker runtime."
        });
    }

    const abortController = new AbortController();
    let streaming = false;

    req.on("aborted", () => abortController.abort());
    res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
    });

    try {
        const result = await manager.runBotTerminalCommand(
            req.params.id,
            req.user.id,
            req.body?.command,
            () => {
                streaming = true;
                res.status(200);
                res.set({
                    "Content-Type": "text/plain; charset=utf-8",
                    "Cache-Control": "no-store, no-transform",
                    "X-Content-Type-Options": "nosniff",
                    "X-Accel-Buffering": "no"
                });
                res.flushHeaders();
            },
            chunk => {
                if (!res.destroyed) res.write(chunk);
            },
            abortController.signal
        );

        if (res.destroyed || abortController.signal.aborted) return;

        if (result.timedOut) {
            res.write("\n[Command timed out after 15 seconds.]\n");
        }

        if (result.outputLimited) {
            res.write("\n[Output limit reached: 256 KiB.]\n");
        }

        res.end("\n[exit code: " + (result.exitCode ?? "unknown") + "]\n");
    } catch (error) {
        if (streaming) {
            if (!res.destroyed && !res.writableEnded) {
                res.end("\n[terminal error] " + (error.message || "Command failed.") + "\n");
            }
            return;
        }

        return handleError(res, error);
    }
};

module.exports.resources = async function(req, res) {
    try {
        const result = await manager.getBotResourceUsage(
            req.params.id,
            req.user.id
        );

        return res.json({
            success: true,
            resources: result
        });
    } catch (error) {
        return handleError(res, error);
    }
};
