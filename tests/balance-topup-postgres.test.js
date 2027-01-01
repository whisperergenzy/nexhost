const test = require("node:test");
const assert = require("node:assert/strict");

const enabled = process.env.POSTGRES_INTEGRATION === "true" && !!process.env.DATABASE_URL;
const skip = !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL";

test("real PostgreSQL: a verified top-up credits the balance exactly once", { skip }, async () => {
    const database = require("../database/postgres");
    const billing = require("../server/services/payment-billing.service");
    const id = "balance-" + process.pid;
    const key = id + "-key-00001";

    process.env.NEXHOST_ALLOW_EMPTY_DATABASE = process.env.NEXHOST_ALLOW_EMPTY_DATABASE || "true";
    await database.initializeDatabase();
    try {
        await database.query(
            "INSERT INTO users (id, email, password_hash, username) VALUES ($1, $2, 'x', $3)",
            [id, id + "@example.test", id]
        );

        const created = await billing.createBalanceTopupOrder({
            ownerId: id, amountMinor: 5000, currency: "USD", paymentMethod: "bank", idempotencyKey: key
        });
        assert.equal(created.reused, false);
        assert.equal(created.order.order_type, "balance_topup");

        const again = await billing.createBalanceTopupOrder({
            ownerId: id, amountMinor: 5000, currency: "USD", paymentMethod: "bank", idempotencyKey: key
        });
        assert.equal(again.reused, true);
        assert.equal(again.order.id, created.order.id);

        await assert.rejects(
            billing.createBalanceTopupOrder({ ownerId: id, amountMinor: 9000, currency: "USD", paymentMethod: "bank", idempotencyKey: key }),
            error => error.statusCode === 409
        );
        await assert.rejects(
            billing.createBalanceTopupOrder({ ownerId: id, amountMinor: 5000, currency: "XAF", paymentMethod: "crypto", idempotencyKey: key + "-x" }),
            error => error.statusCode === 400
        );

        const settle = () => billing.applyVerifiedProviderPayment({
            verified: true,
            orderId: created.order.id,
            provider: "manual_bank",
            providerEventId: id + "-event-1",
            providerReference: "TEST-REF-1",
            amountMinor: 5000,
            currency: "USD",
            paymentMethod: "bank",
            safeMetadata: {}
        });
        await settle();
        const second = await settle();
        assert.equal(second.duplicate, true);

        const balance = await billing.getAccountBalances(id);
        assert.equal(String(balance.balances[0].balance_minor), "5000");
        assert.equal(balance.ledger.length, 1);
        assert.equal(balance.ledger[0].kind, "topup");
    } finally {
        await database.query("DELETE FROM account_balance_ledger WHERE owner_id=$1", [id]);
        await database.query("DELETE FROM account_balances WHERE owner_id=$1", [id]);
        await database.query("DELETE FROM payment_receipts WHERE user_id=$1", [id]);
        await database.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM payment_orders WHERE owner_id=$1)", [id]);
        await database.query("DELETE FROM payment_orders WHERE owner_id=$1", [id]);
        await database.query("DELETE FROM users WHERE id=$1", [id]);
    }
});
