"use strict";

function fail(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
}

function same(a, b) { return String(a) === String(b); }

/**
 * Provider-neutral webhook pipeline.
 * verifyWebhook({ rawBody, headers }) must authenticate the message and return
 * { authentic: true, event: { orderId, providerEventId, providerReference } }.
 * fetchTransaction(reference) must independently retrieve provider state and
 * return normalized settlement fields, including settled: true.
 * Provider adapters map their documented final statuses into this normalized
 * contract. Webhook payload amounts and statuses are never trusted alone.
 */
async function processProviderWebhook({ adapter, rawBody, headers, settlementService }) {
    if (!adapter || typeof adapter.verifyWebhook !== "function" ||
        typeof adapter.fetchTransaction !== "function" ||
        typeof adapter.id !== "string" || typeof adapter.paymentMethod !== "string") {
        fail("A valid provider adapter is required.", 500);
    }
    if (!settlementService ||
        typeof settlementService.applyVerifiedProviderPayment !== "function") {
        fail("A trusted settlement service is required.", 500);
    }

    const verifiedMessage = await adapter.verifyWebhook({ rawBody, headers });
    if (!verifiedMessage || verifiedMessage.authentic !== true ||
        !verifiedMessage.event || typeof verifiedMessage.event !== "object") {
        fail("Provider webhook authenticity could not be verified.", 403);
    }

    const event = verifiedMessage.event;
    if (typeof event.orderId !== "string" || !event.orderId ||
        typeof event.providerEventId !== "string" || !event.providerEventId ||
        typeof event.providerReference !== "string" || !event.providerReference) {
        fail("Authenticated provider event is missing required references.");
    }

    const transaction = await adapter.fetchTransaction(event.providerReference);
    if (!transaction || transaction.settled !== true) {
        fail("Provider has not independently confirmed a settled payment.", 409);
    }
    if (!same(transaction.orderId, event.orderId) ||
        !same(transaction.providerEventId, event.providerEventId) ||
        !same(transaction.providerReference, event.providerReference)) {
        fail("Provider transaction does not match the authenticated webhook event.", 409);
    }

    return settlementService.applyVerifiedProviderPayment({
        ...transaction, provider: adapter.id, paymentMethod: adapter.paymentMethod, verified: true
    });
}

module.exports = { processProviderWebhook };
