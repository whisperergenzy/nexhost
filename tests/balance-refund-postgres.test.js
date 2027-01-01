const test = require("node:test");
const assert = require("node:assert/strict");

const enabled = process.env.POSTGRES_INTEGRATION === "true" && !!process.env.DATABASE_URL;
const skip = !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL";

test("real PostgreSQL: a refund credits once per reference and is recorded with its admin", { skip }, async () => {
    const database = require("../database/postgres");
    const billing = require("../server/services/payment-billing.service");
    const id = "refund-" + process.pid;
    const adminId = id + "-admin";
    const reference = id + "-REF-1";

    process.env.NEXHOST_ALLOW_EMPTY_DATABASE = process.env.NEXHOST_ALLOW_EMPTY_DATABASE || "true";
    await database.initializeDatabase();
    try {
        await database.query("INSERT INTO users (id, email, password_hash, username) VALUES ($1,$2,'x',$3)", [id, id + "@example.test", id]);
        await database.query("INSERT INTO users (id, email, password_hash, username) VALUES ($1,$2,'x',$3)", [adminId, adminId + "@example.test", adminId]);

        await assert.rejects(
            billing.creditRefund({ adminId, ownerId: id, currency: "USD", amountMinor: 500, reference, note: "abc" }),
            error => error.statusCode === 400
        );

        const first = await billing.creditRefund({ adminId, ownerId: id, currency: "USD", amountMinor: 500, reference, note: "Refund for order, approved" });
        assert.equal(first.credited, true);
        await assert.rejects(
            billing.creditRefund({ adminId, ownerId: id, currency: "USD", amountMinor: 500, reference, note: "Refund for order, approved" }),
            error => error.statusCode === 409
        );

        const balances = await billing.getAccountBalances(id);
        assert.equal(String(balances.balances[0].balance_minor), "500");

        const admin = await billing.listAdminBalances({ limit: 500 });
        const entry = admin.ledger.find(item => item.reference_id === "refund:" + reference);
        assert.ok(entry);
        assert.equal(entry.actor_id, adminId);
        assert.equal(entry.kind, "refund");
    } finally {
        await database.query("DELETE FROM account_balance_ledger WHERE owner_id=$1", [id]);
        await database.query("DELETE FROM account_balances WHERE owner_id=$1", [id]);
        await database.query("DELETE FROM users WHERE id IN ($1,$2)", [id, adminId]);
    }
});
