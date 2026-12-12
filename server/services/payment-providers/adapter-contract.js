"use strict";

const PROVIDER_CONFIG = Object.freeze({
    mtn_momo: Object.freeze({ paymentMethod: "mtn_momo", enabledEnv: "NEXHOST_MTN_MOMO_ENABLED" }),
    orange_money: Object.freeze({ paymentMethod: "orange_money", enabledEnv: "NEXHOST_ORANGE_MONEY_ENABLED" }),
    bank_transfer: Object.freeze({ paymentMethod: "bank", enabledEnv: "NEXHOST_BANK_TRANSFER_ENABLED" }),
    crypto_gateway: Object.freeze({ paymentMethod: "crypto", enabledEnv: "NEXHOST_CRYPTO_ENABLED" })
});

function providerError(message, statusCode = 503) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

// Each adapter must implement the exact server-side verification contract for its provider.
// No provider-specific endpoint, signature, status, or confirmation rules are assumed here.
function assertProviderAdapter(adapter, providerId) {
    const config = PROVIDER_CONFIG[providerId];
    if (!config) throw providerError("Unsupported payment provider.", 400);
    if (!adapter || adapter.id !== providerId || adapter.paymentMethod !== config.paymentMethod ||
        typeof adapter.isConfigured !== "function" ||
        typeof adapter.createCheckout !== "function" ||
        typeof adapter.verifyWebhook !== "function" ||
        typeof adapter.fetchTransaction !== "function") {
        throw providerError("Payment provider adapter does not satisfy the NEXHOST adapter contract.", 500);
    }
    return adapter;
}

// A provider is unavailable unless its own flag is exactly "true" and configuration is complete.
function resolveProviderAdapter(providerId, adapters, env = process.env) {
    const config = PROVIDER_CONFIG[providerId];
    if (!config) throw providerError("Unsupported payment provider.", 400);
    if (env[config.enabledEnv] !== "true") throw providerError("This payment provider is not enabled.");
    const adapter = assertProviderAdapter(adapters && adapters[providerId], providerId);
    let configured = false;
    try { configured = adapter.isConfigured() === true; } catch { configured = false; }
    if (!configured) throw providerError("Payment provider credentials or configuration are incomplete.");
    return adapter;
}

module.exports = { PROVIDER_CONFIG, assertProviderAdapter, resolveProviderAdapter };
