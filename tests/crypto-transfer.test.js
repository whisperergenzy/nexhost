const test = require("node:test");
const assert = require("node:assert/strict");

const databasePath = require.resolve("../database/postgres");
const originalDatabase = require.cache[databasePath];
const calls = [];
let order = null;

async function fakeQuery(sql, values) {
    calls.push({ sql, values });
    if (/FROM payment_orders WHERE id = \$1 AND owner_id/.test(sql)) return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    if (/FROM payment_orders\s+WHERE id = \$1$/.test(sql.trim()) || /FROM payment_orders WHERE id = \$1$/.test(sql.trim())) return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    if (/INSERT INTO payment_reconciliation_events/.test(sql)) return { rows: [{ id: "evt-1", result: sql.includes("'pending'") ? "pending" : "observed" }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
}
require.cache[databasePath] = {
    id: databasePath, filename: databasePath, loaded: true,
    exports: { query: fakeQuery, async withTransaction(callback) { return callback({ query: fakeQuery }); } }
};
const billing = require("../server/services/payment-billing.service");
const cryptoTransfer = require("../server/services/crypto-transfer.service");

const HASH = "0x9f1c2d3e4a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5";
const usdOrder = () => ({ id: "order-crypto", owner_id: "owner-1", payment_method: "crypto", status: "pending", amount_minor: "2500", currency: "USD" });

test.after(() => {
    if (originalDatabase) require.cache[databasePath] = originalDatabase; else delete require.cache[databasePath];
});

test("wallet details are shown only when crypto is enabled and complete", () => {
    const full = { NEXHOST_CRYPTO_ENABLED: "true", NEXHOST_CRYPTO_WALLET_ADDRESS: "TQabc123WalletAddr9", NEXHOST_CRYPTO_ASSET: "USDT", NEXHOST_CRYPTO_NETWORK: "TRON" };
    assert.deepEqual(cryptoTransfer.instructions(full), { wallet: "TQabc123WalletAddr9", asset: "USDT", network: "TRON" });
    assert.equal(cryptoTransfer.instructions({ ...full, NEXHOST_CRYPTO_ENABLED: "false" }), null);
    assert.equal(cryptoTransfer.instructions({ ...full, NEXHOST_CRYPTO_NETWORK: "" }), null);
    assert.equal(cryptoTransfer.instructions({ ...full, NEXHOST_CRYPTO_WALLET_ADDRESS: "bad address!" }), null);
});

test("a transaction hash must look like one before anything is stored", async () => {
    calls.length = 0;
    await assert.rejects(cryptoTransfer.submitTransactionHash({ orderId: "order-crypto", ownerId: "owner-1", transactionHash: "abc" }), error => error.statusCode === 400);
    await assert.rejects(cryptoTransfer.submitTransactionHash({ orderId: "order-crypto", ownerId: "owner-1", transactionHash: "<img src=x>" }), error => error.statusCode === 400);
    assert.equal(calls.length, 0);
});

test("a buyer's transaction hash is recorded as pending evidence for their own crypto order", async () => {
    calls.length = 0;
    order = usdOrder();
    const event = await cryptoTransfer.submitTransactionHash({ orderId: "order-crypto", ownerId: "owner-1", transactionHash: HASH });
    assert.equal(event.result, "pending");
    const insert = calls.find(call => /INSERT INTO payment_reconciliation_events/.test(call.sql));
    assert.equal(insert.values[2], "owner-1");
    assert.equal(insert.values[3], HASH);
    assert.doesNotMatch(calls.map(call => call.sql).join("\n"), /payment_transactions|UPDATE payment_orders/);
});

test("a buyer cannot submit a hash for another person's order", async () => {
    order = null;
    await assert.rejects(cryptoTransfer.submitTransactionHash({ orderId: "order-crypto", ownerId: "owner-2", transactionHash: HASH }), error => error.statusCode === 404);
});

test("an explorer amount that does not match the USD order activates nothing", async () => {
    order = usdOrder();
    let settled = false;
    const original = billing.applyVerifiedProviderPayment;
    billing.applyVerifiedProviderPayment = async () => { settled = true; return {}; };
    try {
        await assert.rejects(
            cryptoTransfer.confirmTransaction({ orderId: "order-crypto", adminId: "admin-1", transactionHash: HASH, observedAmountMinor: 2400, note: "Explorer shows a short amount." }),
            error => error.statusCode === 409
        );
        assert.equal(settled, false);
    } finally { billing.applyVerifiedProviderPayment = original; }
});

test("a matching explorer amount settles through the verified settlement path", async () => {
    order = usdOrder();
    let received = null;
    const original = billing.applyVerifiedProviderPayment;
    billing.applyVerifiedProviderPayment = async verification => { received = verification; return { duplicate: false }; };
    try {
        const result = await cryptoTransfer.confirmTransaction({ orderId: "order-crypto", adminId: "admin-1", transactionHash: HASH, observedAmountMinor: 2500, note: "Matched the explorer transfer." });
        assert.equal(result.duplicate, false);
        assert.equal(received.verified, true);
        assert.equal(received.paymentMethod, "crypto");
        assert.equal(received.provider, "crypto_manual");
        assert.equal(received.currency, "USD");
        assert.equal(received.amountMinor, 2500);
        assert.equal(received.providerReference, HASH);
    } finally { billing.applyVerifiedProviderPayment = original; }
});

test("a bank order cannot be confirmed as a crypto payment", async () => {
    order = { ...usdOrder(), payment_method: "bank" };
    await assert.rejects(
        cryptoTransfer.confirmTransaction({ orderId: "order-crypto", adminId: "admin-1", transactionHash: HASH, observedAmountMinor: 2500, note: "Wrong method on purpose." }),
        error => error.statusCode === 409
    );
});
