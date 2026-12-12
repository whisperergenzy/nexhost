const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const databasePath = require.resolve("../database/postgres");
const billingPath = require.resolve("../server/services/payment-billing.service");
const controllerPath = require.resolve("../server/controllers/billing.controller");

const originalDatabase = require.cache[databasePath];
const calls = [];
require.cache[databasePath] = {
    id: databasePath,
    filename: databasePath,
    loaded: true,
    exports: {
        async query(sql, values) {
            calls.push({ sql, values });
            return { rows: [{ id: "order-1", status: "pending" }], rowCount: 1 };
        },
        async withTransaction(callback) {
            return callback({ query: async () => ({ rows: [], rowCount: 0 }) });
        }
    }
};
delete require.cache[billingPath];
delete require.cache[controllerPath];

const billing = require("../server/services/payment-billing.service");
const controller = require("../server/controllers/billing.controller");

function responseRecorder() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        }
    };
}

test("payment reconciliation denies non-admin users before querying orders", async () => {
    calls.length = 0;
    const res = responseRecorder();

    await controller.listPaymentReconciliation(
        { user: { id: "customer-1", role: "user" }, query: { status: "pending" } },
        res
    );

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
    assert.equal(calls.length, 0);
});

test("payment reconciliation lets admins read filtered orders with a fixed server limit", async () => {
    calls.length = 0;
    const res = responseRecorder();

    await controller.listPaymentReconciliation(
        { user: { id: "admin-1", role: "admin" }, query: { status: "pending", method: "bank" } },
        res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.deepEqual(res.body.orders, [{ id: "order-1", status: "pending" }]);
    assert.deepEqual(calls[0].values, ["pending", "bank", 100]);
});

test("reconciliation rejects unknown status and payment method filters", async () => {
    await assert.rejects(
        billing.listPaymentReconciliation({ status: "refunded" }),
        error => error.statusCode === 400
    );
    await assert.rejects(
        billing.listPaymentReconciliation({ paymentMethod: "cash" }),
        error => error.statusCode === 400
    );
});

test("reconciliation query includes the latest transaction and caps the requested limit", async () => {
    calls.length = 0;

    await billing.listPaymentReconciliation({
        status: "all",
        paymentMethod: "all",
        limit: 9999
    });

    assert.match(calls[0].sql, /LEFT JOIN LATERAL/);
    assert.match(calls[0].sql, /ORDER BY created_at DESC\s+LIMIT 1/);
    assert.deepEqual(calls[0].values, ["all", "all", 200]);
});

test("reconciliation query prioritizes pending orders and remains read-only", async () => {
    calls.length = 0;

    await billing.listPaymentReconciliation({});

    assert.match(calls[0].sql, /CASE WHEN o\.status = 'pending' THEN 0 ELSE 1 END/);
    assert.match(calls[0].sql, /^\s*SELECT/i);
    assert.doesNotMatch(calls[0].sql, /\b(UPDATE|INSERT|DELETE)\b/i);
});

test.after(() => {
    delete require.cache[controllerPath];
    delete require.cache[billingPath];
    if (originalDatabase) require.cache[databasePath] = originalDatabase;
    else delete require.cache[databasePath];
});
