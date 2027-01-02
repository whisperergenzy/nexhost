const botLifecycleLock = require("../middleware/bot-lifecycle-lock");
const manager = require("../services/process-manager");
const dependencyInstaller = require("../services/dependency-installer.service");
const path = require("node:path");
const storage = require("../../storage/paths");
const { query } = require("../../database/postgres");
const { createNotification } = require("../services/notification.service");
const workloadScheduler = require("../services/workload-scheduler.service");

function handleError(res, error) {
    const status = error.message === "Bot not found."
        ? 404
        : error.code === "BOT_NOT_RUNNING"
            ? 409
            : error.code === "BOT_TERMINAL_BUSY"
                ? 429
                : ["BOT_RUNNING_PLATFORM_LIMIT", "HOST_CAPACITY_EXHAUSTED"].includes(error.code)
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

function isRuntimeExecutionUnavailable(error) {
    return error?.code === "BOT_RUNTIME_DISABLED";
}

const lifecycleOperations = new Map();

async function recordConsoleEvent(botId, phase, message, level = "info") {
    try {
        await query(
            "INSERT INTO server_installation_events (server_id, job_id, phase, message, level) VALUES ($1, NULL, $2, $3, $4)",
            [botId, phase, String(message || "").slice(0, 2000), level]
        );

        if (level === "error" || (phase === "running" && level === "success")) {
            const owner = await query(
                "SELECT owner_id, name FROM bots WHERE id = $1",
                [botId]
            );
            const bot = owner.rows[0];
            if (bot) {
                await createNotification({
                    ownerId: bot.owner_id,
                    serverId: botId,
                    serverName: bot.name,
                    title: level === "error" ? "Server operation failed" : "Server is running",
                    message,
                    severity: level
                });
            }
        }
    } catch (error) {
        console.error("[CONSOLE EVENT]", error.message);
    }
}

async function queueLifecycleOperation(req, res, action) {
    const botId = req.params.id;
    const ownerId = req.user.id;

    const existing = lifecycleOperations.get(botId);
    if (existing) {
        // A start that is still waiting for a worker or installing dependencies can be
        // cancelled. The cancel takes effect at the next checkpoint in that start.
        if (action === "stop" && existing.status === "starting") {
            existing.cancelRequested = true;
            existing.status = "stopping";
            await recordConsoleEvent(botId, "stopping", "Stop requested while the server was starting. Cancelling the start…", "warning");
            return res.status(202).json({
                success: true,
                accepted: true,
                status: "stopping",
                message: "Stop accepted. Cancelling the start…"
            });
        }
        return res.status(409).json({ success: false, message: "A server operation is already in progress." });
    }

    const ownedBot = await query(
        "SELECT id, status FROM bots WHERE id = $1 AND owner_id = $2",
        [botId, ownerId]
    );
    if (!ownedBot.rowCount) return res.status(404).json({ success: false, message: "Bot not found." });

    const currentStatus = String(ownedBot.rows[0].status || "").toLowerCase();
    if (["starting", "restarting", "stopping"].includes(currentStatus)) {
        return res.status(409).json({ success: false, message: "A server operation is already in progress." });
    }
    if (action === "start" && currentStatus === "running") {
        return res.status(409).json({ success: false, message: "Server is already running." });
    }
    if (["stop", "restart"].includes(action) && currentStatus !== "running") {
        return res.status(409).json({ success: false, message: "Server is not running. Use Start instead." });
    }

    const transitionalStatus = action === "restart" ? "restarting" : action === "stop" ? "stopping" : "starting";
    await recordConsoleEvent(botId, transitionalStatus, action === "start" ? "Start requested by user." : action === "stop" ? "Stop requested by user." : "Restart requested by user.");

    const record = { status: transitionalStatus, cancelRequested: false, promise: null };
    lifecycleOperations.set(botId, record);
    botLifecycleLock.markBackground(botId);
    const throwIfCancelled = () => {
        if (!record.cancelRequested) return;
        const error = new Error("Start cancelled by user.");
        error.cancelled = true;
        throw error;
    };
    const operation = workloadScheduler.run(action, async () => {
        let dependencyOutput = "";
        let dependencyOutputCount = 0;
        let dependencyOutputQueue = Promise.resolve();
        const captureDependencyOutput = chunk => {
            dependencyOutput += String(chunk || "");
            const lines = dependencyOutput.split(/\r?\n/);
            dependencyOutput = lines.pop() || "";
            for (const rawLine of lines) {
                const line = rawLine.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
                if (!line || dependencyOutputCount >= 120) continue;
                dependencyOutputCount++;
                dependencyOutputQueue = dependencyOutputQueue.then(() => recordConsoleEvent(botId, "dependencies", line));
            }
        };
        try {
            if (action === "start" || action === "restart") {
                if (action === "restart") {
                    await recordConsoleEvent(botId, "restarting", "Stopping the current application process...");
                    await manager.stopBot(botId, ownerId);
                }
                throwIfCancelled();
                await recordConsoleEvent(botId, "starting", "Checking runtime configuration and application files...");
                await recordConsoleEvent(botId, "dependencies", "Installing dependencies...");
                const dependencyResult = await dependencyInstaller.installDependencies(path.join(storage.bots, botId), captureDependencyOutput);
                const remaining = dependencyOutput.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
                if (remaining && dependencyOutputCount < 120) {
                    dependencyOutputQueue = dependencyOutputQueue.then(() => recordConsoleEvent(botId, "dependencies", remaining.slice(0, 1000)));
                }
                await dependencyOutputQueue;
                await recordConsoleEvent(botId, "dependencies", dependencyResult.installed ? "Dependencies installed successfully." : "Dependency checks completed; no installation was required.", "success");
                throwIfCancelled();
                await recordConsoleEvent(botId, "starting", "Launching application process...");
                await manager.startBot(botId, ownerId);
                await recordConsoleEvent(botId, "running", "Server marked as running. Application process started successfully.", "success");
            } else {
                await recordConsoleEvent(botId, "stopping", "Stopping application process...");
                await manager.stopBot(botId, ownerId);
                await recordConsoleEvent(botId, "stopped", "Server marked as stopped.", "warning");
            }
        } catch (error) {
            const remainingOutput = dependencyOutput.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
            if (remainingOutput && dependencyOutputCount < 120) {
                dependencyOutputQueue = dependencyOutputQueue.then(() => recordConsoleEvent(botId, "dependencies", remainingOutput.slice(0, 1000)));
            }
            await dependencyOutputQueue.catch(() => {});
            if (error.cancelled) {
                await recordConsoleEvent(botId, "stopped", "Start cancelled. The server is stopped.", "warning");
            } else if (isRuntimeExecutionUnavailable(error)) {
                const message = "Execution unavailable locally. " +
                    "Your files and dashboard remain available; run applications on an isolated Linux host with Docker.";
                await recordConsoleEvent(botId, "unavailable", message, "warning");
                await query(
                    "UPDATE bots SET status = 'unavailable', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND owner_id = $2",
                    [botId, ownerId]
                ).catch(() => {});
                console.info("[PROCESS " + action.toUpperCase() + "]", message);
            } else {
                await recordConsoleEvent(botId, "failed", "Server " + action + " failed: " + (error.message || error), "error");
                await query(
                    "UPDATE bots SET status = 'crashed', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND owner_id = $2",
                    [botId, ownerId]
                ).catch(() => {});
                console.error("[PROCESS " + action.toUpperCase() + "]", error.message);
            }
        } finally {
            lifecycleOperations.delete(botId);
            botLifecycleLock.clearBackground(botId);
        }
    }, { maxWaitMs: 5 * 60 * 1000 });

    record.promise = operation;
    return res.status(202).json({
        success: true,
        accepted: true,
        status: transitionalStatus,
        message: action === "start" ? "Start accepted. Preparing dependencies and launching the server…" :
            action === "stop" ? "Stop accepted. Shutting down the server…" :
                "Restart accepted. Restarting the server…"
    });
}

async function start(req, res) {
    try {
        return await queueLifecycleOperation(req, res, "start");
    } catch (error) {
        return handleError(res, error);
    }
}

async function stop(req, res) {
    try {
        return await queueLifecycleOperation(req, res, "stop");
    } catch (error) {
        return handleError(res, error);
    }
}

async function status(req, res) {
    try {
        const process = await manager.getBotStatus(req.params.id, req.user.id);
        const operation = lifecycleOperations.get(req.params.id);
        if (operation) process.status = operation.status;
        return res.json({ success: true, process });
    } catch (error) {
        return handleError(res, error);
    }
}

const CONSOLE_CLEAR_PHASE = "console-clear";

async function clearLogs(req, res) {
    try {
        if (typeof manager.clearBotLogs !== "function") {
            return res.status(501).json({ success: false, message: "Log clearing is not supported by this runtime." });
        }
        await manager.clearBotLogs(req.params.id, req.user.id);
        // The console shows platform events too (install, deployment, start/stop
        // lines), including ones tied to a provisioning job, so deleting only some
        // rows let the rest come straight back. Instead leave a "cleared here"
        // marker: the console shows only what happens after the newest marker,
        // while installation history stays intact elsewhere.
        await query(
            `DELETE FROM server_installation_events e
             USING servers s
             WHERE e.server_id = s.id AND s.id = $1 AND s.owner_id = $2 AND e.phase = $3`,
            [req.params.id, req.user.id, CONSOLE_CLEAR_PHASE]
        );
        await query(
            `INSERT INTO server_installation_events (server_id, phase, message, level)
             SELECT s.id, $3, 'Console cleared.', 'info'
             FROM servers s WHERE s.id = $1 AND s.owner_id = $2`,
            [req.params.id, req.user.id, CONSOLE_CLEAR_PHASE]
        );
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
        const events = await query(
            `SELECT e.phase, e.message, e.level, e.created_at
             FROM server_installation_events e
             JOIN servers s ON s.id = e.server_id
             WHERE e.server_id = $1 AND s.owner_id = $2
               AND e.phase <> $3
               AND e.id > COALESCE((
                   SELECT MAX(c.id) FROM server_installation_events c
                   WHERE c.server_id = e.server_id AND c.phase = $3
               ), 0)
             ORDER BY e.id DESC
             LIMIT 100`,
            [req.params.id, req.user.id, CONSOLE_CLEAR_PHASE]
        );
        const platformLines = events.rows.reverse().map(event => {
            const timestamp = new Date(event.created_at).toLocaleTimeString();
            const label = String(event.phase || "system").toUpperCase();
            return "[" + timestamp + "] [NEXHOST " + label + "] " + event.message;
        });
        const applicationOutput = typeof result === "string" ? result : String(result?.logs || "");
        const combinedLogs = [
            ...platformLines,
            applicationOutput ? "[APPLICATION OUTPUT]" : "",
            applicationOutput
        ].filter(Boolean).join("\n");

        return res.json({
            success: true,
            botId: req.params.id,
            logs: combinedLogs || "Waiting for server activity..."
        });
    } catch (error) {
        return handleError(res, error);
    }
}

module.exports = { start, stop, status, logs, clearLogs, isRuntimeExecutionUnavailable };

module.exports.restart = async function(req, res) {
    try {
        return await queueLifecycleOperation(req, res, "restart");
    } catch (error) {
        return handleError(res, error);
    }
};



module.exports.terminalStatus = async function(req, res) {
    try {
        const processStatus = await manager.getBotStatus(req.params.id, req.user.id);
        const availability = typeof manager.getTerminalAvailability === "function"
            ? await manager.getTerminalAvailability()
            : {
                available: false,
                message: "This runtime does not provide an isolated interactive terminal."
            };

        return res.json({
            success: true,
            terminalAvailable: Boolean(availability.available),
            botStatus: processStatus.status,
            message: availability.message || null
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

        // Resource polling can run while a lifecycle operation is in progress.
        // Keep its response aligned with the authoritative operation state instead
        // of exposing the runtime's previous running/stopped snapshot.
        const operation = lifecycleOperations.get(req.params.id);
        if (operation) {
            result.status = operation.status;
            result.running = false;
            result.pid = null;
            result.cpuPercent = null;
            result.memoryMB = null;
            result.uptimeSeconds = null;
        }

        return res.json({
            success: true,
            resources: result
        });
    } catch (error) {
        return handleError(res, error);
    }
};
