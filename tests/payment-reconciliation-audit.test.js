const test = require("node:test");
const assert = require("node:assert/strict");

const databasePath = require.resolve("../database/postgres");
const servicePath = require.resolve("../server/services/payment-billing.service");
const controllerPath = require.resolve("../server/controllers/billing.controller");

const originalDatabase = require.cache[databasePath];
const calls = [];
let nextOrder = { id: "order-bank", payment_method: "bank" };
let nextObservation = {
    id: "audit-1",
    order_id: "order-bank",
    actor_id: "admin-1",
    payment_method: "bank",
    result: "observed",
    external_reference: "statement-line-42",
    observed_amount_minor: 25000,
    observed_currency: "XAF",
    network_asset: null,
    note: "Matched an incoming bank statement entry.",
    created_at: "2026-12-12T12:00:00.000Z"
};

require.cache[databasePath] = {
    id: databasePath,
    filename: databasePath,
    loaded: true,
    exports: {
        async query(sql, values) {
            calls.push({ scope: "query", sql, values });
            return { rows: [nextObservation], rowCount: 1 };
        },
        async withTransaction(callback) {
            return callback({
                async query(sql, values) {
                    calls.push({ scope: "transaction", sql, values });
                    if (/SELECT\s+id,\s*payment_method\s+FROM\s+payment_orders/i.test(sql)) {
                        return { rows: nextOrder ? [nextOrder] : [], rowCount: nextOrder ? 1 : 0 };
                    }
                    if (/INSERT INTO payment_reconciliation_events/.test(sql)) {
                        return { rows: [nextObservation], rowCount: 1 };
                    }
                    return { rows: [], rowCount: 0 };
                }
            });
        }
    }
};
delete require.cache[servicePath];
delete require.cache[controllerPath];

const billing = require("../server/services/payment-billing.service");
const controller = require("../server/controllers/billing.controller");

function responseRecorder() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

test("bank reconciliation observation is appended with actor and never changes payment state", async () => {
    calls.length = 0;
    nextOrder = { id: "order-bank", payment_method: "bank" };

    const result = await billing.recordReconciliationObservation({
        orderId: "order-bank",
        actorId: "admin-1",
        paymentMethod: "bank",
        result: "observed",
        externalReference: "statement-line-42",
        observedAmountMinor: 25000,
        observedCurrency: "xaf",
        note: "Matched an incoming bank statement entry."
    });

    assert.equal(result.id, "audit-1");
    assert.match(calls[0].sql, /SELECT id, payment_method\s+FROM payment_orders/);
    assert.match(calls[1].sql, /INSERT INTO payment_reconciliation_events/);
    assert.doesNotMatch(calls.map(call => call.sql).join("\\n"), /UPDATE payment_orders|INSERT INTO payment_transactions|UPDATE subscriptions/i);
    assert.equal(calls[1].values[2], "admin-1");
    assert.equal(calls[1].values[7], "XAF");
});

test("crypto observation can record a hash and network label as unverified staff evidence", async () => {
    calls.length = 0;
    nextOrder = { id: "order-crypto", payment_method: "crypto" };

    await billing.recordReconciliationObservation({
        orderId: "order-crypto",
        actorId: "admin-1",
        paymentMethod: "crypto",
        result: "pending",
        externalReference: "0xabc123",
        networkAsset: "ExampleNet / ExampleToken",
        note: "Transaction observed but finality not reached."
    });

    assert.equal(calls[1].values[3], "crypto");
    assert.equal(calls[1].values[8], "ExampleNet / ExampleToken");
});

test("observations reject invalid references, notes, methods and unsafe amounts", async () => {
    await assert.rejects(
        billing.recordReconciliationObservation({
            orderId: "order-bank", actorId: "admin-1", paymentMethod: "bank",
            result: "observed", externalReference: "", note: "A matching entry was seen."
        }),
        error => error.statusCode === 400
    );
    await assert.rejects(
        billing.recordReconciliationObservation({
            orderId: "order-bank", actorId: "admin-1", paymentMethod: "bank",
            result: "pending", observedAmountMinor: -1, note: "Still being checked."
        }),
        error => error.statusCode === 400
    );
    await assert.rejects(
        billing.recordReconciliationObservation({
            orderId: "order-bank", actorId: "admin-1", paymentMethod: "bank",
            result: "pending", networkAsset: "not-for-bank", note: "Still being checked."
        }),
        error => error.statusCode === 400
    );
});

test("observation cannot be attached to an order using a different payment method", async () => {
    nextOrder = { id: "order-bank", payment_method: "crypto" };
    await assert.rejects(
        billing.recordReconciliationObservation({
            orderId: "order-bank", actorId: "admin-1", paymentMethod: "bank",
            result: "pending", note: "Checking bank statement records."
        }),
        error => error.statusCode === 409
    );
});

test("non-admins cannot read or write reconciliation observations", async () => {
    calls.length = 0;
    const read = responseRecorder();
    await controller.listReconciliationObservations(
        { user: { id: "user-1", role: "user" }, params: { orderId: "order-bank" } },
        read
    );
    assert.equal(read.statusCode, 403);

    const write = responseRecorder();
    await controller.recordReconciliationObservation(
        { user: { id: "user-1", role: "user" }, params: { orderId: "order-bank" }, body: {} },
        write
    );
    assert.equal(write.statusCode, 403);
    assert.equal(calls.length, 0);
});

test.after(() => {
    delete require.cache[controllerPath];
    delete require.cache[servicePath];
    if (originalDatabase) require.cache[databasePath] = originalDatabase;
    else delete require.cache[databasePath];
});
