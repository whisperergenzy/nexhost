"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { assertProviderAdapter, resolveProviderAdapter } = require("../server/services/payment-providers/adapter-contract");

function makeAdapter(overrides = {}) {
    return {
        id: "mtn_momo", paymentMethod: "mtn_momo", isConfigured: () => true,
        createCheckout: async () => { throw new Error("not implemented"); },
        verifyWebhook: async () => { throw new Error("not implemented"); },
        fetchTransaction: async () => { throw new Error("not implemented"); },
        ...overrides
    };
}

test("adapter contract requires checkout, webhook verification and transaction lookup", () => {
    assert.equal(assertProviderAdapter(makeAdapter(), "mtn_momo").id, "mtn_momo");
    assert.throws(() => assertProviderAdapter(makeAdapter({ fetchTransaction: undefined }), "mtn_momo"), error => error.statusCode === 500);
});

test("adapter identity and payment method must match the selected provider", () => {
    assert.throws(() => assertProviderAdapter(makeAdapter({ paymentMethod: "orange_money" }), "mtn_momo"), error => error.statusCode === 500);
});

test("mobile money providers stay disabled unless the exact feature flag is true", () => {
    const adapters = { mtn_momo: makeAdapter() };
    assert.throws(() => resolveProviderAdapter("mtn_momo", adapters, {}), error => error.statusCode === 503);
    assert.throws(() => resolveProviderAdapter("mtn_momo", adapters, { NEXHOST_MTN_MOMO_ENABLED: "TRUE" }), error => error.statusCode === 503);
});

test("enabled provider still requires a complete adapter and credentials", () => {
    assert.throws(() => resolveProviderAdapter("mtn_momo", {}, { NEXHOST_MTN_MOMO_ENABLED: "true" }), error => error.statusCode === 500);
    assert.throws(() => resolveProviderAdapter("mtn_momo", { mtn_momo: makeAdapter({ isConfigured: () => false }) }, { NEXHOST_MTN_MOMO_ENABLED: "true" }), error => error.statusCode === 503);
});

test("only selected mobile money providers are accepted", () => {
    assert.throws(() => resolveProviderAdapter("bank", {}, { NEXHOST_BANK_ENABLED: "true" }), error => error.statusCode === 400);
});
