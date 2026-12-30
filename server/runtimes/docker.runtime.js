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

const NODE_RUNTIME_IMAGE_OVERRIDE = process.env.NEXHOST_DOCKER_IMAGE || "";
const PYTHON_RUNTIME_IMAGE_OVERRIDE = process.env.NEXHOST_PYTHON_RUNTIME_IMAGE || "";
const MEMORY_LIMIT = process.env.DOCKER_BOT_MEMORY || "512m";
const CPU_LIMIT = process.env.DOCKER_BOT_CPUS || "1";
const PID_LIMIT = Number(process.env.DOCKER_BOT_PIDS || 128);
const OLD_SPACE_MB = Number(process.env.BOT_MAX_OLD_SPACE_MB || 256);

const containers = new Map();
const terminalCommands = new Set();

fs.mkdirSync(LOGS_DIR, { recursive: true });

function validateResourceConfig(memoryLimit = MEMORY_LIMIT, cpuLimit = CPU_LIMIT) {
    const memoryMatch = memoryLimit.match(/^(\d+)([bBkKmMgG])$/);
    const memoryBytes = memoryMatch
        ? Number(memoryMatch[1]) * ({
            b: 1,
            k: 1024,
            m: 1024 ** 2,
            g: 1024 ** 3
        })[memoryMatch[2].toLowerCase()]
        : NaN;

    if (
        !Number.isFinite(memoryBytes) ||
        memoryBytes < 64 * 1024 ** 2 ||
        memoryBytes > 64 * 1024 ** 3
    ) {
        throw new Error("Invalid DOCKER_BOT_MEMORY setting. Use 64m–64g.");
    }

    const cpus = Number(cpuLimit);

    if (!Number.isFinite(cpus) || cpus < 0.1 || cpus > 64) {
        throw new Error("Invalid DOCKER_BOT_CPUS setting. Use 0.1–64.");
    }
}

function validateBotId(id) {
    if (
        typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    ) {
        throw new Error("Invalid bot ID.");
    }
}

function containerName(botId) {
    validateBotId(botId);
    return `nexhost-bot-${botId}`;
}

function docker(args, options = {}) {
    return new Promise((resolve, reject) => {
        const timeout = options.timeout || 30000;
        const maxBuffer = options.maxBuffer || 2 * 1024 * 1024;

        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;

        const child = spawn("docker", args, {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });

        function finish(error, output) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);

            if (error) reject(error);
            else resolve(output.trim());
        }

        function collect(stream, chunk, label) {
            const value = chunk.toString("utf8");

            if (label === "stdout") stdout += value;
            else stderr += value;

            if (stdout.length + stderr.length > maxBuffer) {
                child.kill("SIGKILL");
                finish(new Error("Docker output exceeded the allowed limit."));
            }
        }

        child.stdout.on("data", chunk => collect(child.stdout, chunk, "stdout"));
        child.stderr.on("data", chunk => collect(child.stderr, chunk, "stderr"));

        child.on("error", error => {
            finish(new Error(`Docker execution failed: ${error.message}`));
        });

        child.on("close", code => {
            if (timedOut) {
                finish(new Error("Docker command timed out."));
                return;
            }

            if (code !== 0) {
                finish(new Error(
                    (stderr || stdout || `Docker command failed (exit ${code}).`).trim()
                ));
                return;
            }

            finish(null, stdout);
        });

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeout);
    });
}

function networkName(botId) {
    validateBotId(botId);
    return `nexhost-net-${botId}`;
}

async function ensureDockerNetwork(botId) {
    const network = networkName(botId);

    try {
        await docker(["network", "inspect", network]);
    } catch {
        await docker([
            "network", "create",
            "--driver", "bridge",
            "--opt", "com.docker.network.bridge.enable_icc=false",
            "--label", "com.nexhost.managed=true",
            "--label", `com.nexhost.bot-id=${botId}`,
            network
        ]);
    }
}

async function removeDockerNetwork(botId) {
    try {
        await docker(["network", "rm", networkName(botId)]);
    } catch (error) {
        if (!/no such network|not found/i.test(error.message)) {
            throw error;
        }
    }
}

async function getOwnedBot(botId, ownerId) {
    validateBotId(botId);

    const result = await query(
        `SELECT id, owner_id, name, runtime, entry_file, status
         FROM bots
         WHERE id = $1 AND owner_id = $2`,
        [botId, ownerId]
    );

    const bot = result.rows[0];
    if (!bot) throw new Error("Bot not found.");
    return bot;
}

async function updateStatus(botId, status) {
    await query(
        `UPDATE bots
         SET status = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [status, botId]
    );

    if (status === "crashed") {
        try {
            const serverResult = await query(
                "SELECT id, owner_id, name FROM servers WHERE bot_id = $1 LIMIT 1",
                [botId]
            );
            const server = serverResult.rows[0];
            if (server) {
                await query(
                    `INSERT INTO server_activity_events
                        (owner_id, server_id, server_name, event_type, title, description, severity)
                     SELECT $1, $2, $3, 'server_crashed', 'Application crashed', 
                            'The application process stopped unexpectedly. Check the Console logs for details.', 'error'
                     WHERE NOT EXISTS (
                        SELECT 1 FROM server_activity_events
                        WHERE server_id = $2
                          AND event_type = 'server_crashed'
                          AND created_at > CURRENT_TIMESTAMP - INTERVAL '10 minutes'
                     )`,
                    [server.owner_id, server.id, server.name]
                );
            }
        } catch (error) {
            console.error("[SERVER ACTIVITY]", error.message);
        }
    }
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

async function inspectContainer(botId) {
    try {
        const output = await docker([
            "inspect",
            containerName(botId)
        ]);

        const result = JSON.parse(output);
        return result[0] || null;
    } catch (error) {
        if (/no such object|no such container/i.test(error.message)) {
            return null;
        }

        throw error;
    }
}

async function removeFailedStartContainer(botId) {
    const container = await inspectContainer(botId);

    if (!container) return false;

    const labels = container.Config?.Labels || {};

    if (
        labels["com.nexhost.managed"] !== "true" ||
        labels["com.nexhost.bot-id"] !== botId
    ) {
        throw new Error(
            "Refusing to remove a container without matching NEXHOST ownership labels."
        );
    }

    await docker(["rm", "-f", containerName(botId)], {
        timeout: 30000
    });

    containers.delete(botId);
    return true;
}

function resolveBotEntry(bot) {
    const botDir = path.resolve(BOTS_DIR, bot.id);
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

    return {
        botDir: realBotDir,
        entryFile: `/app/${relativeEntry.split(path.sep).join("/")}`
    };
}

async function clearMissingDockerContainer(botId, bot) {
    containers.delete(botId);
    await resourceQuotaService.releaseBotReservation(botId);

    if (bot.status === "running") {
        await updateStatus(botId, "crashed");
        await updateLatestDeployment(botId, "failed", {
            finished: true,
            error: "The Docker container is no longer available."
        });
    }
}

async function finalizeContainer(botId, container) {
    if (!container || container.State.Running) return;

    containers.delete(botId);
    await resourceQuotaService.releaseBotReservation(botId);

    const successful = container.State.ExitCode === 0;
    const status = successful ? "stopped" : "crashed";
    const deploymentStatus = successful ? "stopped" : "failed";

    const error = successful
        ? null
        : `Docker container exited unexpectedly. Exit code: ${container.State.ExitCode}`;

    await updateStatus(botId, status);
    await updateLatestDeployment(botId, deploymentStatus, {
        finished: true,
        error
    });
}

async function startBotInternal(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);
    const planResources = await resourceQuotaService.getRuntimeResourceLimits(bot.owner_id, bot.id);
    const memoryLimit = planResources.memoryLimit || MEMORY_LIMIT;
    const cpuLimit = planResources.cpuLimit || CPU_LIMIT;
    validateResourceConfig(memoryLimit, cpuLimit);

    const existing = await inspectContainer(botId);

    if (existing && existing.State.Running) {
        throw new Error("Bot is already running.");
    }

    if (existing) {
        await docker(["rm", "-f", containerName(botId)]);
    }

    const { botDir, entryFile } = resolveBotEntry(bot);
    const runtimeConfig = await botConfigService.getRuntimeConfig(botId);
    const publish = await ingressService.preparePublish(botId);

    if (!["node", "python"].includes(bot.runtime)) {
        throw new Error("Unsupported application runtime. Choose Node.js or Python.");
    }

    const runtimeImage = bot.runtime === "python"
        ? (PYTHON_RUNTIME_IMAGE_OVERRIDE || `python:${runtimeConfig.pythonVersion}-alpine`)
        : (NODE_RUNTIME_IMAGE_OVERRIDE || `node:${runtimeConfig.nodeVersion}-alpine`);
    const runtimeCommand = bot.runtime === "python"
        ? [fs.existsSync(path.join(botDir, ".venv", "bin", "python")) ? "/app/.venv/bin/python" : "python", "-u", entryFile, ...runtimeConfig.startupArgs]
        : [`--max-old-space-size=${OLD_SPACE_MB}`, entryFile, ...runtimeConfig.startupArgs];

    if (
        !Number.isSafeInteger(OLD_SPACE_MB) ||
        OLD_SPACE_MB < 64 ||
        OLD_SPACE_MB > 2048
    ) {
        throw new Error("Invalid BOT_MAX_OLD_SPACE_MB setting.");
    }

    if (
        !Number.isSafeInteger(PID_LIMIT) ||
        PID_LIMIT < 16 ||
        PID_LIMIT > 4096
    ) {
        throw new Error("Invalid DOCKER_BOT_PIDS setting.");
    }

    await updateLatestDeployment(botId, "starting", { started: true });

    try {
        await ensureDockerNetwork(botId);
        await docker([
            "run",
            "-d",
            "--pull=missing",
            "--name", containerName(botId),
            "--label", "com.nexhost.managed=true",
            "--label", `com.nexhost.bot-id=${botId}`,
            "--restart=no",
            "--user", "10001:10001",
            "--memory", memoryLimit,
            "--memory-swap", memoryLimit,
            "--cpus", cpuLimit,
            "--pids-limit", String(PID_LIMIT),
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--network", networkName(botId),
            "--log-driver=json-file",
            "--log-opt", "max-size=1m",
            "--log-opt", "max-file=2",
            "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m,uid=10001,gid=10001",
            "--tmpfs", "/home/nexhost:rw,nosuid,nodev,size=64m,uid=10001,gid=10001",
            "--mount", `type=bind,source=${botDir},target=/app,readonly`,
            "--workdir", "/app",
            ...(bot.runtime === "python" ? ["--env", "PYTHONUNBUFFERED=1"] : []),
            ...Object.entries(runtimeConfig.environment).flatMap(
                ([key, value]) => ["--env", `${key}=${value}`]
            ),
            ...ingressService.dockerPublishArgs(publish),
            runtimeImage,
            ...runtimeCommand
        ], { timeout: 120000 });

        const container = await inspectContainer(botId);

        if (!container || !container.State.Running) {
            throw new Error("Docker container failed to start.");
        }

        containers.set(botId, true);
        await resourceQuotaService.markBotRunning(botId);

        await updateStatus(botId, "running");
        await botConfigService.markConfigApplied(botId, runtimeConfig.configRevision);
        await updateLatestDeployment(botId, "running");

        return {
            botId,
            pid: container.State.Pid,
            status: "running"
        };

    } catch (error) {
        try {
            await removeFailedStartContainer(botId);
        } catch (cleanupError) {
            console.error("[DOCKER CONTAINER CLEANUP]", cleanupError.message);
        }

        try {
            await removeDockerNetwork(botId);
        } catch (cleanupError) {
            console.error("[DOCKER NETWORK CLEANUP]", cleanupError.message);
        }

        await updateStatus(botId, "crashed");
        await updateLatestDeployment(botId, "failed", {
            finished: true,
            error: error.message
        });

        throw new Error(`Unable to start bot: ${error.message}`);
    }
}

async function startBot(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);
    const existing = await inspectContainer(botId);

    if (existing && existing.State.Running) {
        throw new Error("Bot is already running.");
    }

    if (existing) {
        await finalizeContainer(botId, existing);
    } else {
        await clearMissingDockerContainer(botId, bot);
    }

    await resourceQuotaService.reserveBotStart(botId, ownerId);

    try {
        return await startBotInternal(botId, ownerId);
    } catch (error) {
        await resourceQuotaService.releaseBotReservation(botId);
        throw error;
    }
}

async function stopBot(botId, ownerId) {
    await getOwnedBot(botId, ownerId);

    const container = await inspectContainer(botId);

    if (container && container.State.Running) {
        await docker([
            "stop",
            "--time", "5",
            containerName(botId)
        ]);

        await docker(["rm", containerName(botId)]);
    } else if (container) {
        await docker(["rm", containerName(botId)]);
    }

    await removeDockerNetwork(botId);
    containers.delete(botId);
    await resourceQuotaService.releaseBotReservation(botId);
    await updateStatus(botId, "stopped");
    await updateLatestDeployment(botId, "stopped", { finished: true });

    return { botId, status: "stopped" };
}

async function getBotStatus(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);
    const container = await inspectContainer(botId);

    if (!container) {
        await clearMissingDockerContainer(botId, bot);

        return {
            botId,
            name: bot.name,
            status: bot.status === "running" ? "crashed" : bot.status,
            pid: null,
            startedAt: null
        };
    }

    if (!container.State.Running) {
        await finalizeContainer(botId, container);
    } else {
        containers.set(botId, true);
        await updateStatus(botId, "running");
    }

    const statusResult = container.State.Running
        ? null
        : await query("SELECT status FROM bots WHERE id = $1", [botId]);
    const currentStatus = container.State.Running
        ? "running"
        : (statusResult.rows[0]?.status || bot.status);

    return {
        botId,
        name: bot.name,
        status: currentStatus,
        pid: container.State.Running ? container.State.Pid : null,
        startedAt: container.State.StartedAt || null
    };
}

async function clearBotLogs(botId, ownerId) {
    await getOwnedBot(botId, ownerId);
    const buildLog = path.join(LOGS_DIR, `build-${botId}.log`);
    await fs.promises.truncate(buildLog, 0).catch(error => {
        if (error.code !== "ENOENT") throw error;
    });
    const container = await inspectContainer(botId);
    if (!container) return { cleared: true, mode: "empty" };
    const labels = container.Config?.Labels || {};
    if (labels["com.nexhost.managed"] !== "true" || labels["com.nexhost.bot-id"] !== botId) {
        throw new Error("Refusing to clear logs for a container without matching NEXHOST ownership labels.");
    }
    const logPath = container.LogPath;
    if (!logPath || !path.isAbsolute(logPath)) {
        throw new Error("Docker did not provide a valid container log path.");
    }
    await fs.promises.truncate(logPath, 0);
    return { cleared: true, mode: "docker" };
}

async function getBotLogs(botId, ownerId, lines = 50) {
    await getOwnedBot(botId, ownerId);
    const count = Math.max(1, Math.min(Number(lines) || 50, 500));
    let buildOutput = "";
    try {
        buildOutput = await fs.promises.readFile(path.join(LOGS_DIR, `build-${botId}.log`), "utf8");
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    let runtimeOutput = "";
    try {
        runtimeOutput = await docker(["logs", "--tail", String(count), containerName(botId)], { timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
    } catch (error) {
        if (!/no such container/i.test(error.message)) throw error;
    }
    return [buildOutput.trim(), runtimeOutput.trim()].filter(Boolean).join("\n");
}

async function runBotTerminalCommand(botId, ownerId, command, onStart, onOutput, signal) {
    await getOwnedBot(botId, ownerId);

    if (
        typeof command !== "string" ||
        !command.trim() ||
        command.length > 1500 ||
        command.includes("\0")
    ) {
        throw new Error("Enter a command of up to 1,500 characters.");
    }

    const container = await inspectContainer(botId);

    if (!container || !container.State.Running) {
        const error = new Error("Start this bot before using its terminal.");
        error.code = "BOT_NOT_RUNNING";
        throw error;
    }

    const labels = container.Config?.Labels || {};

    if (
        labels["com.nexhost.managed"] !== "true" ||
        labels["com.nexhost.bot-id"] !== botId
    ) {
        throw new Error("Terminal access denied: container ownership could not be verified.");
    }

    if (terminalCommands.has(botId)) {
        const error = new Error("A terminal command is already running for this bot.");
        error.code = "BOT_TERMINAL_BUSY";
        throw error;
    }

    terminalCommands.add(botId);

    return new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let outputLimited = false;
        let outputBytes = 0;
        let forceKillTimer = null;

        const maxOutputBytes = 256 * 1024;

        function finish(error, result) {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutTimer);
            if (forceKillTimer) clearTimeout(forceKillTimer);
            if (signal) signal.removeEventListener("abort", abortCommand);
            terminalCommands.delete(botId);

            if (error) reject(error);
            else resolve(result);
        }

        function abortCommand() {
            child.kill("SIGTERM");
            forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 500);
        }

        const child = spawn("docker", [
            "exec",
            "--user", "10001:10001",
            "--workdir", "/app",
            containerName(botId),
            "/bin/sh",
            "-lc",
            "/bin/busybox timeout 15s /bin/sh -lc \"$1\"",
            "nexhost-terminal",
            command
        ], {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });

        if (typeof onStart === "function") onStart();

        function forward(stream, chunk) {
            if (settled) return;

            const remaining = maxOutputBytes - outputBytes;
            if (remaining <= 0) {
                outputLimited = true;
                child.kill("SIGTERM");
                return;
            }

            const allowed = chunk.subarray(0, remaining);
            outputBytes += allowed.length;

            if (allowed.length && typeof onOutput === "function") {
                onOutput(allowed.toString("utf8"), stream);
            }

            if (allowed.length < chunk.length) {
                outputLimited = true;
                child.kill("SIGTERM");
            }
        }

        child.stdout.on("data", chunk => forward("stdout", chunk));
        child.stderr.on("data", chunk => forward("stderr", chunk));
        child.on("error", error => finish(error));
        child.on("close", (code, childSignal) => {
            finish(null, {
                exitCode: code,
                signal: childSignal,
                timedOut: timedOut || code === 124,
                outputLimited
            });
        });

        const timeoutTimer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 500);
        }, 18000);

        if (signal) {
            if (signal.aborted) abortCommand();
            else signal.addEventListener("abort", abortCommand, { once: true });
        }
    });
}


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
            visited++;
            if (visited > 20000) break;
            const fullPath = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                pending.push(fullPath);
            } else if (entry.isFile()) {
                try {
                    totalBytes += (await fs.promises.stat(fullPath)).size;
                } catch (error) {
                    if (error.code !== "ENOENT") throw error;
                }
            }
        }
    }

    if (visited >= 20000) return null;
    storageUsageCache.set(botId, { bytes: totalBytes, checkedAt: Date.now() });
    return totalBytes;
}

async function getBotResourceUsage(botId, ownerId) {
    const bot = await getOwnedBot(botId, ownerId);
    const container = await inspectContainer(botId);

    if (!container || !container.State.Running) {
        if (container) await finalizeContainer(botId, container);
        else await clearMissingDockerContainer(botId, bot);

        const statusResult = container
            ? await query("SELECT status FROM bots WHERE id = $1", [botId])
            : null;
        const currentStatus = container
            ? (statusResult.rows[0]?.status || bot.status)
            : (bot.status === "running" ? "crashed" : bot.status);

        return {
            botId,
            status: currentStatus,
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

    const output = await docker([
        "stats",
        "--no-stream",
        "--format",
        "{{.CPUPerc}}|{{.MemUsage}}|{{.NetIO}}",
        containerName(botId)
    ], { timeout: 15000 });

    const [cpuText, memoryText, networkText] = output.split("|");
    const networkValues = networkText && [...networkText.matchAll(/([\d.]+)\s*(B|kB|MB|GB|TB|KiB|MiB|GiB|TiB)/gi)];
    const networkMultipliers = {
        B: 1, kB: 1000, MB: 1000 ** 2, GB: 1000 ** 3, TB: 1000 ** 4,
        KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4
    };
    const networkBytes = networkValues && networkValues.length >= 2
        ? networkValues.slice(0, 2).map(match => Number(match[1]) * networkMultipliers[match[2]])
        : [null, null];

    const cpuPercent = Number.parseFloat(cpuText);
    const memoryMatch = memoryText && memoryText.match(/^([\d.]+)\s*(B|KiB|MiB|GiB)/i);

    const multipliers = {
        B: 1 / (1024 * 1024),
        KiB: 1 / 1024,
        MiB: 1,
        GiB: 1024
    };

    const memoryMB = memoryMatch
        ? Number(memoryMatch[1]) * multipliers[memoryMatch[2]]
        : null;

    const uptimeSeconds = Math.max(
        0,
        Math.floor((Date.now() - Date.parse(container.State.StartedAt)) / 1000)
    );

    return {
        botId,
        name: bot.name,
        status: "running",
        running: true,
        pid: container.State.Pid,
        cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : null,
        memoryMB: memoryMB === null ? null : Number(memoryMB.toFixed(2)),
        networkRxBytes: Number.isFinite(networkBytes[0]) ? networkBytes[0] : null,
        networkTxBytes: Number.isFinite(networkBytes[1]) ? networkBytes[1] : null,
        diskBytes: await measureBotStorage(botId),
        uptimeSeconds
    };
}

async function recoverStaleBots() {
    const botResult = await query(
        "SELECT id, status FROM bots WHERE status = 'running'"
    );
    const bots = botResult.rows;

    for (const bot of bots) {
        try {
            const container = await inspectContainer(bot.id);

            if (container && container.State.Running) {
                containers.set(bot.id, true);
                continue;
            }

            if (container) {
                await finalizeContainer(bot.id, container);
            } else {
                await updateStatus(bot.id, "crashed");
                await updateLatestDeployment(bot.id, "failed", {
                    finished: true,
                    error: "NEXHOST restarted and the Docker container was not found."
                });
            }
        } catch (error) {
            console.error(`[DOCKER RECOVERY] ${bot.id}:`, error.message);
        }
    }


    await resourceQuotaService.reconcileBotReservations();
}

async function stopAll() {
    const botResult = await query(
        "SELECT id, owner_id FROM bots WHERE status = 'running'"
    );
    const bots = botResult.rows;

    const results = await Promise.allSettled(
        bots.map(bot => stopBot(bot.id, bot.owner_id))
    );

    let stopped = 0;
    let failed = 0;

    for (const result of results) {
        if (result.status === "fulfilled") {
            stopped++;
        } else {
            failed++;
            console.error("[DOCKER SHUTDOWN]", result.reason);
        }
    }

    return { stopped, failed };
}


async function getTerminalAvailability() {
    try {
        await docker(["info", "--format", "{{.ServerVersion}}"], { timeout: 5000 });
    } catch {
        return {
            available: false,
            message: "The Docker daemon is unavailable. Start the Docker service on the NEXHOST host before opening an isolated terminal."
        };
    }

    return new Promise(resolve => {
        let settled = false;
        let timer = null;
        const finish = available => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(available
                ? { available: true, message: null }
                : {
                    available: false,
                    message: "The Linux util-linux script command is missing. Install util-linux on the NEXHOST host to provide the PTY required by Docker terminal sessions."
                });
        };

        let child;
        try {
            child = spawn("script", ["--version"], {
                windowsHide: true,
                stdio: "ignore"
            });
        } catch {
            finish(false);
            return;
        }

        child.once("error", () => finish(false));
        child.once("close", code => finish(code === 0));
        timer = setTimeout(() => {
            child.kill("SIGKILL");
            finish(false);
        }, 3000);
    });
}

async function openBotTerminalSession(botId, ownerId) {
    await getOwnedBot(botId, ownerId);
    const container = await inspectContainer(botId);
    if (!container || !container.State?.Running) {
        const error = new Error("Start this bot before opening its terminal.");
        error.code = "BOT_NOT_RUNNING";
        throw error;
    }
    const labels = container.Config?.Labels || {};
    if (labels["com.nexhost.managed"] !== "true" || labels["com.nexhost.bot-id"] !== botId) {
        throw new Error("Terminal access denied: container ownership could not be verified.");
    }

    // util-linux script allocates a real host PTY so docker exec -it sees a TTY.
    // The only interpolated value is a UUID validated by getOwnedBot/containerName.
    const command = `docker exec -it --user 10001:10001 --workdir /app --env TERM=xterm-256color ${containerName(botId)} /bin/sh`;
    const child = spawn("script", ["-q", "-f", "-c", command, "/dev/null"], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
    });
    return child;
}

module.exports = {
    startBot,
    stopBot,
    getBotStatus,
    getBotLogs,
    clearBotLogs,
    runBotTerminalCommand,
    getTerminalAvailability,
    openBotTerminalSession,
    getBotResourceUsage,
    recoverStaleBots,
    stopAll
};
