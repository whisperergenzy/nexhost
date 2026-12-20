const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const storage = require("../../storage/paths");

const STORAGE = storage.root;
const KEY_FILE = storage.encryptionKey;
const RESERVED_ENV_NAMES = /^(PATH|HOME|TMPDIR|NODE_OPTIONS|NODE_ENV|PWD|SHELL)$/i;

function encryptionKey() {
    const configuredKey = process.env.NEXHOST_CONFIG_ENCRYPTION_KEY;
    if (configuredKey) {
        const key = Buffer.from(configuredKey, "base64");
        if (key.length !== 32 || key.toString("base64") !== configuredKey.trim()) {
            throw new Error("NEXHOST_CONFIG_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
        }
        return key;
    }

    fs.mkdirSync(STORAGE, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(KEY_FILE)) {
        const temporary = KEY_FILE + "." + crypto.randomUUID() + ".tmp";
        fs.writeFileSync(temporary, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
        try {
            fs.renameSync(temporary, KEY_FILE);
        } catch (error) {
            try { fs.unlinkSync(temporary); } catch {}
            if (!fs.existsSync(KEY_FILE)) throw error;
        }
    }

    const stat = fs.lstatSync(KEY_FILE);
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("Invalid NEXHOST configuration encryption key.");
    }
    fs.chmodSync(KEY_FILE, 0o600);
    const key = fs.readFileSync(KEY_FILE);
    if (key.length !== 32) throw new Error("NEXHOST configuration encryption key is invalid.");
    return key;
}

function encrypt(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
        iv: iv.toString("hex"),
        authTag: cipher.getAuthTag().toString("hex"),
        ciphertext: ciphertext.toString("hex")
    };
}

function decrypt(record) {
    const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(record.iv, "hex"));
    decipher.setAuthTag(Buffer.from(record.auth_tag, "hex"));
    return Buffer.concat([
        decipher.update(Buffer.from(record.ciphertext, "hex")),
        decipher.final()
    ]).toString("utf8");
}

function validateKey(key) {
    return typeof key === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key);
}

function validateValue(value) {
    return typeof value === "string" && value.length <= 8192 && !value.includes("\0");
}

function validateStartupArgs(args) {
    if (!Array.isArray(args) || args.length > 64 || args.some(value =>
        typeof value !== "string" || value.length > 1024 || value.includes("\0")
    )) {
        throw new Error("Startup arguments must contain at most 64 entries, each no longer than 1,024 characters.");
    }
    return args;
}

function validateRuntimeSettings(runtime, entryFile, nodeVersion, pythonVersion) {
    if (!["node", "python"].includes(runtime)) throw new Error("Choose Node.js or Python runtime.");
    const extension = runtime === "python" ? /\.py$/i : /\.(?:js|cjs|mjs)$/i;
    if (typeof entryFile !== "string" || entryFile.length > 255 ||
        !entryFile.trim() || entryFile.includes("\\") || entryFile.includes("\0") ||
        path.posix.isAbsolute(entryFile) ||
        entryFile.split("/").some(part => !part || part === "." || part === "..") ||
        !extension.test(entryFile)) {
        throw new Error(runtime === "python"
            ? "Python startup file must be a .py file path inside the server directory."
            : "Node.js startup file must be a .js, .cjs or .mjs file path inside the server directory.");
    }
    if (!["18", "20", "22", "24"].includes(nodeVersion)) {
        throw new Error("Choose Node.js 18, 20, 22 or 24.");
    }
    if (!["3.10", "3.11", "3.12", "3.13"].includes(pythonVersion)) {
        throw new Error("Choose Python 3.10, 3.11, 3.12 or 3.13.");
    }
}

async function recordHistory(client, botId, actorId, changeType, summary) {
    await client.query(
        `INSERT INTO bot_configuration_history (bot_id, actor_id, change_type, summary)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [botId, actorId || null, changeType, JSON.stringify(summary)]
    );
}

async function getConfig(botId) {
    const botResult = await query(
        `SELECT runtime, entry_file, startup_args, node_version, python_version,
                config_revision, applied_config_revision, status
         FROM bots WHERE id = $1`,
        [botId]
    );
    const bot = botResult.rows[0];
    if (!bot) throw new Error("Bot not found.");

    let startupArgs = [];
    try { startupArgs = JSON.parse(bot.startup_args || "[]"); } catch {}

    const [variables, history] = await Promise.all([
        query("SELECT name FROM bot_environment_variables WHERE bot_id = $1 ORDER BY name", [botId]),
        query(
            `SELECT id, change_type, summary, created_at
             FROM bot_configuration_history
             WHERE bot_id = $1 ORDER BY created_at DESC, id DESC LIMIT 30`,
            [botId]
        )
    ]);

    return {
        runtime: bot.runtime,
        entryFile: bot.entry_file,
        startupArgs,
        nodeVersion: bot.node_version || "22",
        pythonVersion: bot.python_version || "3.12",
        configRevision: Number(bot.config_revision || 0),
        appliedConfigRevision: Number(bot.applied_config_revision || 0),
        restartRequired: Number(bot.config_revision || 0) > Number(bot.applied_config_revision || 0),
        isRunning: bot.status === "running",
        environmentVariableNames: variables.rows.map(row => row.name),
        history: history.rows.map(row => ({
            id: row.id,
            changeType: row.change_type,
            summary: row.summary,
            createdAt: row.created_at
        }))
    };
}

async function updateRuntimeSettings(botId, actorId, settings) {
    const {
        runtime,
        entryFile,
        nodeVersion = "22",
        pythonVersion = "3.12",
        startupArgs
    } = settings || {};
    validateRuntimeSettings(runtime, entryFile, nodeVersion, pythonVersion);
    if (startupArgs !== undefined) validateStartupArgs(startupArgs);

    await withTransaction(async client => {
        const result = await client.query(
            "SELECT runtime, entry_file, node_version, python_version, startup_args FROM bots WHERE id = $1 FOR UPDATE",
            [botId]
        );
        const current = result.rows[0];
        if (!current) throw new Error("Bot not found.");

        const changed = [];
        if (current.runtime !== runtime) changed.push("runtime");
        if (current.entry_file !== entryFile) changed.push("entryFile");
        if (String(current.node_version || "22") !== nodeVersion) changed.push("nodeVersion");
        if (String(current.python_version || "3.12") !== pythonVersion) changed.push("pythonVersion");
        const previousArgs = JSON.parse(current.startup_args || "[]");
        const nextArgs = startupArgs === undefined ? previousArgs : startupArgs;
        const argsChanged = JSON.stringify(previousArgs) !== JSON.stringify(nextArgs);

        if (!changed.length && !argsChanged) return;

        await client.query(
            `UPDATE bots
             SET runtime = $1, entry_file = $2, node_version = $3, python_version = $4,
                 startup_args = $5, config_revision = config_revision + 1,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $6`,
            [runtime, entryFile, nodeVersion, pythonVersion, JSON.stringify(nextArgs), botId]
        );
        if (changed.length) {
            await recordHistory(client, botId, actorId, "runtime", {
                changed,
                runtime,
                entryFile,
                nodeVersion,
                pythonVersion
            });
        }
        if (argsChanged) {
            await recordHistory(client, botId, actorId, "startup_arguments", {
                argumentCount: startupArgs.length
            });
        }
    });
    return getConfig(botId);
}

async function updateStartupArgs(botId, args, actorId) {
    validateStartupArgs(args);
    await withTransaction(async client => {
        const result = await client.query(
            "UPDATE bots SET startup_args = $1, config_revision = config_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id",
            [JSON.stringify(args), botId]
        );
        if (!result.rowCount) throw new Error("Bot not found.");
        await recordHistory(client, botId, actorId, "startup_arguments", {
            argumentCount: args.length
        });
    });
    return getConfig(botId);
}

function validateEnvironmentVariables(variables) {
    if (!variables || typeof variables !== "object" || Array.isArray(variables)) {
        throw new Error("Environment variables must be an object.");
    }
    const entries = Object.entries(variables);
    if (entries.length > 64) throw new Error("A maximum of 64 environment variables is allowed per request.");
    for (const [name, value] of entries) {
        if (!validateKey(name) || !validateValue(value) || RESERVED_ENV_NAMES.test(name)) {
            throw new Error(`Invalid or reserved environment variable: ${name}`);
        }
    }
    return entries;
}

async function setEnvironmentVariables(botId, variables, actorId) {
    const entries = validateEnvironmentVariables(variables);
    await withTransaction(async client => {
        const bot = await client.query("SELECT id FROM bots WHERE id = $1 FOR UPDATE", [botId]);
        if (!bot.rowCount) throw new Error("Bot not found.");
        const existing = await client.query(
            "SELECT name FROM bot_environment_variables WHERE bot_id = $1",
            [botId]
        );
        const resultingNames = new Set(existing.rows.map(row => row.name));
        for (const [name] of entries) resultingNames.add(name);
        if (resultingNames.size > 64) {
            throw new Error("A maximum of 64 environment variables can be saved per application.");
        }

        for (const [name, value] of entries) {
            const encrypted = encrypt(value);
            await client.query(
                `INSERT INTO bot_environment_variables (bot_id, name, iv, auth_tag, ciphertext)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (bot_id, name) DO UPDATE SET
                    iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag,
                    ciphertext = EXCLUDED.ciphertext, updated_at = CURRENT_TIMESTAMP`,
                [botId, name, encrypted.iv, encrypted.authTag, encrypted.ciphertext]
            );
        }
        await client.query(
            "UPDATE bots SET config_revision = config_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            [botId]
        );
        await recordHistory(client, botId, actorId, "environment_variables", {
            changedNames: entries.map(([name]) => name),
            action: "saved"
        });
    });
    return getConfig(botId);
}

async function deleteEnvironmentVariable(botId, name, actorId) {
    if (!validateKey(name) || RESERVED_ENV_NAMES.test(name)) throw new Error("Invalid environment variable name.");
    await withTransaction(async client => {
        const bot = await client.query("SELECT id FROM bots WHERE id = $1 FOR UPDATE", [botId]);
        if (!bot.rowCount) throw new Error("Bot not found.");
        const deleted = await client.query(
            "DELETE FROM bot_environment_variables WHERE bot_id = $1 AND name = $2 RETURNING name",
            [botId, name]
        );
        if (!deleted.rowCount) throw new Error("Environment variable not found.");
        await client.query(
            "UPDATE bots SET config_revision = config_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            [botId]
        );
        await recordHistory(client, botId, actorId, "environment_variable_deleted", {
            changedNames: [name],
            action: "deleted"
        });
    });
    return getConfig(botId);
}

async function getRuntimeConfig(botId) {
    const botResult = await query(
        "SELECT startup_args, runtime, entry_file, node_version, python_version, config_revision FROM bots WHERE id = $1",
        [botId]
    );
    const bot = botResult.rows[0];
    if (!bot) throw new Error("Bot not found.");

    const rows = await query(
        "SELECT name, iv, auth_tag, ciphertext FROM bot_environment_variables WHERE bot_id = $1",
        [botId]
    );
    const environment = {};
    for (const row of rows.rows) environment[row.name] = decrypt(row);

    return {
        startupArgs: JSON.parse(bot.startup_args || "[]"),
        environment,
        runtime: bot.runtime,
        entryFile: bot.entry_file,
        nodeVersion: bot.node_version || "22",
        pythonVersion: bot.python_version || "3.12",
        configRevision: Number(bot.config_revision || 0)
    };
}

async function markConfigApplied(botId, revision) {
    await query(
        `UPDATE bots SET applied_config_revision = GREATEST(applied_config_revision, $1),
         updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [Number(revision) || 0, botId]
    );
}

function encryptSecret(value) {
    if (typeof value !== "string" || !value || value.length > 500) throw new Error("Invalid secret value.");
    const result = encrypt(value);
    return { iv: result.iv, auth_tag: result.authTag, ciphertext: result.ciphertext };
}

function decryptSecret(record) {
    return decrypt(record);
}

module.exports = {
    encryptSecret,
    decryptSecret,
    getConfig,
    updateRuntimeSettings,
    updateStartupArgs,
    setEnvironmentVariables,
    deleteEnvironmentVariable,
    getRuntimeConfig,
    markConfigApplied
};
