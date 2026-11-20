const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");

const {
    createAccountDeletionService
} = require("../server/services/account-deletion.service");

function fixture(options = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE users (
            id TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'user',
            deletion_pending INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE bots (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
        );
        INSERT INTO users (id, password_hash, role) VALUES
            ('customer-1', 'hash-1', 'user'),
            ('admin-1', 'hash-admin', 'admin');
        INSERT INTO bots (id, owner_id) VALUES
            ('bot-1', 'customer-1'),
            ('bot-2', 'customer-1');
        INSERT INTO sessions (id, user_id) VALUES ('session-1', 'customer-1');
    `);

    const removed = [];
    const service = createAccountDeletionService({
        db,
        verifyPassword: async (password, hash) =>
            password === "correct-password" && hash === "hash-1",
        acquireBotLock: botId => options.busyBot === botId ? null : () => {},
        deleteBot: async (botId, ownerId) => {
            if (options.failBot === botId) throw new Error("stop failed");
            db.prepare("DELETE FROM bots WHERE id = ? AND owner_id = ?").run(botId, ownerId);
            removed.push(botId);
            return { cleanupPending: false };
        }
    });

    return { db, service, removed };
}

test("requires the exact DELETE confirmation before changing account data", async t => {
    const { db, service, removed } = fixture();
    t.after(() => db.close());

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "correct-password",
            confirmation: "delete"
        }),
        error => error.code === "ACCOUNT_DELETE_CONFIRMATION"
    );
    assert.equal(db.prepare("SELECT id FROM users WHERE id = 'customer-1'").get().id, "customer-1");
    assert.equal(removed.length, 0);
});

test("requires the current password", async t => {
    const { db, service, removed } = fixture();
    t.after(() => db.close());

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "wrong-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_PASSWORD"
    );
    assert.equal(removed.length, 0);
});

test("protects the last administrator account", async t => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
        CREATE TABLE users (
            id TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'user',
            deletion_pending INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE bots (id TEXT PRIMARY KEY, owner_id TEXT);
        INSERT INTO users (id, password_hash, role) VALUES ('admin-1', 'hash-admin', 'admin');
    `);
    const service = createAccountDeletionService({
        db,
        verifyPassword: async () => true,
        deleteBot: async () => ({ cleanupPending: false }),
        acquireBotLock: () => () => {}
    });
    t.after(() => db.close());

    await assert.rejects(
        service.deleteAccount({
            userId: "admin-1",
            currentPassword: "correct-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_LAST_ADMIN"
    );
    assert.equal(db.prepare("SELECT deletion_pending FROM users WHERE id = 'admin-1'").get().deletion_pending, 0);
});

test("deletes hosted bots and cascades account-linked records", async t => {
    const { db, service, removed } = fixture();
    t.after(() => db.close());

    const result = await service.deleteAccount({
        userId: "customer-1",
        currentPassword: "correct-password",
        confirmation: "DELETE"
    });

    assert.deepEqual(removed, ["bot-1", "bot-2"]);
    assert.equal(db.prepare("SELECT id FROM users WHERE id = 'customer-1'").get(), undefined);
    assert.equal(db.prepare("SELECT id FROM bots WHERE owner_id = 'customer-1'").all().length, 0);
    assert.equal(db.prepare("SELECT id FROM sessions WHERE user_id = 'customer-1'").all().length, 0);
    assert.equal(result.deletedBots, 2);
    assert.equal(result.cleanupPending, false);
});

test("keeps the account if a bot cannot be safely removed", async t => {
    const { db, service, removed } = fixture({ failBot: "bot-2" });
    t.after(() => db.close());

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "correct-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_CLEANUP_FAILED"
    );

    assert.deepEqual(removed, ["bot-1"]);
    assert.equal(db.prepare("SELECT id FROM users WHERE id = 'customer-1'").get().id, "customer-1");
    assert.equal(db.prepare("SELECT deletion_pending FROM users WHERE id = 'customer-1'").get().deletion_pending, 0);
    assert.equal(db.prepare("SELECT id FROM bots WHERE id = 'bot-2'").get().id, "bot-2");
});

test("does not delete an account while one of its bots is being changed", async t => {
    const { db, service, removed } = fixture({ busyBot: "bot-2" });
    t.after(() => db.close());

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "correct-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_BOT_BUSY"
    );

    assert.deepEqual(removed, []);
    assert.equal(db.prepare("SELECT id FROM users WHERE id = 'customer-1'").get().id, "customer-1");
    assert.equal(db.prepare("SELECT deletion_pending FROM users WHERE id = 'customer-1'").get().deletion_pending, 0);
});
