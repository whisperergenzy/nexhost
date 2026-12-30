const fs = require("node:fs/promises");
const path = require("node:path");
const storage = require("../../storage/paths");
const { query } = require("../../database/postgres");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function inspectTarget(target, expectedType, failures, description) {
    let stat;

    try {
        stat = await fs.lstat(target);
    } catch (error) {
        if (error.code === "ENOENT") return;
        failures.push(`${description}: unable to inspect (${error.message})`);
        return;
    }

    if (stat.isSymbolicLink()) {
        failures.push(`${description}: unexpected symbolic link remains`);
        return;
    }

    if (expectedType === "directory" && !stat.isDirectory()) {
        failures.push(`${description}: expected directory remains as another file type`);
        return;
    }

    if (expectedType === "file" && !stat.isFile()) {
        failures.push(`${description}: expected file remains as another file type`);
        return;
    }

    try {
        if (await fs.realpath(target) !== target) {
            failures.push(`${description}: storage path validation failed`);
        } else {
            failures.push(`${description}: resource still exists`);
        }
    } catch (error) {
        failures.push(`${description}: unable to verify path (${error.message})`);
    }
}

async function inspectQuarantine(botIds, failures) {
    if (!botIds.length) return;

    let stat;

    try {
        stat = await fs.lstat(storage.quarantine);
    } catch (error) {
        if (error.code === "ENOENT") return;
        failures.push(`Deletion quarantine: unable to inspect (${error.message})`);
        return;
    }

    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        failures.push("Deletion quarantine: unsafe storage directory");
        return;
    }

    let entries;

    try {
        entries = await fs.readdir(storage.quarantine);
    } catch (error) {
        failures.push(`Deletion quarantine: unable to list (${error.message})`);
        return;
    }

    for (const botId of botIds) {
        const leftover = entries.filter(name => name.startsWith(`${botId}-`));
        for (const name of leftover) {
            failures.push(`Bot ${botId}: quarantine data remains (${name})`);
        }
    }
}

async function auditAccountDeletion({
    userId,
    botIds = [],
    sourceArchives = [],
    database = { query }
}) {
    if (typeof userId !== "string" || !userId) {
        throw new TypeError("A valid account ID is required for deletion audit.");
    }

    if (!Array.isArray(botIds) || !Array.isArray(sourceArchives)) {
        throw new TypeError("Bot IDs and source archive paths must be arrays.");
    }

    for (const botId of botIds) {
        if (typeof botId !== "string" || !UUID.test(botId)) {
            throw new Error("Deletion audit received an invalid bot ID.");
        }
    }

    const failures = [];

    // Verify that database resources owned by this account are gone.
    const [botsResult, serversResult] = await Promise.all([
        database.query(
            "SELECT id FROM bots WHERE owner_id = $1",
            [userId]
        ),
        database.query(
            "SELECT id FROM servers WHERE owner_id = $1",
            [userId]
        )
    ]);

    for (const bot of botsResult.rows) {
        failures.push(`Bot database record remains: ${bot.id}`);
    }

    for (const server of serversResult.rows) {
        failures.push(`Server database record remains: ${server.id}`);
    }

    // Verify the exact bot resources captured before deletion.
    for (const botId of botIds) {
        await inspectTarget(
            path.join(storage.bots, botId),
            "directory",
            failures,
            `Bot ${botId} files`
        );

        await inspectTarget(
            path.join(storage.snapshots, botId),
            "directory",
            failures,
            `Bot ${botId} snapshots`
        );

        for (const suffix of [".log", ".log.1"]) {
            await inspectTarget(
                path.join(storage.logs, botId + suffix),
                "file",
                failures,
                `Bot ${botId} runtime log${suffix}`
            );
        }

        await inspectTarget(
            path.join(storage.root, "dependency-state", botId + ".json"),
            "file",
            failures,
            `Bot ${botId} dependency state`
        );
    }

    await inspectQuarantine(botIds, failures);

    // Verify the exact server source archives captured before deletion.
    const sourceDirectory = path.resolve(storage.root, "server-sources");

    for (const archivePath of sourceArchives) {
        if (typeof archivePath !== "string") {
            failures.push("A server source archive path is invalid.");
            continue;
        }

        const resolved = path.resolve(archivePath);

        if (path.dirname(resolved) !== sourceDirectory) {
            failures.push("A server source archive path failed safety validation.");
            continue;
        }

        await inspectTarget(
            resolved,
            "file",
            failures,
            `Server source archive ${path.basename(resolved)}`
        );
    }

    return {
        passed: failures.length === 0,
        failures
    };
}

module.exports = { auditAccountDeletion };
