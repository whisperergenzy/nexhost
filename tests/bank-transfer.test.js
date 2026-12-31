const test = require("node:test");
const assert = require("node:assert/strict");

const databasePath = require.resolve("../database/postgres");
const originalDatabase = require.cache[databasePath];
const calls = [];
let order = { id: "order-bank", owner_id: "owner-1", payment_method: "bank", status: "pending", amount_minor: "25000", currency: "XAF" };

async function fakeQuery(sql, values) {
            calls.push({ sql, values });
            if (/FROM payment_orders WHERE id = \$1 AND owner_id/.test(sql)) return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
            if (/FROM payment_orders WHERE id = \$1$/.test(sql.trim())) return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
            if (/INSERT INTO payment_reconciliation_events/.test(sql)) return { rows: [{ id: "evt-1", result: "pending" }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
}

require.cache[databasePath] = {
    id: databasePath, filename: databasePath, loaded: true,
    exports: { query: fakeQuery, async withTransaction(callback) { return callback({ query: fakeQuery }); } }
};
const billing = require("../server/services/payment-billing.service");
const bankTransfer = require("../server/services/bank-transfer.service");

test.after(() => {
    if (originalDatabase) require.cache[databasePath] = originalDatabase; else delete require.cache[databasePath];
});

test("bank details are shown only when bank transfer is enabled and complete", () => {
    const full = {
        NEXHOST_BANK_TRANSFER_ENABLED: "true", NEXHOST_BANK_NAME: " Example Bank ",
        NEXHOST_BANK_ACCOUNT_NAME: "NEXHOST SARL", NEXHOST_BANK_ACCOUNT_NUMBER: "0001234567"
    };
    assert.deepEqual(bankTransfer.instructions(full), {
        bankName: "Example Bank", accountName: "NEXHOST SARL", accountNumber: "0001234567", swift: null
    });
    assert.equal(bankTransfer.instructions({ ...full, NEXHOST_BANK_TRANSFER_ENABLED: "false" }), null);
    assert.equal(bankTransfer.instructions({ ...full, NEXHOST_BANK_ACCOUNT_NUMBER: "" }), null);
});

test("buyer reference must look like a bank reference before anything is stored", async () => {
    calls.length = 0;
    await assert.rejects(
        bankTransfer.submitTransferReference({ orderId: "order-bank", ownerId: "owner-1", transferReference: "x" }),
        error => error.statusCode === 400
    );
    await assert.rejects(
        bankTransfer.submitTransferReference({ orderId: "order-bank", ownerId: "owner-1", transferReference: "<script>" }),
        error => error.statusCode === 400
    );
    assert.equal(calls.length, 0);
});

test("buyer reference is recorded as pending evidence for the buyer's own bank order", async () => {
    calls.length = 0;
    order = { id: "order-bank", owner_id: "owner-1", payment_method: "bank", status: "pending", amount_minor: "25000", currency: "XAF" };
    const event = await bankTransfer.submitTransferReference({ orderId: "order-bank", ownerId: "owner-1", transferReference: "TRF-88421" });
    assert.equal(event.result, "pending");
    const insert = calls.find(call => /INSERT INTO payment_reconciliation_events/.test(call.sql));
    assert.ok(insert);
    assert.equal(insert.values[2], "owner-1");
    assert.equal(insert.values[3], "TRF-88421");
    assert.doesNotMatch(calls.map(call => call.sql).join("\n"), /payment_transactions|UPDATE payment_orders/);
});

test("a buyer cannot record a reference for someone else's order", async () => {
    order = null;
    await assert.rejects(
        bankTransfer.submitTransferReference({ orderId: "order-bank", ownerId: "owner-2", transferReference: "TRF-88421" }),
        error => error.statusCode === 404
    );
    order = { id: "order-bank", owner_id: "owner-1", payment_method: "bank", status: "pending", amount_minor: "25000", currency: "XAF" };
});

test("admin confirmation with a mismatched amount activates nothing", async () => {
    calls.length = 0;
    let settled = false;
    const original = billing.applyVerifiedProviderPayment;
    billing.applyVerifiedProviderPayment = async () => { settled = true; return {}; };
    try {
        await assert.rejects(
            bankTransfer.confirmTransfer({
                orderId: "order-bank", adminId: "admin-1", transferReference: "TRF-88421",
                observedAmountMinor: 24000, observedCurrency: "XAF", note: "Statement shows a short payment."
            }),
            error => error.statusCode === 409
        );
        assert.equal(settled, false);
    } finally { billing.applyVerifiedProviderPayment = original; }
});

test("admin confirmation with matching amount settles through the verified settlement path", async () => {
    calls.length = 0;
    let received = null;
    const original = billing.applyVerifiedProviderPayment;
    billing.applyVerifiedProviderPayment = async verification => { received = verification; return { duplicate: false }; };
    try {
        const result = await bankTransfer.confirmTransfer({
            orderId: "order-bank", adminId: "admin-1", transferReference: "TRF-88421",
            observedAmountMinor: 25000, observedCurrency: "xaf", note: "Matched an incoming statement line."
        });
        assert.equal(result.duplicate, false);
        assert.equal(received.verified, true);
        assert.equal(received.paymentMethod, "bank");
        assert.equal(received.provider, "bank_transfer");
        assert.equal(received.amountMinor, 25000);
        assert.equal(received.currency, "XAF");
        assert.equal(received.providerReference, "TRF-88421");
        assert.deepEqual(received.safeMetadata, { confirmedBy: "admin-1" });
    } finally { billing.applyVerifiedProviderPayment = original; }
});

test("admin confirmation rejects a note that is too short", async () => {
    await assert.rejects(
        bankTransfer.confirmTransfer({
            orderId: "order-bank", adminId: "admin-1", transferReference: "TRF-88421",
            observedAmountMinor: 25000, observedCurrency: "XAF", note: "ok"
        }),
        error => error.statusCode === 400
    );
});
