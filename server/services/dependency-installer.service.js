const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const TIMEOUT = 5 * 60 * 1000;

function findPython() {
    const candidates = [
        process.env.PYTHON,
        "python3",
        "python"
    ].filter(Boolean);

    for (const candidate of candidates) {
        const result = spawnSync(candidate, ["--version"], {
            encoding: "utf8",
            timeout: 10000,
            env: process.env
        });

        if (!result.error && result.status === 0) {
            return candidate;
        }
    }

    throw new Error(
        "Python dependencies were detected, but Python 3 is unavailable."
    );
}

function run(command, args, directory, label) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer;
        let outputSize = 0;

        const finish = (error, result) => {
            if (settled) return;

            settled = true;
            clearTimeout(timer);

            if (error) reject(error);
            else resolve(result);
        };

        const child = spawn(command, args, {
            cwd: directory,
            shell: false,
            windowsHide: true,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"]
        });

        const capture = chunk => {
            outputSize += chunk.length;
        };

        child.stdout.on("data", capture);
        child.stderr.on("data", capture);

        timer = setTimeout(() => {
            child.kill("SIGTERM");

            setTimeout(() => {
                if (child.exitCode === null) {
                    child.kill("SIGKILL");
                }
            }, 5000).unref();

            finish(new Error(`${label} timed out.`));
        }, TIMEOUT);

        child.once("error", () => {
            finish(new Error(`Could not start ${label}.`));
        });

        child.once("close", (code, signal) => {
            if (code === 0) {
                finish(null, {
                    command: label,
                    outputBytes: outputSize
                });
            } else {
                finish(new Error(
                    `${label} failed (${signal || code}).`
                ));
            }
        });
    });
}

async function installNodeDependencies(directory) {
    const packageFile = path.join(directory, "package.json");

    if (!fs.existsSync(packageFile)) {
        return {
            detected: false,
            installed: false
        };
    }

    const lockFile = path.join(directory, "package-lock.json");

    const useLock = fs.existsSync(lockFile);

    const args = useLock
        ? [
            "ci",
            "--omit=dev",
            "--no-audit",
            "--no-fund",
            "--ignore-scripts"
        ]
        : [
            "install",
            "--omit=dev",
            "--no-audit",
            "--no-fund",
            "--ignore-scripts"
        ];

    const result = await run(
        "npm",
        args,
        directory,
        useLock ? "npm ci" : "npm install"
    );

    return {
        detected: true,
        installed: true,
        ...result
    };
}

async function installPythonDependencies(directory) {
    const requirementsFile = path.join(
        directory,
        "requirements.txt"
    );

    if (!fs.existsSync(requirementsFile)) {
        return {
            detected: false,
            installed: false
        };
    }

    const systemPython = findPython();

    const venvDirectory = path.join(directory, ".venv");
    const venvPython = path.join(
        venvDirectory,
        "bin",
        "python"
    );

    if (!fs.existsSync(venvPython)) {
        await run(
            systemPython,
            [
                "-m",
                "venv",
                "--without-pip",
                venvDirectory
            ],
            directory,
            "Python virtual environment creation"
        );
    }

    if (!fs.existsSync(venvPython)) {
        throw new Error(
            "Python virtual environment was not created successfully."
        );
    }

    const result = await run(
        systemPython,
        [
            "-m",
            "pip",
            "--python",
            venvPython,
            "install",
            "-r",
            requirementsFile
        ],
        directory,
        "Python dependency installation"
    );

    return {
        detected: true,
        installed: true,
        environment: ".venv",
        python: venvPython,
        ...result
    };
}

async function installDependencies(directory) {
    if (!directory || typeof directory !== "string") {
        throw new Error("Invalid dependency installation directory.");
    }

    const absoluteDirectory = path.resolve(directory);

    const stat = await fs.promises.stat(absoluteDirectory)
        .catch(() => null);

    if (!stat || !stat.isDirectory()) {
        throw new Error("Bot directory does not exist.");
    }

    const node = await installNodeDependencies(absoluteDirectory);
    const python = await installPythonDependencies(absoluteDirectory);

    const installed = node.installed || python.installed;

    return {
        installed,
        node,
        python
    };
}

module.exports = {
    installDependencies
};
