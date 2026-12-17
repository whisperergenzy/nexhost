const test = require("node:test");
const assert = require("node:assert/strict");

const enabled = process.env.POSTGRES_INTEGRATION === "true" && !!process.env.DATABASE_URL;

test("real PostgreSQL: account with a receipt is refused and keeps its data", { skip: !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL" }, async () => {
    const database = require("../database/postgres");
    const { createAccountDeletionService } = require("../server/services/account-deletion.service");
    const id = "billing-del-" + process.pid;

    process.env.NEXHOST_ALLOW_EMPTY_DATABASE = process.env.NEXHOST_ALLOW_EMPTY_DATABASE || "true";
    await database.initializeDatabase();
    try {
        await database.query(
            "INSERT INTO users (id, email, password_hash, username) VALUES ($1, $2, 'x', $3)",
            [id, id + "@example.test", id]
        );
        await database.query(
            `INSERT INTO payment_orders (id, owner_id, plan_id, plan_name, amount_minor, currency, payment_method, idempotency_key)
             VALUES ($1, $2, 'free-testing', 'p', 0, 'XAF', 'bank', $3)`,
            [id + "-o", id, id + "-key-1"]
        );
        await database.query(
            `INSERT INTO payment_receipts (id, order_id, user_id, receipt_number, amount_minor, currency)
             VALUES ($1, $2, $3, $4, 0, 'XAF')`,
            [id + "-r", id + "-o", id, id + "-n"]
        );

        const service = createAccountDeletionService({
            verifyPassword: async () => true,
            deleteBot: async () => ({ cleanupPending: false }),
            acquireBotLock: () => () => {},
            database
        });

        await assert.rejects(
            service.deleteAccount({ userId: id, confirmation: "DELETE", skipPasswordVerification: true }),
            error => error.code === "ACCOUNT_DELETE_BILLING_RECORDS"
        );

        const remaining = await database.query("SELECT deletion_pending FROM users WHERE id = $1", [id]);
        assert.equal(remaining.rowCount, 1);
        assert.equal(Number(remaining.rows[0].deletion_pending), 0);
    } finally {
        await database.query("DELETE FROM payment_receipts WHERE order_id = $1", [id + "-o"]);
        await database.query("DELETE FROM users WHERE id = $1", [id]);
        await database.closeDatabase();
    }
});
