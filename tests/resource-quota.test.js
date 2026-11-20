const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const {
    createResourceQuotaService
} = require("../server/services/resource-quota.service");

function createTestService() {
    const previous = {
        bots: process.env.NEXHOST_MAX_BOTS_PER_ACCOUNT,
        account: process.env.NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT,
        platform: process.env.NEXHOST_MAX_RUNNING_BOTS_PLATFORM
    };

    process.env.NEXHOST_MAX_BOTS_PER_ACCOUNT = "5";
    process.env.NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT = "3";
    process.env.NEXHOST_MAX_RUNNING_BOTS_PLATFORM = "4";

    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(`
        CREATE TABLE users (id TEXT PRIMARY KEY);
        CREATE TABLE bots (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            name TEXT NOT NULL,
            runtime TEXT NOT NULL,
            entry_file TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'stopped',
            FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
        );
        CREATE TABLE bot_runtime_reservations (
            bot_id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('starting', 'running')),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(bot_id) REFERENCES bots(id) ON DELETE CASCADE,
            FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
        );
    `);
    db.prepare("INSERT INTO users (id) VALUES (?)").run("u1");
    db.prepare("INSERT INTO users (id) VALUES (?)").run("u2");

    const quota = createResourceQuotaService(db);

    function close() {
        db.close();
        const values = [
            ["NEXHOST_MAX_BOTS_PER_ACCOUNT", previous.bots],
            ["NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT", previous.account],
            ["NEXHOST_MAX_RUNNING_BOTS_PLATFORM", previous.platform]
        ];

        for (const [key, value] of values) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }

    function addBot(id, ownerId = "u1") {
        quota.createBotRecord({
            id,
            ownerId,
            name: id,
            runtime: "node",
            entryFile: "index.js"
        });
    }

    return { db, quota, addBot, close };
}

test("bot creation stops at the configured per-account limit", () => {
    const ctx = createTestService();

    try {
        for (let i = 1; i <= 5; i++) ctx.addBot(`b${i}`);

        assert.throws(
            () => ctx.addBot("b6"),
            error => error.code === "BOT_ACCOUNT_LIMIT"
        );

        const count = ctx.db.prepare(
            "SELECT COUNT(*) AS total FROM bots WHERE owner_id = 'u1'"
        ).get().total;

        assert.equal(count, 5);
    } finally {
        ctx.close();
    }
});

test("running reservations enforce the per-account limit and release slots", () => {
    const ctx = createTestService();

    try {
        for (let i = 1; i <= 4; i++) ctx.addBot(`b${i}`);

        for (let i = 1; i <= 3; i++) {
            ctx.quota.reserveBotStart(`b${i}`, "u1");
            ctx.quota.markBotRunning(`b${i}`);
        }

        assert.throws(
            () => ctx.quota.reserveBotStart("b4", "u1"),
            error => error.code === "BOT_RUNNING_ACCOUNT_LIMIT"
        );

        ctx.quota.releaseBotReservation("b2");
        ctx.quota.reserveBotStart("b4", "u1");

        const count = ctx.db.prepare(
            "SELECT COUNT(*) AS total FROM bot_runtime_reservations WHERE owner_id = 'u1'"
        ).get().total;

        assert.equal(count, 3);
    } finally {
        ctx.close();
    }
});

test("running reservations enforce the platform-wide limit", () => {
    const ctx = createTestService();

    try {
        for (let i = 1; i <= 3; i++) ctx.addBot(`a${i}`, "u1");
        ctx.addBot("b1", "u2");
        ctx.addBot("b2", "u2");

        for (let i = 1; i <= 3; i++) {
            ctx.quota.reserveBotStart(`a${i}`, "u1");
        }

        ctx.quota.reserveBotStart("b1", "u2");

        assert.throws(
            () => ctx.quota.reserveBotStart("b2", "u2"),
            error => error.code === "BOT_RUNNING_PLATFORM_LIMIT"
        );
    } finally {
        ctx.close();
    }
});

test("startup reconciliation removes stale reservations and restores running ones", () => {
    const ctx = createTestService();

    try {
        ctx.addBot("running");
        ctx.addBot("stopped");
        ctx.db.prepare(
            "UPDATE bots SET status = 'running' WHERE id = 'running'"
        ).run();

        ctx.db.prepare(`
            INSERT INTO bot_runtime_reservations (bot_id, owner_id, state)
            VALUES ('stopped', 'u1', 'starting'), ('running', 'u1', 'starting')
        `).run();

        ctx.quota.reconcileBotReservations();

        const rows = ctx.db.prepare(
            "SELECT bot_id, state FROM bot_runtime_reservations ORDER BY bot_id"
        ).all().map(row => ({
            bot_id: row.bot_id,
            state: row.state
        }));

        assert.deepEqual(rows, [{ bot_id: "running", state: "running" }]);
    } finally {
        ctx.close();
    }
});
