const { spawn } = require("node:child_process");
const resourceQuotaService = require("../services/resource-quota.service");
const fs = require("node:fs");
const path = require("node:path");
const { query } = require("../../database/postgres");
const botConfigService = require("../services/bot-config.service");
const ingressService = require("../services/ingress.service");

const storage = require("../../storage/paths");
const BOTS_DIR = storage.bots;
const LOGS_DIR = storage.logs;

const BOT_MAX_OLD_SPACE_MB = Number(
    process.env.BOT_MAX_OLD_SPACE_MB || 256
);

if (
    !Number.isSafeInteger(BOT_MAX_OLD_SPACE_MB) ||
    BOT_MAX_OLD_SPACE_MB < 64 ||
    BOT_MAX_OLD_SPACE_MB > 2048
) {
    throw new Error("BOT_MAX_OLD_SPACE_MB must be between 64 and 2048.");
}

const MAX_LOG_BYTES = 1024 * 1024;

const BOT_MAX_RSS_MB = Number(process.env.BOT_MAX_RSS_MB || 512);
const RESOURCE_CHECK_INTERVAL_MS = 5000;
const RESOURCE_LIMIT_CONSECUTIVE_CHECKS = 2;

if (
    !Number.isSafeInteger(BOT_MAX_RSS_MB) ||
    BOT_MAX_RSS_MB < 64 ||
    BOT_MAX_RSS_MB > 16384
) {
    throw new Error("BOT_MAX_RSS_MB must be between 64 and 16384.");
}

const processes = new Map();

fs.mkdirSync(LOGS_DIR, { recursive: true });

async function updateStatus(botId, status) {
    await query(
        `UPDATE bots
         SET status = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [status, botId]
    );
}

async function updateLatestDeployment(botId, status, options = {}) {
    await query(
        `UPDATE deployments
         SET status = $1,
             started_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP ELSE started_at END,
             finished_at = CASE
                 WHEN $3 THEN CURRENT_TIMESTAMP
                 WHEN $4 THEN NULL
                 ELSE finished_at
             END,
             error_message = $5
         WHERE id = (
             SELECT id FROM deployments
             WHERE bot_id = $6
             ORDER BY version DESC
             LIMIT 1
         )`,
        [
            status,
            Boolean(options.started),
            Boolean(options.finished),
            Boolean(options.started),
            options.error || null,
            botId
        ]
    );
}

async function getOwnedBot(botId, ownerId) {
    const result = await query(
        `SELECT id, owner_id, name, runtime, entry_file, status
         FROM bots
         WHERE id = $1 AND owner_id = $2`,
        [botId, ownerId]
    );
    return result.rows[0] || null;
}

function prepareLogFile(logPath) {
    if (fs.existsSync(logPath)) {
        const size = fs.statSync(logPath).size;

        if (size >= MAX_LOG_BYTES) {
            const backupPath = `${logPath}.1`;

            if (fs.existsSync(backupPath)) {
                fs.unlinkSync(backupPath);
            }

            fs.renameSync(logPath, backupPath);
        }
    }

    return fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
}

function writeBoundedLog(record, data) {
    if (record.logLimitReached) return;

    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const remaining = MAX_LOG_BYTES - record.logBytes;

    if (remaining <= 0) {
        record.logLimitReached = true;
        record.logStream.write(
            "\n[LOG LIMIT REACHED] Further output discarded.\n"
        );
        return;
    }

    const allowed = buffer.subarray(0, remaining);

    if (allowed.length) {
        record.logStream.write(allowed);
        record.logBytes += allowed.length;
    }

    if (allowed.length < buffer.length) {
        record.logLimitReached = true;
        record.logStream.write(
            "\n[LOG LIMIT REACHED] Further output discarded.\n"
        );
    }
}

async function startBotInternal(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);

    if (!bot) throw new Error("Bot not found.");
    if (processes.has(botId)) {
        throw new Error("Bot is already running.");
    }

    const botDir = path.resolve(BOTS_DIR, botId);
    const entryFile = path.resolve(botDir, bot.entry_file);

    if (!entryFile.startsWith(botDir + path.sep)) {
        throw new Error("Invalid bot entry file.");
    }

    let entryStat = null;
    try { entryStat = fs.lstatSync(entryFile); } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    if (!entryStat || !entryStat.isFile() || entryStat.isSymbolicLink()) {
        throw new Error(`Cannot find ${bot.entry_file} as the selected startup file. Upload it or choose an existing file.`);
    }

    const realBotDir = fs.realpathSync(botDir);
    const realEntryFile = fs.realpathSync(entryFile);
    const relativeEntry = path.relative(realBotDir, realEntryFile);

    if (
        !relativeEntry ||
        relativeEntry.startsWith(".." + path.sep) ||
        relativeEntry === ".." ||
        path.isAbsolute(relativeEntry)
    ) {
        throw new Error("Bot entry file cannot escape its assigned directory.");
    }

    const botDataDir = path.join(botDir, ".nexhost");
    const botHome = path.join(botDataDir, "home");
    const botTmp = path.join(botDataDir, "tmp");

    for (const dir of [botDataDir, botHome, botTmp]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
    }

    const logPath = path.join(LOGS_DIR, `${botId}.log`);
    const logBytes = prepareLogFile(logPath);
    const logStream = fs.createWriteStream(logPath, { flags: "a" });

    const record = {
        child: null,
        logStream,
        logBytes,
        logLimitReached: false,
        stopping: false,
        finalized: false,
        resourceMonitor: null,
        resourceKillTimeout: null,
        resourceLimitExceeded: false,
        consecutiveMemoryLimitChecks: 0,
        memoryLimitMb: BOT_MAX_RSS_MB,
        startedAt: new Date().toISOString()
    };

    // Use the memory of the server's plan when it has one; otherwise the global default applies.
    // CPU cores cannot be capped by this runtime, so only memory is enforced here.
    try {
        const planResources = await resourceQuotaService.getRuntimeResourceLimits(bot.owner_id, bot.id);
        const planMb = Number(String(planResources.memoryLimit || "").match(/^(\d+)m$/)?.[1]);
        if (Number.isSafeInteger(planMb) && planMb >= 64 && planMb <= 65536) {
            record.memoryLimitMb = planMb;
        }
    } catch (error) {
        console.error("[LOCAL RUNTIME LIMITS]", error.message);
    }

    await updateLatestDeployment(botId, "starting", { started: true });

    let child;

    const runtimeConfig = await botConfigService.getRuntimeConfig(botId);
    const publish = await ingressService.preparePublish(botId).catch(() => null);

    try {
        const pythonExecutable = path.join(botDir, ".venv", "bin", "python");
        const isPython = runtimeConfig.runtime === "python";
        const executable = isPython
            ? (fs.existsSync(pythonExecutable) ? pythonExecutable : "python3")
            : process.execPath;
        const runtimeArgs = isPython
            ? ["-u", realEntryFile, ...runtimeConfig.startupArgs]
            : [`--max-old-space-size=${BOT_MAX_OLD_SPACE_MB}`, realEntryFile, ...runtimeConfig.startupArgs];

        child = spawn(
            executable,
            runtimeArgs,
            {
                cwd: botDir,
                shell: false,
                detached: false,
                stdio: ["ignore", "pipe", "pipe"],
                env: {
                    PATH: process.env.PATH || "",
                    HOME: botHome,
                    TMPDIR: botTmp,
                    NODE_ENV: "production",
                    PYTHONUNBUFFERED: "1",
                    ...runtimeConfig.environment,
                    // The process binds the published host port directly (no container).
                    ...(publish ? { PORT: String(publish.hostPort) } : {})
                }
            }
        );
    } catch (error) {
        await updateStatus(botId, "crashed");
        await updateLatestDeployment(botId, "failed", {
            finished: true,
            error: error.message
        });
        logStream.end();
        throw new Error(`Unable to start bot: ${error.message}`);
    }

    record.child = child;
    processes.set(botId, record);

    child.stdout.on("data", data => writeBoundedLog(record, data));
    child.stderr.on("data", data => writeBoundedLog(record, data));

    async function finalize(status, deploymentStatus, errorMessage = null) {
        if (record.finalized) return;
        record.finalized = true;
        await resourceQuotaService.releaseBotReservation(botId);

        if (record.resourceMonitor) {
            clearInterval(record.resourceMonitor);
            record.resourceMonitor = null;
        }

        if (record.resourceKillTimeout) {
            clearTimeout(record.resourceKillTimeout);
            record.resourceKillTimeout = null;
        }

        if (processes.get(botId) === record) {
            processes.delete(botId);
            cpuSamples.delete(botId);
        }

        await updateStatus(botId, status);
        await updateLatestDeployment(botId, deploymentStatus, {
            finished: true,
            error: errorMessage
        });

        if (errorMessage) {
            writeBoundedLog(record, `\n[PROCESS ERROR] ${errorMessage}\n`);
        }

        logStream.end();
    }

    child.on("error", error => {
        void finalize("crashed", "failed", error.message).catch(finalizeError => {
            console.error("[LOCAL RUNTIME FINALIZE]", finalizeError);
        });
    });

    child.on("exit", (code, signal) => {
        const stopped =
            !record.resourceLimitExceeded &&
            (record.stopping || code === 0);

        const status = stopped ? "stopped" : "crashed";
        const deploymentStatus = stopped ? "stopped" : "failed";

        const error = record.resourceLimitExceeded
            ? `Bot exceeded its ${record.memoryLimitMb} MB RSS memory limit.`
            : stopped
                ? null
                : `Process exited unexpectedly. code=${code}, signal=${signal}`;

        writeBoundedLog(
            record,
            `\n[PROCESS EXIT] code=${code} signal=${signal} status=${status}\n`
        );

        void finalize(status, deploymentStatus, error).catch(finalizeError => {
            console.error("[LOCAL RUNTIME FINALIZE]", finalizeError);
        });
    });

    return new Promise((resolve, reject) => {
        child.once("spawn", async () => {
            try {
                await resourceQuotaService.markBotRunning(botId);
            } catch (error) {
                reject(error);
                child.kill("SIGTERM");
                return;
            }
            await updateStatus(botId, "running");
            await updateLatestDeployment(botId, "running");
            await botConfigService.markConfigApplied(botId, runtimeConfig.configRevision);

            record.resourceMonitor = setInterval(() => {
                if (
                    record.finalized ||
                    record.stopping ||
                    record.resourceLimitExceeded
                ) {
                    return;
                }

                try {
                    const statusText = fs.readFileSync(
                        `/proc/${child.pid}/status`,
                        "utf8"
                    );

                    const match = statusText.match(/^VmRSS:\s+(\d+)\s+kB/m);

                    if (!match) return;

                    const memoryMB = Number(match[1]) / 1024;

                    if (memoryMB > record.memoryLimitMb) {
                        record.consecutiveMemoryLimitChecks++;
                    } else {
                        record.consecutiveMemoryLimitChecks = 0;
                    }

                    if (
                        record.consecutiveMemoryLimitChecks <
                        RESOURCE_LIMIT_CONSECUTIVE_CHECKS
                    ) {
                        return;
                    }

                    record.resourceLimitExceeded = true;

                    writeBoundedLog(
                        record,
                        `\n[RESOURCE GUARD] RSS memory ${memoryMB.toFixed(2)} MB exceeded the ${record.memoryLimitMb} MB limit. Sending SIGTERM.\n`
                    );

                    child.kill("SIGTERM");

                    record.resourceKillTimeout = setTimeout(() => {
                        if (!record.finalized && child.exitCode === null) {
                            writeBoundedLog(
                                record,
                                "\n[RESOURCE GUARD] Grace period expired. Sending SIGKILL.\n"
                            );

                            child.kill("SIGKILL");
                        }
                    }, 5000);

                } catch (error) {
                    if (error.code !== "ENOENT") {
                        writeBoundedLog(
                            record,
                            `\n[RESOURCE GUARD] Memory check failed: ${error.message}\n`
                        );
                    }
                }
            }, RESOURCE_CHECK_INTERVAL_MS);

            record.resourceMonitor.unref();

            resolve({
                botId,
                pid: child.pid,
                status: "running"
            });
        });

        child.once("error", error => {
            reject(new Error(`Unable to start bot: ${error.message}`));
        });
    });
}

async function startBot(botId, ownerId) {
    await resourceQuotaService.reserveBotStart(botId, ownerId);

    try {
        return await startBotInternal(botId, ownerId);
    } catch (error) {
        await resourceQuotaService.releaseBotReservation(botId);
        throw error;
    }
}

async function stopBot(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);
    if (!bot) throw new Error("Bot not found.");

    const record = processes.get(botId);

    if (!record) {
        await resourceQuotaService.releaseBotReservation(botId);
        await updateStatus(botId, "stopped");
        await updateLatestDeployment(botId, "stopped", { finished: true });
        return { botId, status: "stopped" };
    }

    const child = record.child;

    if (
        record.finalized ||
        child.exitCode !== null ||
        child.signalCode !== null
    ) {
        return { botId, status: "stopped" };
    }

    record.stopping = true;

    await new Promise((resolve, reject) => {
        let settled = false;
        let forceTimer;
        let failureTimer;

        function cleanup() {
            clearTimeout(forceTimer);
            clearTimeout(failureTimer);
            child.removeListener("exit", onExit);
            child.removeListener("error", onError);
        }

        function finish() {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
        }

        function onExit() {
            finish();
        }

        function onError() {
            if (record.finalized) finish();
        }

        child.once("exit", onExit);
        child.once("error", onError);

        if (
            record.finalized ||
            child.exitCode !== null ||
            child.signalCode !== null
        ) {
            finish();
            return;
        }

        forceTimer = setTimeout(() => {
            if (settled) return;

            try {
                child.kill("SIGKILL");
            } catch {}

            failureTimer = setTimeout(() => {
                if (
                    record.finalized ||
                    child.exitCode !== null ||
                    child.signalCode !== null
                ) {
                    finish();
                } else {
                    settled = true;
                    cleanup();
                    reject(new Error("Unable to confirm bot process termination."));
                }
            }, 2000);
        }, 5000);

        try {
            child.kill("SIGTERM");
        } catch {}
    });

    return { botId, status: "stopped" };
}

async function getBotStatus(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);

    if (!bot) throw new Error("Bot not found.");

    const record = processes.get(botId);

    return {
        botId,
        name: bot.name,
        status: record ? "running" : bot.status,
        pid: record ? record.child.pid : null,
        startedAt: record ? record.startedAt : null
    };
}

async function clearBotLogs(botId, ownerId) {
    await getOwnedBot(botId, ownerId);
    const logPath = path.join(LOGS_DIR, `${botId}.log`);
    await fs.promises.mkdir(LOGS_DIR, { recursive: true });
    await fs.promises.writeFile(logPath, "", { mode: 0o600 });
    return { cleared: true, mode: "local" };
}

async function getBotLogs(botId, ownerId, lines = 50) {
    const bot = await getOwnedBot(botId, ownerId);

    if (!bot) throw new Error("Bot not found.");

    const logPath = path.join(LOGS_DIR, `${botId}.log`);

    if (!fs.existsSync(logPath)) return "";

    return fs.readFileSync(logPath, "utf8")
        .split(/\r?\n/)
        .slice(-lines)
        .join("\n");
}


const CPU_CLOCK_TICKS = 100;
const cpuSamples = new Map();


const storageUsageCache = new Map();
async function measureBotStorage(botId) {
    const cached = storageUsageCache.get(botId);
    if (cached && Date.now() - cached.checkedAt < 30000) return cached.bytes;
    const root = path.resolve(BOTS_DIR, botId);
    if (!root.startsWith(BOTS_DIR + path.sep)) return null;
    let totalBytes = 0;
    let visited = 0;
    const pending = [root];
    while (pending.length && visited < 20000) {
        const directory = pending.pop();
        let entries;
        try {
            entries = await fs.promises.readdir(directory, { withFileTypes: true });
        } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
        }
        for (const entry of entries) {
            if (++visited > 20000) break;
            const fullPath = path.join(directory, entry.name);
            if (entry.isDirectory()) pending.push(fullPath);
            else if (entry.isFile()) {
                try { totalBytes += (await fs.promises.stat(fullPath)).size; }
                catch (error) { if (error.code !== "ENOENT") throw error; }
            }
        }
    }
    if (visited >= 20000) return null;
    storageUsageCache.set(botId, { bytes: totalBytes, checkedAt: Date.now() });
    return totalBytes;
}

async function getBotResourceUsage(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);

    if (!bot) throw new Error("Bot not found.");

    const record = processes.get(botId);

    if (!record) {
        return {
            botId,
            status: bot.status,
            running: false,
            pid: null,
            cpuPercent: null,
            memoryMB: null,
            networkRxBytes: null,
            networkTxBytes: null,
            diskBytes: await measureBotStorage(botId),
            uptimeSeconds: null
        };
    }

    const pid = record.child.pid;

    try {
        const stat = fs.readFileSync(
            `/proc/${pid}/stat`,
            "utf8"
        );

        const end = stat.lastIndexOf(")");
        const fields = stat.slice(end + 2).trim().split(/\s+/);

        const userTicks = Number(fields[11]);
        const systemTicks = Number(fields[12]);

        const totalTicks = userTicks + systemTicks;

        const now = process.hrtime.bigint();
        const previous = cpuSamples.get(botId);

        let cpuPercent = null;

        if (previous) {
            const elapsedSeconds =
                Number(now - previous.time) / 1e9;

            const tickDifference =
                totalTicks - previous.ticks;

            if (elapsedSeconds > 0 && tickDifference >= 0) {
                cpuPercent =
                    (tickDifference / CPU_CLOCK_TICKS) /
                    elapsedSeconds * 100;
            }
        }

        cpuSamples.set(botId, {
            ticks: totalTicks,
            time: now
        });

        const status = fs.readFileSync(
            `/proc/${pid}/status`,
            "utf8"
        );

        const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB/m);

        if (!rssMatch) {
            throw new Error("Unable to read process memory.");
        }

        const memoryMB = Number(rssMatch[1]) / 1024;

        const uptimeSeconds = Math.floor(
            (Date.now() - Date.parse(record.startedAt)) / 1000
        );

        return {
            botId,
            name: bot.name,
            status: "running",
            running: true,
            pid,
            cpuPercent: cpuPercent === null
                ? null
                : Number(cpuPercent.toFixed(2)),
            memoryMB: Number(memoryMB.toFixed(2)),
            networkRxBytes: null,
            networkTxBytes: null,
            diskBytes: await measureBotStorage(botId),
            uptimeSeconds
        };

    } catch (error) {
        if (error.code === "ENOENT") {
            return {
                botId,
                status: "unavailable",
                running: false,
                pid,
                cpuPercent: null,
                memoryMB: null,
                networkRxBytes: null,
                networkTxBytes: null,
                diskBytes: await measureBotStorage(botId),
                uptimeSeconds: null
            };
        }

        throw error;
    }
}

async function recoverStaleBots() {
    await query(
        `UPDATE bots
         SET status = 'crashed', updated_at = CURRENT_TIMESTAMP
         WHERE status = 'running'`
    );

    await query(
        `UPDATE deployments
         SET status = 'failed',
             finished_at = CURRENT_TIMESTAMP,
             error_message = 'NEXHOST restarted while this deployment was running.'
         WHERE status IN ('starting', 'running')`
    );

    await resourceQuotaService.reconcileBotReservations();
}

async function stopAll() {
    const botIds = [...processes.keys()];

    const results = await Promise.allSettled(
        botIds.map(async botId => {
            const botResult = await query(
                "SELECT owner_id FROM bots WHERE id = $1",
                [botId]
            );
            const bot = botResult.rows[0];

            if (!bot) {
                throw new Error(`Bot ${botId} was not found during shutdown.`);
            }

            return stopBot(botId, bot.owner_id);
        })
    );

    let stopped = 0;
    let failed = 0;

    for (const result of results) {
        if (result.status === "fulfilled") {
            stopped++;
        } else {
            failed++;
            console.error("[SHUTDOWN] Failed to stop bot:", result.reason);
        }
    }

    return { stopped, failed };
}

async function getTerminalAvailability() {
    return {
        available: false,
        message: "Interactive terminal is disabled for the local process runtime. This host does not isolate each bot from the NEXHOST/Termux environment, so opening a shell could expose host files and credentials. Use the bot Files and Console views, or run NEXHOST with the Docker runtime on an isolated Linux host."
    };
}

module.exports = {
    startBot,
    stopBot,
    getBotStatus,
    getBotLogs,
    clearBotLogs,
    getTerminalAvailability,
    getBotResourceUsage,
    recoverStaleBots,
    stopAll
};
