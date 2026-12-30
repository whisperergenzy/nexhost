const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const storage = require("../storage/paths");
const { auditAccountDeletion } =
    require("../server/services/account-deletion-audit.service");

function emptyDatabase() {
    return {
        async query(sql) {
            if (sql.includes("FROM bots")) return { rows: [] };
            if (sql.includes("FROM servers")) return { rows: [] };
            throw new Error("Unexpected audit query: " + sql);
        }
    };
}

test("account deletion audit passes when all owned resources are gone", async () => {
    const result = await auditAccountDeletion({
        userId: crypto.randomUUID(),
        database: emptyDatabase()
    });

    assert.deepEqual(result, { passed: true, failures: [] });
});

test("account deletion audit detects remaining database records", async () => {
    const botId = crypto.randomUUID();

    const result = await auditAccountDeletion({
        userId: crypto.randomUUID(),
        botIds: [botId],
        database: {
            async query(sql) {
                if (sql.includes("FROM bots")) {
                    return { rows: [{ id: botId }] };
                }
                if (sql.includes("FROM servers")) {
                    return { rows: [{ id: "remaining-server" }] };
                }
                throw new Error("Unexpected query");
            }
        }
    });

    assert.equal(result.passed, false);
    assert.ok(result.failures.some(x => x.includes("Bot database record remains")));
    assert.ok(result.failures.some(x => x.includes("Server database record remains")));
});

test("account deletion audit detects leftover files, dependency state, quarantine and source archives", async t => {
    const botId = crypto.randomUUID();
    const archiveName = `audit-${crypto.randomUUID()}.zip`;
    const archiveDir = path.join(storage.root, "server-sources");
    const archivePath = path.join(archiveDir, archiveName);
    const quarantinePath = path.join(
        storage.quarantine,
        `${botId}-audit-test`
    );

    const targets = [
        path.join(storage.bots, botId),
        path.join(storage.snapshots, botId),
        path.join(storage.logs, `${botId}.log`),
        path.join(storage.logs, `${botId}.log.1`),
        path.join(storage.root, "dependency-state", `${botId}.json`)
    ];

    t.after(async () => {
        for (const target of targets) {
            await fs.rm(target, { recursive: true, force: true });
        }
        await fs.rm(quarantinePath, { recursive: true, force: true });
        await fs.rm(archivePath, { force: true });
    });

    await fs.mkdir(path.join(storage.bots, botId), { recursive: true });
    await fs.mkdir(path.join(storage.snapshots, botId), { recursive: true });
    await fs.mkdir(storage.logs, { recursive: true });
    await fs.mkdir(path.join(storage.root, "dependency-state"), { recursive: true });
    await fs.mkdir(storage.quarantine, { recursive: true });
    await fs.mkdir(archiveDir, { recursive: true });

    await fs.writeFile(path.join(storage.logs, `${botId}.log`), "test");
    await fs.writeFile(path.join(storage.logs, `${botId}.log.1`), "test");
    await fs.writeFile(
        path.join(storage.root, "dependency-state", `${botId}.json`),
        "{}"
    );
    await fs.mkdir(quarantinePath);
    await fs.writeFile(archivePath, "test");

    const result = await auditAccountDeletion({
        userId: crypto.randomUUID(),
        botIds: [botId],
        sourceArchives: [archivePath],
        database: emptyDatabase()
    });

    assert.equal(result.passed, false);

    for (const expected of [
        "files",
        "snapshots",
        "runtime log",
        "dependency state",
        "quarantine data remains",
        "source archive"
    ]) {
        assert.ok(
            result.failures.some(item => item.toLowerCase().includes(expected)),
            `Expected audit failure mentioning: ${expected}`
        );
    }
});
