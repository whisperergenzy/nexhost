const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const botConfigService = require("./bot-config.service");

const storage = require("../../storage/paths");
const BOTS_DIR = storage.bots;
const BUILD_LOGS_DIR = storage.logs;

const BUILD_TIMEOUT = 5 * 60 * 1000;
const DOCKER_TIMEOUT = 15000;
const OUTPUT_LIMIT = 8000;

const NODE_IMAGE_OVERRIDE = process.env.NEXHOST_NODE_BUILDER_IMAGE || "";
const PYTHON_IMAGE_OVERRIDE = process.env.NEXHOST_PYTHON_BUILDER_IMAGE || "";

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

async function installNodeDependencies(directory, onOutput, nodeVersion = "22") {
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

    const installCommand = "npm install --omit=dev --no-audit --no-fund --ignore-scripts";
    const command = installCommand;

    const result = await runBuilder(
        directory,
        validateImage(NODE_IMAGE_OVERRIDE || `node:${nodeVersion}-alpine`),
        command,
        "npm install",
        onOutput
    );

    return {
        detected: true,
        installed: true,
        ...result
    };
}

async function installPythonDependencies(directory, onOutput, pythonVersion = "3.12") {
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
        validateImage(PYTHON_IMAGE_OVERRIDE || `python:${pythonVersion}-alpine`),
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

function runLocalCommand(command, args, directory, label, onOutput) {
    return new Promise((resolve, reject) => {
        let output = "";
        let settled = false;
        const child = spawn(command, args, {
            cwd: directory,
            shell: false,
            windowsHide: true,
            env: { ...process.env, npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false" },
            stdio: ["ignore", "pipe", "pipe"]
        });
        const timer = setTimeout(() => {
            child.kill("SIGTERM");
            setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 2000).unref();
        }, BUILD_TIMEOUT);
        const capture = chunk => {
            const value = chunk.toString("utf8");
            output += value;
            if (output.length > OUTPUT_LIMIT) output = output.slice(-OUTPUT_LIMIT);
            if (typeof onOutput === "function") onOutput(value);
        };
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);
        child.once("error", error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const wrapped = new Error("Could not execute " + label + ": " + error.message);
            wrapped.code = error.code;
            reject(wrapped);
        });
        child.once("close", (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error(label + " failed (" + (signal || code) + "). " + output.trim().slice(-2000)));
                return;
            }
            resolve({ command: label, outputBytes: Buffer.byteLength(output) });
        });
    });
}

async function installLocalDependencies(directory, onOutput) {
    const packageFile = path.join(directory, "package.json");
    const requirementsFile = path.join(directory, "requirements.txt");
    const packageStat = await fs.promises.lstat(packageFile).catch(() => null);
    const requirementsStat = await fs.promises.lstat(requirementsFile).catch(() => null);
    let node = { detected: false, installed: false };
    let python = { detected: false, installed: false };

    if (packageStat) {
        if (!packageStat.isFile() || packageStat.isSymbolicLink()) throw new Error("Invalid package.json file.");
        onOutput("[NEXHOST] Installing Node.js dependencies with the local development runtime...\n");
        const result = await runLocalCommand("npm", [
            "install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"
        ], directory, "local npm install", onOutput);
        node = { detected: true, installed: true, ...result };
    }

    if (requirementsStat) {
        if (!requirementsStat.isFile() || requirementsStat.isSymbolicLink()) throw new Error("Invalid requirements.txt file.");
        onOutput("[NEXHOST] Installing Python dependencies in the local virtual environment...\n");
        await runLocalCommand("python3", ["-m", "venv", ".venv"], directory, "local Python virtual environment", onOutput);
        const result = await runLocalCommand(
            path.join(directory, ".venv", "bin", "python"),
            ["-m", "pip", "install", "--disable-pip-version-check", "--no-cache-dir", "-r", requirementsFile],
            directory,
            "local Python dependency installation",
            onOutput
        );
        python = { detected: true, installed: true, environment: ".venv", ...result };
    }

    return { installed: node.installed || python.installed, deferred: false, local: true, node, python };
}

async function runDependencyInstall(directory, onOutputCallback = null) {
    const absoluteDirectory = await validateBotDirectory(directory);
    const botId = path.basename(absoluteDirectory);
    await fs.promises.mkdir(BUILD_LOGS_DIR, { recursive: true, mode: 0o700 });
    const buildLog = path.join(BUILD_LOGS_DIR, `build-${botId}.log`);
    await fs.promises.writeFile(buildLog, `[NEXHOST] Dependency installation started for ${botId}\n`, { mode: 0o600 });
    const onOutput = chunk => {
        try {
            if (typeof onOutputCallback === "function") onOutputCallback(String(chunk || ""));
        } catch (callbackError) {
            console.error("[BUILD OUTPUT STREAM]", callbackError.message);
        }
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

    const runtimeDriver = (process.env.BOT_RUNTIME_DRIVER || (process.env.NODE_ENV === "production" ? "docker" : "local")).trim().toLowerCase();

    if (runtimeDriver === "local") {
        onOutput("[NEXHOST] Installing dependencies for the local development runtime. These packages will run under the NEXHOST OS account.\\n");
        return await installLocalDependencies(absoluteDirectory, onOutput);
    }

    if (runtimeDriver === "disabled") {
        const nodeDetected = await fs.promises.lstat(path.join(absoluteDirectory, "package.json"))
            .then(stat => stat.isFile() && !stat.isSymbolicLink()).catch(() => false);
        const pythonDetected = await fs.promises.lstat(path.join(absoluteDirectory, "requirements.txt"))
            .then(stat => stat.isFile() && !stat.isSymbolicLink()).catch(() => false);
        onOutput("[NEXHOST] Dependency installation deferred: isolated Docker builders are disabled in this development environment.\n");
        return {
            installed: false,
            deferred: true,
            reason: "Application dependency installation requires the isolated Docker builder, which is disabled in local development.",
            node: { detected: nodeDetected, installed: false },
            python: { detected: pythonDetected, installed: false }
        };
    }

    let node;
    let python;
    try {
        onOutput("[NEXHOST] Detecting application dependencies...\n");
        const runtimeConfig = await botConfigService.getRuntimeConfig(botId);
        node = await installNodeDependencies(absoluteDirectory, onOutput, runtimeConfig.nodeVersion);
        python = await installPythonDependencies(absoluteDirectory, onOutput, runtimeConfig.pythonVersion);
        onOutput("[NEXHOST] Dependency installation checks completed.\n");
    } catch (error) {
        if (error.code !== "ENOENT") {
            onOutput("[NEXHOST] Dependency installation failed: " + error.message + "\n");
            throw error;
        }

        if ((process.env.BOT_RUNTIME_DRIVER || "").trim().toLowerCase() === "local") {
            try {
                onOutput("[NEXHOST] Docker is unavailable; using the explicitly configured local development runtime.\n");
                return await installLocalDependencies(absoluteDirectory, onOutput);
            } catch (localError) {
                onOutput("[NEXHOST] Local dependency installation failed: " + localError.message + "\n");
                throw localError;
            }
        }

        onOutput("[NEXHOST] Dependency installation deferred: " + error.message + "\n");
        const nodeDetected = await fs.promises.lstat(path.join(absoluteDirectory, "package.json"))
            .then(stat => stat.isFile() && !stat.isSymbolicLink()).catch(() => false);
        const pythonDetected = await fs.promises.lstat(path.join(absoluteDirectory, "requirements.txt"))
            .then(stat => stat.isFile() && !stat.isSymbolicLink()).catch(() => false);

        if (nodeDetected || pythonDetected) {
            throw new Error("Docker is unavailable, so dependencies were not installed. Configure the Docker runtime before starting this application.");
        }

        return {
            installed: false,
            deferred: false,
            reason: "No supported dependency manifest was found.",
            node: { detected: false, installed: false },
            python: { detected: false, installed: false }
        };
    }

    return {
        installed: node.installed || python.installed,
        deferred: false,
        node,
        python
    };
}

// Dependency installs are slow (an isolated builder container for npm, a
// rebuilt virtualenv for pip). Starting or restarting an application whose
// manifests have not changed must not pay that cost again, so a fingerprint of
// the manifests is remembered after each successful install and the install is
// skipped while the fingerprint matches and the installed artefacts still exist.
const DEPENDENCY_STATE_DIR = path.join(storage.root, "dependency-state");

function currentRuntimeDriver() {
    return (process.env.BOT_RUNTIME_DRIVER || (process.env.NODE_ENV === "production" ? "docker" : "local")).trim().toLowerCase();
}

async function readManifest(file) {
    const stat = await fs.promises.lstat(file).catch(() => null);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
    return fs.promises.readFile(file);
}

async function directoryExists(directory) {
    const stat = await fs.promises.lstat(directory).catch(() => null);
    return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
}

async function dependencyFingerprint(absoluteDirectory, botId) {
    const packageJson = await readManifest(path.join(absoluteDirectory, "package.json"));
    const packageLock = await readManifest(path.join(absoluteDirectory, "package-lock.json"));
    const requirements = await readManifest(path.join(absoluteDirectory, "requirements.txt"));
    if (!packageJson && !requirements) return null;

    let runtimeConfig = {};
    try { runtimeConfig = await botConfigService.getRuntimeConfig(botId) || {}; } catch { /* default versions */ }

    const hash = crypto.createHash("sha256");
    const part = (name, value) => hash.update(name + "\0" + (value ? crypto.createHash("sha256").update(value).digest("hex") : "-") + "\0");
    part("package.json", packageJson);
    part("package-lock.json", packageLock);
    part("requirements.txt", requirements);
    hash.update(["driver", currentRuntimeDriver(), "node", runtimeConfig.nodeVersion || "", "python", runtimeConfig.pythonVersion || ""].join("\0"));
    // `npm install` creates no node_modules folder for an app without runtime
    // dependencies, so only expect the folder when some are declared.
    let declaresDependencies = Boolean(packageJson);
    if (packageJson) {
        try {
            const manifest = JSON.parse(packageJson.toString("utf8"));
            declaresDependencies = Object.keys(manifest.dependencies || {}).length +
                Object.keys(manifest.optionalDependencies || {}).length > 0;
        } catch { /* an unreadable manifest is left to the installer to report */ }
    }
    return {
        value: hash.digest("hex"),
        detectedNode: Boolean(packageJson),
        needsNodeModules: declaresDependencies,
        needsVenv: Boolean(requirements)
    };
}

function dependencyStateFile(botId) {
    return path.join(DEPENDENCY_STATE_DIR, botId + ".json");
}

async function dependenciesUpToDate(absoluteDirectory, botId, fingerprint) {
    try {
        const saved = JSON.parse(await fs.promises.readFile(dependencyStateFile(botId), "utf8"));
        if (!saved || saved.fingerprint !== fingerprint.value) return false;
    } catch {
        return false;
    }
    if (fingerprint.needsNodeModules && !(await directoryExists(path.join(absoluteDirectory, "node_modules")))) return false;
    if (fingerprint.needsVenv && !(await directoryExists(path.join(absoluteDirectory, ".venv")))) return false;
    return true;
}

async function rememberDependencies(botId, fingerprint) {
    try {
        await fs.promises.mkdir(DEPENDENCY_STATE_DIR, { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(
            dependencyStateFile(botId),
            JSON.stringify({ fingerprint: fingerprint.value, installedAt: new Date().toISOString() }),
            { mode: 0o600 }
        );
    } catch (error) {
        console.error("[DEPENDENCY STATE]", error.message);
    }
}

async function installDependenciesNow(directory, onOutputCallback = null, options = {}) {
    const absoluteDirectory = await validateBotDirectory(directory);
    const botId = path.basename(absoluteDirectory);
    const driver = currentRuntimeDriver();
    // The disabled driver never installs anything, so there is nothing to cache.
    const cacheable = driver !== "disabled" && !options.force;
    const fingerprint = cacheable ? await dependencyFingerprint(absoluteDirectory, botId) : null;

    if (fingerprint && await dependenciesUpToDate(absoluteDirectory, botId, fingerprint)) {
        if (typeof onOutputCallback === "function") {
            try { onOutputCallback("[NEXHOST] Dependencies are already up to date; skipping installation.\n"); } catch { /* output is best effort */ }
        }
        return {
            installed: false,
            upToDate: true,
            deferred: false,
            node: { detected: fingerprint.detectedNode, installed: false },
            python: { detected: fingerprint.needsVenv, installed: false }
        };
    }

    const result = await runDependencyInstall(directory, onOutputCallback);
    if (fingerprint && result && result.installed && !result.deferred) {
        // npm writes package-lock.json during the install, so remember the
        // manifests as they are now, not as they were before it ran.
        const installedFingerprint = await dependencyFingerprint(absoluteDirectory, botId);
        if (installedFingerprint) await rememberDependencies(botId, installedFingerprint);
    }
    return result;
}

const workloadScheduler = require("./workload-scheduler.service");

function installDependencies(directory, onOutputCallback = null, options = {}) {
    // Waiting for a worker is bounded, so a start never waits behind a stuck install forever.
    const waitOptions = { maxWaitMs: 5 * 60 * 1000 };
    return workloadScheduler.run("install", () =>
        workloadScheduler.run("build", () =>
            installDependenciesNow(directory, onOutputCallback, options),
        waitOptions),
    waitOptions);
}

module.exports = {
    installDependencies
};
