const test = require("node:test");
const assert = require("node:assert/strict");
const { createAccountDeletionService } = require("../server/services/account-deletion.service");

function fakeDatabase(initial = {}) {
    const state = {
        users: initial.users || [
            { id: "customer-1", password_hash: "hash-1", role: "user", deletion_pending: 0 },
            { id: "admin-1", password_hash: "hash-admin", role: "admin", deletion_pending: 0 }
        ],
        bots: initial.bots || [
            { id: "bot-1", owner_id: "customer-1" },
            { id: "bot-2", owner_id: "customer-1" }
        ],
        sessions: initial.sessions || [{ id: "session-1", user_id: "customer-1" }],
        billingUserIds: initial.billingUserIds || []
    };

    async function execute(sql, params = []) {
        const statement = sql.replace(/\s+/g, " ").trim();

        if (statement.startsWith("SELECT id, password_hash FROM users")) {
            const user = state.users.find(item => item.id === params[0]);
            return { rows: user ? [{ id: user.id, password_hash: user.password_hash }] : [], rowCount: user ? 1 : 0 };
        }

        if (statement.startsWith("SELECT source_archive_path FROM servers WHERE owner_id")) {
            return { rows: [], rowCount: 0 };
        }

        if (statement.startsWith("SELECT id FROM bots WHERE owner_id")) {
            const rows = state.bots
                .filter(item => item.owner_id === params[0])
                .sort((a, b) => a.id.localeCompare(b.id))
                .map(item => ({ id: item.id }));
            return { rows, rowCount: rows.length };
        }

        if (statement.startsWith("UPDATE users SET deletion_pending = 0")) {
            const user = state.users.find(item => item.id === params[0]);
            if (user) user.deletion_pending = 0;
            return { rows: [], rowCount: user ? 1 : 0 };
        }

        throw new Error("Unexpected mock database query: " + statement);
    }

    async function withTransaction(callback) {
        const snapshot = structuredClone(state);

        const client = {
            async query(sql, params = []) {
                const statement = sql.replace(/\s+/g, " ").trim();

                if (statement.startsWith("SELECT pg_advisory_xact_lock")) {
                    return { rows: [{}], rowCount: 1 };
                }

                if (statement.startsWith("SELECT id, role, deletion_pending FROM users")) {
                    const user = state.users.find(item => item.id === params[0]);
                    return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
                }

                if (statement.startsWith("SELECT 1 FROM payment_transactions")) {
                    return { rows: [], rowCount: 0 };
                }

                if (statement.startsWith("SELECT ( EXISTS (SELECT 1 FROM payment_receipts")) {
                    const has = (state.billingUserIds || []).includes(params[0]);
                    return { rows: [{ has_billing_records: has }], rowCount: 1 };
                }

                if (statement.startsWith("SELECT COUNT(*)::integer AS total FROM users")) {
                    const total = state.users.filter(item => item.role === "admin").length;
                    return { rows: [{ total }], rowCount: 1 };
                }

                if (statement.startsWith("UPDATE users SET deletion_pending = 1")) {
                    const user = state.users.find(item =>
                        item.id === params[0] && item.deletion_pending === 0
                    );
                    if (user) user.deletion_pending = 1;
                    return { rows: user ? [{ id: user.id }] : [], rowCount: user ? 1 : 0 };
                }

                if (statement.startsWith("DELETE FROM users WHERE id = $1 AND deletion_pending = 1")) {
                    const index = state.users.findIndex(item =>
                        item.id === params[0] && item.deletion_pending === 1
                    );
                    if (index < 0) return { rows: [], rowCount: 0 };
                    const [deleted] = state.users.splice(index, 1);
                    state.bots = state.bots.filter(item => item.owner_id !== deleted.id);
                    state.sessions = state.sessions.filter(item => item.user_id !== deleted.id);
                    return { rows: [{ id: deleted.id }], rowCount: 1 };
                }

                throw new Error("Unexpected mock transaction query: " + statement);
            }
        };

        try {
            return await callback(client);
        } catch (error) {
            state.users = snapshot.users;
            state.bots = snapshot.bots;
            state.sessions = snapshot.sessions;
            throw error;
        }
    }

    return { state, database: { query: execute, withTransaction } };
}

function fixture(options = {}) {
    const { state, database } = fakeDatabase(options.initial);
    const removed = [];
    const service = createAccountDeletionService({
        database,
        runDeletionAudit: async () => ({ passed: true, failures: [] }),
        verifyPassword: async (password, hash) =>
            password === "correct-password" && hash === "hash-1",
        acquireBotLock: botId => options.busyBot === botId ? null : () => {},
        deleteBot: async (botId, ownerId) => {
            if (options.failBot === botId) throw new Error("stop failed");
            const index = state.bots.findIndex(item =>
                item.id === botId && item.owner_id === ownerId
            );
            if (index >= 0) state.bots.splice(index, 1);
            removed.push(botId);
            return { cleanupPending: false };
        }
    });

    return { state, service, removed };
}

test("requires the exact DELETE confirmation before changing account data", async () => {
    const { state, service, removed } = fixture();

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "correct-password",
            confirmation: "delete"
        }),
        error => error.code === "ACCOUNT_DELETE_CONFIRMATION"
    );

    assert.ok(state.users.some(user => user.id === "customer-1"));
    assert.equal(removed.length, 0);
});

test("requires the current password", async () => {
    const { state, service, removed } = fixture();

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "wrong-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_PASSWORD"
    );

    assert.ok(state.users.some(user => user.id === "customer-1"));
    assert.equal(removed.length, 0);
});

test("protects the last administrator account", async () => {
    const { state, service } = fixture({
        initial: {
            users: [{ id: "admin-1", password_hash: "hash-1", role: "admin", deletion_pending: 0 }],
            bots: [],
            sessions: []
        }
    });

    await assert.rejects(
        service.deleteAccount({
            userId: "admin-1",
            currentPassword: "correct-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_LAST_ADMIN"
    );

    assert.equal(state.users[0].deletion_pending, 0);
});

test("deletes hosted bots and cascades account-linked records", async () => {
    const { state, service, removed } = fixture();

    const result = await service.deleteAccount({
        userId: "customer-1",
        currentPassword: "correct-password",
        confirmation: "DELETE"
    });

    assert.deepEqual(removed, ["bot-1", "bot-2"]);
    assert.equal(state.users.some(user => user.id === "customer-1"), false);
    assert.equal(state.bots.some(bot => bot.owner_id === "customer-1"), false);
    assert.equal(state.sessions.some(session => session.user_id === "customer-1"), false);
    assert.equal(result.deletedBots, 2);
    assert.equal(result.cleanupPending, false);
});

test("supports administrator deletion without the target user's password", async () => {
    const { state, service, removed } = fixture();

    const result = await service.deleteAccount({
        userId: "customer-1",
        confirmation: "DELETE",
        skipPasswordVerification: true
    });

    assert.equal(state.users.some(user => user.id === "customer-1"), false);
    assert.deepEqual(removed, ["bot-1", "bot-2"]);
    assert.equal(result.deletedBots, 2);
});

test("keeps the account if a bot cannot be safely removed", async () => {
    const { state, service, removed } = fixture({ failBot: "bot-2" });

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "correct-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_CLEANUP_FAILED"
    );

    assert.deepEqual(removed, ["bot-1"]);
    assert.ok(state.users.some(user => user.id === "customer-1"));
    assert.equal(state.users.find(user => user.id === "customer-1").deletion_pending, 0);
    assert.ok(state.bots.some(bot => bot.id === "bot-2"));
});

test("does not delete an account while one of its bots is being changed", async () => {
    const { state, service, removed } = fixture({ busyBot: "bot-2" });

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "correct-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_BOT_BUSY"
    );

    assert.deepEqual(removed, []);
    assert.ok(state.users.some(user => user.id === "customer-1"));
    assert.equal(state.users.find(user => user.id === "customer-1").deletion_pending, 0);
});

test("refuses deletion, before removing any bot, when payment records must be retained", async () => {
    const { state, service, removed } = fixture({ initial: { billingUserIds: ["customer-1"] } });

    await assert.rejects(
        service.deleteAccount({
            userId: "customer-1",
            currentPassword: "correct-password",
            confirmation: "DELETE"
        }),
        error => error.code === "ACCOUNT_DELETE_BILLING_RECORDS"
    );

    assert.deepEqual(removed, []);
    assert.equal(state.bots.length, 2);
    assert.equal(state.users.find(item => item.id === "customer-1").deletion_pending, 0);
});
