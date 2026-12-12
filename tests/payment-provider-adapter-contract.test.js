"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { PROVIDER_CONFIG, assertProviderAdapter, resolveProviderAdapter } = require("../server/services/payment-providers/adapter-contract");

function makeAdapter(providerId = "mtn_momo", overrides = {}) {
    return {
        id: providerId, paymentMethod: PROVIDER_CONFIG[providerId].paymentMethod,
        isConfigured: () => true,
        createCheckout: async () => { throw new Error("not implemented"); },
        verifyWebhook: async () => { throw new Error("not implemented"); },
        fetchTransaction: async () => { throw new Error("not implemented"); },
        ...overrides
    };
}

test("adapter contract requires checkout, webhook verification and transaction lookup", () => {
    assert.equal(assertProviderAdapter(makeAdapter(), "mtn_momo").id, "mtn_momo");
    assert.throws(() => assertProviderAdapter(makeAdapter("mtn_momo", { fetchTransaction: undefined }), "mtn_momo"), error => error.statusCode === 500);
});

test("adapter identity and payment method must match the selected provider", () => {
    assert.throws(() => assertProviderAdapter(makeAdapter("mtn_momo", { paymentMethod: "orange_money" }), "mtn_momo"), error => error.statusCode === 500);
});

test("all four payment provider flags are disabled unless set to exact true", () => {
    for (const [providerId, config] of Object.entries(PROVIDER_CONFIG)) {
        const adapters = { [providerId]: makeAdapter(providerId) };
        assert.throws(() => resolveProviderAdapter(providerId, adapters, {}), error => error.statusCode === 503);
        assert.throws(() => resolveProviderAdapter(providerId, adapters, { [config.enabledEnv]: "TRUE" }), error => error.statusCode === 503);
        assert.equal(resolveProviderAdapter(providerId, adapters, { [config.enabledEnv]: "true" }).id, providerId);
    }
});

test("enabled provider still requires a complete adapter and credentials", () => {
    assert.throws(() => resolveProviderAdapter("mtn_momo", {}, { NEXHOST_MTN_MOMO_ENABLED: "true" }), error => error.statusCode === 500);
    assert.throws(() => resolveProviderAdapter("mtn_momo", { mtn_momo: makeAdapter("mtn_momo", { isConfigured: () => false }) }, { NEXHOST_MTN_MOMO_ENABLED: "true" }), error => error.statusCode === 503);
});

test("bank and crypto use their own payment-method mappings", () => {
    assert.equal(assertProviderAdapter(makeAdapter("bank_transfer"), "bank_transfer").paymentMethod, "bank");
    assert.equal(assertProviderAdapter(makeAdapter("crypto_gateway"), "crypto_gateway").paymentMethod, "crypto");
});

test("unknown providers are rejected", () => {
    assert.throws(() => resolveProviderAdapter("manual_override", {}, {}), error => error.statusCode === 400);
});
