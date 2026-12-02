const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");

const storage = require("../../storage/paths");
const STORAGE = storage.root;
const KEY_FILE = storage.encryptionKey;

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
        fs.writeFileSync(temporary, crypto.randomBytes(32), {
            flag: "wx",
            mode: 0o600
        });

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

    if (key.length !== 32) {
        throw new Error("NEXHOST configuration encryption key is invalid.");
    }

    return key;
}

function encrypt(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
    const ciphertext = Buffer.concat([
        cipher.update(value, "utf8"),
        cipher.final()
    ]);

    return {
        iv: iv.toString("hex"),
        authTag: cipher.getAuthTag().toString("hex"),
        ciphertext: ciphertext.toString("hex")
    };
}

function decrypt(record) {
    const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        encryptionKey(),
        Buffer.from(record.iv, "hex")
    );

    decipher.setAuthTag(Buffer.from(record.auth_tag, "hex"));

    return Buffer.concat([
        decipher.update(Buffer.from(record.ciphertext, "hex")),
        decipher.final()
    ]).toString("utf8");
}

function validateKey(key) {
    return typeof key === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key);
}

function validateValue(value) {
    return typeof value === "string" &&
        value.length <= 8192 &&
        !value.includes("\0");
}

async function getConfig(botId) {
    const botResult = await query(
        "SELECT startup_args FROM bots WHERE id = $1",
        [botId]
    );

    const bot = botResult.rows[0];

    if (!bot) throw new Error("Bot not found.");

    let startupArgs;

    try {
        startupArgs = JSON.parse(bot.startup_args || "[]");
    } catch {
        startupArgs = [];
    }

    const variables = await query(
        "SELECT name FROM bot_environment_variables WHERE bot_id = $1 ORDER BY name",
        [botId]
    );

    return {
        startupArgs,
        environmentVariableNames: variables.rows.map(row => row.name)
    };
}

async function updateStartupArgs(botId, args) {
    if (
        !Array.isArray(args) ||
        args.length > 32 ||
        args.some(value =>
            typeof value !== "string" ||
            value.length > 256 ||
            value.includes("\0")
        )
    ) {
        throw new Error("Startup arguments must be an array of at most 32 strings.");
    }

    await withTransaction(async client => {
        const result = await client.query(
            `UPDATE bots
             SET startup_args = $1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2 AND status = 'stopped'
             RETURNING id`,
            [JSON.stringify(args), botId]
        );

        if (result.rowCount) return;

        const bot = await client.query(
            "SELECT id FROM bots WHERE id = $1",
            [botId]
        );

        if (!bot.rows[0]) throw new Error("Bot not found.");
        throw new Error("Stop the bot before changing startup settings.");
    });

    return getConfig(botId);
}

function validateEnvironmentVariables(variables) {
    if (
        !variables ||
        typeof variables !== "object" ||
        Array.isArray(variables)
    ) {
        throw new Error("Environment variables must be an object.");
    }

    const entries = Object.entries(variables);

    if (entries.length > 64) {
        throw new Error("A maximum of 64 environment variables is allowed per request.");
    }

    for (const [name, value] of entries) {
        if (!validateKey(name) || !validateValue(value)) {
            throw new Error(`Invalid environment variable: ${name}`);
        }

        if (/^(PATH|HOME|TMPDIR|NODE_OPTIONS|NODE_ENV)$/i.test(name)) {
            throw new Error(`The environment variable ${name} is reserved.`);
        }
    }

    return entries;
}

async function setEnvironmentVariables(botId, variables) {
    const entries = validateEnvironmentVariables(variables);

    await withTransaction(async client => {
        const result = await client.query(
            "SELECT status FROM bots WHERE id = $1 FOR UPDATE",
            [botId]
        );

        const bot = result.rows[0];

        if (!bot) throw new Error("Bot not found.");
        if (bot.status !== "stopped") {
            throw new Error("Stop the bot before changing environment variables.");
        }

        for (const [name, value] of entries) {
            const encrypted = encrypt(value);

            await client.query(
                `INSERT INTO bot_environment_variables
                    (bot_id, name, iv, auth_tag, ciphertext)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (bot_id, name) DO UPDATE SET
                    iv = EXCLUDED.iv,
                    auth_tag = EXCLUDED.auth_tag,
                    ciphertext = EXCLUDED.ciphertext,
                    updated_at = CURRENT_TIMESTAMP`,
                [
                    botId,
                    name,
                    encrypted.iv,
                    encrypted.authTag,
                    encrypted.ciphertext
                ]
            );
        }
    });

    return getConfig(botId);
}

async function deleteEnvironmentVariable(botId, name) {
    if (!validateKey(name)) throw new Error("Invalid environment variable name.");

    await withTransaction(async client => {
        const result = await client.query(
            "SELECT status FROM bots WHERE id = $1 FOR UPDATE",
            [botId]
        );

        const bot = result.rows[0];

        if (!bot) throw new Error("Bot not found.");
        if (bot.status !== "stopped") {
            throw new Error("Stop the bot before changing environment variables.");
        }

        await client.query(
            "DELETE FROM bot_environment_variables WHERE bot_id = $1 AND name = $2",
            [botId, name]
        );
    });

    return getConfig(botId);
}

async function getRuntimeConfig(botId) {
    const botResult = await query(
        "SELECT startup_args FROM bots WHERE id = $1",
        [botId]
    );

    const bot = botResult.rows[0];

    if (!bot) throw new Error("Bot not found.");

    const rows = await query(
        `SELECT name, iv, auth_tag, ciphertext
         FROM bot_environment_variables
         WHERE bot_id = $1`,
        [botId]
    );

    const environment = {};

    for (const row of rows.rows) {
        environment[row.name] = decrypt(row);
    }

    return {
        startupArgs: JSON.parse(bot.startup_args || "[]"),
        environment
    };
}

function encryptSecret(value) {
    if (typeof value !== "string" || !value || value.length > 500) {
        throw new Error("Invalid secret value.");
    }
    const result = encrypt(value);
    return {
        iv: result.iv,
        auth_tag: result.authTag,
        ciphertext: result.ciphertext
    };
}

function decryptSecret(record) {
    return decrypt(record);
}

module.exports = {
    encryptSecret,
    decryptSecret,
    getConfig,
    updateStartupArgs,
    setEnvironmentVariables,
    deleteEnvironmentVariable,
    getRuntimeConfig
};
