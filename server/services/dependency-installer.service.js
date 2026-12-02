const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const storage = require("../../storage/paths");
const BOTS_DIR = storage.bots;
const BUILD_LOGS_DIR = storage.logs;

const BUILD_TIMEOUT = 5 * 60 * 1000;
const DOCKER_TIMEOUT = 15000;
const OUTPUT_LIMIT = 8000;

const NODE_IMAGE =
    process.env.NEXHOST_NODE_BUILDER_IMAGE || "node:22-alpine";

const PYTHON_IMAGE =
    process.env.NEXHOST_PYTHON_BUILDER_IMAGE || "python:3.12-alpine";

function validateImage(image) {
    if (
        typeof image !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,200}$/.test(image)
    ) {
        throw new Error("Invalid builder image configuration.");
    }

    return image;
}

function getBuilderIdentity() {
    if (
        typeof process.getuid !== "function" ||
        typeof process.getgid !== "function"
    ) {
        throw new Error("Builder requires a Linux service account.");
    }

    const uid = process.getuid();
    const gid = process.getgid();

    if (
        !Number.isSafeInteger(uid) ||
        !Number.isSafeInteger(gid) ||
        uid <= 0 ||
        gid <= 0
    ) {
        throw new Error("Builder must run as a non-root service account.");
    }

    return `${uid}:${gid}`;
}

async function validateBotDirectory(directory) {
    if (!directory || typeof directory !== "string") {
        throw new Error("Invalid dependency installation directory.");
    }

    const rootStat = await fs.promises.lstat(BOTS_DIR).catch(() => null);

    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new Error("Bot storage directory is unavailable or unsafe.");
    }

    const root = await fs.promises.realpath(BOTS_DIR);
    const absolute = path.resolve(directory);

    if (path.dirname(absolute) !== root) {
        throw new Error("Dependency installation is restricted to bot storage.");
    }

    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(path.basename(absolute))) {
        throw new Error("Invalid bot storage directory name.");
    }

    const stat = await fs.promises.lstat(absolute).catch(() => null);

    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error("Bot directory is unavailable or unsafe.");
    }

    const realDirectory = await fs.promises.realpath(absolute);

    if (realDirectory !== absolute) {
        throw new Error("Bot directory resolves outside its assigned path.");
    }

    return realDirectory;
}

function runDocker(args, label, timeout = BUILD_TIMEOUT, onOutput = null) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let output = "";
        let timer;
        let killTimer;

        const child = spawn("docker", args, {
            shell: false,
            windowsHide: true,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"]
        });

        function capture(chunk) {
            const text = chunk.toString("utf8");
            output += text;
            if (typeof onOutput === "function") onOutput(text);

            if (output.length > OUTPUT_LIMIT) {
                output = output.slice(-OUTPUT_LIMIT);
            }
        }

        function finish(error) {
            if (settled) return;

            settled = true;
            clearTimeout(timer);
            clearTimeout(killTimer);

            if (error) {
                reject(error);
            } else {
                resolve({
                    command: label,
                    outputBytes: Buffer.byteLength(output)
                });
            }
        }

        child.stdout.on("data", capture);
        child.stderr.on("data", capture);

        child.once("error", error => {
            const wrapped = new Error(
                `Could not execute Docker for ${label}: ${error.message}`
            );
            wrapped.code = error.code;
            finish(wrapped);
        });

        child.once("close", (code, signal) => {
            if (timedOut) {
                finish(new Error(`${label} timed out.`));
                return;
            }

            if (code !== 0) {
                const detail = output.trim().slice(-2000);

                finish(new Error(
                    `${label} failed (${signal || code}).` +
                    (detail ? ` ${detail}` : "")
                ));
                return;
            }

            finish(null);
        });

        timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");

            killTimer = setTimeout(() => {
                if (child.exitCode === null) {
                    child.kill("SIGKILL");
                }
            }, 2000);

            killTimer.unref();
        }, timeout);
    });
}

async function cleanupBuilder(container, network) {
    if (container) {
        await runDocker(
            ["rm", "-f", container],
            "Builder container cleanup",
            DOCKER_TIMEOUT
        ).catch(error => {
            console.error("[BUILDER CLEANUP]", error.message);
        });
    }

    if (network) {
        await runDocker(
            ["network", "rm", network],
            "Builder network cleanup",
            DOCKER_TIMEOUT
        ).catch(error => {
            console.error("[BUILDER NETWORK CLEANUP]", error.message);
        });
    }
}

async function runBuilder(directory, image, command, label, onOutput = null) {
    const identity = getBuilderIdentity();
    const id = crypto.randomUUID();

    const container = `nexhost-build-${id}`;
    const network = `nexhost-build-net-${id}`;
    const botId = path.basename(directory);

    let dockerUnavailable = false;

    try {
        await runDocker([
            "network",
            "create",
            "--driver", "bridge",
            "--opt", "com.docker.network.bridge.enable_icc=false",
            "--label", "com.nexhost.managed=true",
            "--label", "com.nexhost.role=builder",
            "--label", `com.nexhost.bot-id=${botId}`,
            network
        ], "Builder network creation", DOCKER_TIMEOUT);

        const args = [
            "run",
            "--pull=missing",
            "--name", container,
            "--label", "com.nexhost.managed=true",
            "--label", "com.nexhost.role=builder",
            "--label", `com.nexhost.bot-id=${botId}`,
            "--network", network,
            "--user", identity,
            "--memory", "512m",
            "--memory-swap", "512m",
            "--cpus", "1",
            "--pids-limit", "128",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m,mode=1777",
            "--mount", `type=bind,source=${directory},target=/app`,
            "--workdir", "/app",
            "--env", "HOME=/tmp",
            "--env", "TMPDIR=/tmp",
            "--env", "npm_config_cache=/tmp/npm-cache",
            "--env", "PIP_CACHE_DIR=/tmp/pip-cache",
            "--entrypoint", "sh",
            image,
            "-c",
            command
        ];

        return await runDocker(args, label, BUILD_TIMEOUT, onOutput);

    } catch (error) {
        dockerUnavailable = error.code === "ENOENT";
        throw error;
    } finally {
        if (!dockerUnavailable) {
            await cleanupBuilder(container, network);
        }
    }
}

async function installNodeDependencies(directory, onOutput) {
    const packageFile = path.join(directory, "package.json");

    const packageStat = await fs.promises.lstat(packageFile)
        .catch(() => null);

    if (!packageStat) {
        return {
            detected: false,
            installed: false
        };
    }

    if (!packageStat.isFile() || packageStat.isSymbolicLink()) {
        throw new Error("Invalid package.json file.");
    }

    const lockFile = path.join(directory, "package-lock.json");

    const lockStat = await fs.promises.lstat(lockFile)
        .catch(() => null);

    if (lockStat && (!lockStat.isFile() || lockStat.isSymbolicLink())) {
        throw new Error("Invalid package-lock.json file.");
    }

    const installCommand = lockStat
        ? "npm ci --omit=dev --no-audit --no-fund --ignore-scripts"
        : "npm install --omit=dev --no-audit --no-fund --ignore-scripts";

    const command =
        "rm -rf /app/node_modules && " + installCommand;

    const result = await runBuilder(
        directory,
        validateImage(NODE_IMAGE),
        command,
        lockStat ? "npm ci" : "npm install",
        onOutput
    );

    return {
        detected: true,
        installed: true,
        ...result
    };
}

async function installPythonDependencies(directory, onOutput) {
    const requirementsFile = path.join(directory, "requirements.txt");

    const requirementsStat = await fs.promises.lstat(requirementsFile)
        .catch(() => null);

    if (!requirementsStat) {
        return {
            detected: false,
            installed: false
        };
    }

    if (
        !requirementsStat.isFile() ||
        requirementsStat.isSymbolicLink()
    ) {
        throw new Error("Invalid requirements.txt file.");
    }

    const command = [
        "rm -rf /app/.venv",
        "python -m venv /app/.venv",
        "/app/.venv/bin/python -m pip install",
        "--disable-pip-version-check",
        "--no-cache-dir",
        "-r /app/requirements.txt"
    ].join(" && ");

    const result = await runBuilder(
        directory,
        validateImage(PYTHON_IMAGE),
        command,
        "Python dependency installation",
        onOutput
    );

    return {
        detected: true,
        installed: true,
        environment: ".venv",
        ...result
    };
}

async function installDependencies(directory) {
    const absoluteDirectory = await validateBotDirectory(directory);
    const botId = path.basename(absoluteDirectory);
    await fs.promises.mkdir(BUILD_LOGS_DIR, { recursive: true, mode: 0o700 });
    const buildLog = path.join(BUILD_LOGS_DIR, `build-${botId}.log`);
    await fs.promises.writeFile(buildLog, `[NEXHOST] Dependency installation started for ${botId}\n`, { mode: 0o600 });
    const onOutput = chunk => {
        try {
            fs.appendFileSync(buildLog, chunk);
            const stat = fs.statSync(buildLog);
            if (stat.size > 512 * 1024) {
                const tail = fs.readFileSync(buildLog, "utf8").slice(-384 * 1024);
                fs.writeFileSync(buildLog, tail);
            }
        } catch (error) {
            console.error("[BUILD LOG]", error.message);
        }
    };

    let node;
    let python;

    try {
        onOutput("[NEXHOST] Detecting application dependencies...\n");
        node = await installNodeDependencies(absoluteDirectory, onOutput);
        python = await installPythonDependencies(absoluteDirectory, onOutput);
        onOutput("[NEXHOST] Dependency installation checks completed.\n");
    } catch (error) {
        if (error.code !== "ENOENT") {
            onOutput(`[NEXHOST] Dependency installation failed: ${error.message}\n`);
            throw error;
        }

        onOutput(`[NEXHOST] Dependency installation deferred: ${error.message}\n`);
        const nodeDetected = await fs.promises
            .lstat(path.join(absoluteDirectory, "package.json"))
            .then(stat => stat.isFile() && !stat.isSymbolicLink())
            .catch(() => false);

        const pythonDetected = await fs.promises
            .lstat(path.join(absoluteDirectory, "requirements.txt"))
            .then(stat => stat.isFile() && !stat.isSymbolicLink())
            .catch(() => false);

        return {
            installed: false,
            deferred: true,
            reason: "Docker is unavailable. Dependencies were not installed; retry on a Linux host with Docker.",
            node: {
                detected: nodeDetected,
                installed: false,
                deferred: nodeDetected
            },
            python: {
                detected: pythonDetected,
                installed: false,
                deferred: pythonDetected
            }
        };
    }

    return {
        installed: node.installed || python.installed,
        deferred: false,
        node,
        python
    };
}

module.exports = {
    installDependencies
};
