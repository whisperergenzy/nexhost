const test = require("node:test");
const assert = require("node:assert/strict");
const billing = require("../server/services/payment-billing.service");

test("unverified provider notifications cannot settle an order", async () => {
    await assert.rejects(
        billing.applyVerifiedProviderPayment({ verified: false }),
        error => error.statusCode === 403
    );
});

test("verified settlements require complete provider and order references", async () => {
    await assert.rejects(
        billing.applyVerifiedProviderPayment({ verified: true }),
        error => error.statusCode === 400
    );
});

test("settlement rejects unsupported payment methods before touching storage", async () => {
    await assert.rejects(
        billing.applyVerifiedProviderPayment({
            verified: true,
            orderId: "order-1",
            provider: "example",
            providerEventId: "event-123",
            providerReference: "ref-123",
            amountMinor: 1000,
            currency: "XAF",
            paymentMethod: "unknown"
        }),
        error => error.statusCode === 400
    );
});
