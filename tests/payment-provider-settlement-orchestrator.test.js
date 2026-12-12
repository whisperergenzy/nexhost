"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { processProviderWebhook } = require("../server/services/payment-providers/settlement-orchestrator");

function fixture(overrides = {}) {
    const calls = [];
    const transaction = { settled: true, orderId: "order-123", providerEventId: "event-456",
        providerReference: "reference-789", amountMinor: 2500, currency: "XAF",
        paymentMethod: "mtn_momo", safeMetadata: { source: "sandbox" } };
    const adapter = { id: "mtn_momo", paymentMethod: "mtn_momo",
        verifyWebhook: async () => ({ authentic: true, event: { orderId: "order-123",
            providerEventId: "event-456", providerReference: "reference-789" } }),
        fetchTransaction: async reference => { calls.push(["fetch", reference]); return { ...transaction }; },
        ...overrides.adapter };
    const settlementService = { applyVerifiedProviderPayment: async payload => {
        calls.push(["settle", payload]); return { duplicate: false, transactionId: "local-transaction" };
    } };
    return { adapter, settlementService, calls, transaction };
}

test("settlement requires authenticated webhook and independent provider lookup", async () => {
    const f = fixture();
    const result = await processProviderWebhook({ adapter: f.adapter, rawBody: Buffer.from("raw"),
        headers: {}, settlementService: f.settlementService });
    assert.equal(result.transactionId, "local-transaction");
    assert.equal(f.calls[0][0], "fetch");
    assert.equal(f.calls[1][0], "settle");
    assert.equal(f.calls[1][1].verified, true);
});

test("unauthenticated webhook never triggers transaction lookup or settlement", async () => {
    const f = fixture({ adapter: { verifyWebhook: async () => ({ authentic: false }) } });
    await assert.rejects(processProviderWebhook({ adapter: f.adapter, rawBody: Buffer.from("tampered"),
        headers: {}, settlementService: f.settlementService }), error => error.statusCode === 403);
    assert.equal(f.calls.length, 0);
});

test("unsettled provider transaction cannot activate a subscription", async () => {
    const f = fixture({ adapter: { fetchTransaction: async () => ({ settled: false }) } });
    await assert.rejects(processProviderWebhook({ adapter: f.adapter, rawBody: Buffer.from("raw"),
        headers: {}, settlementService: f.settlementService }), error => error.statusCode === 409);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0][0], "fetch");
});

test("provider lookup must match authenticated event references", async () => {
    const f = fixture({ adapter: { fetchTransaction: async () => ({ ...f.transaction, orderId: "another-order" }) } });
    await assert.rejects(processProviderWebhook({ adapter: f.adapter, rawBody: Buffer.from("raw"),
        headers: {}, settlementService: f.settlementService }), error => error.statusCode === 409);
    assert.equal(f.calls.length, 0);
});

test("provider-normalized settlement values are passed to trusted billing service", async () => {
    const f = fixture();
    await processProviderWebhook({ adapter: f.adapter, rawBody: Buffer.from("raw"),
        headers: {}, settlementService: f.settlementService });
    const payload = f.calls[1][1];
    assert.equal(payload.amountMinor, 2500);
    assert.equal(payload.currency, "XAF");
    assert.equal(payload.provider, "mtn_momo");
    assert.equal(payload.paymentMethod, "mtn_momo");
});
