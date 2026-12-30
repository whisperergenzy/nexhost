"use strict";

const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const { createNotchPayAdapters } = require("./payment-providers/notch-pay.adapter");
const { resolveProviderAdapter } = require("./payment-providers/adapter-contract");
const { processProviderWebhook } = require("./payment-providers/settlement-orchestrator");
const billing = require("./payment-billing.service");

function fail(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

// Notch Pay does not echo our order ID, so we find the order from the payment
// reference we saved at checkout. Returns null when we have no record of it.
async function findOrderByReference(reference) {
    if (typeof reference !== "string" || !reference || reference.length > 180) return null;
    const result = await query(
        `SELECT order_id, provider FROM payment_transactions
         WHERE provider_reference = $1 ORDER BY created_at DESC LIMIT 1`,
        [reference]
    );
    return result.rows[0] ? { orderId: result.rows[0].order_id, provider: result.rows[0].provider } : null;
}

function adaptersFor(env = process.env) {
    return createNotchPayAdapters({ env, resolveOrder: findOrderByReference });
}

// Starts a mobile money payment for one of the customer's pending orders. The
// order is locked while the provider is called, so a double tap cannot create
// two prompts. An existing open payment for the order is reused.
async function startMobileMoneyCheckout({ ownerId, orderId, provider, phone, env = process.env }) {
    const adapter = resolveProviderAdapter(provider, adaptersFor(env), env);
    if (typeof orderId !== "string" || !orderId || orderId.length > 100) throw fail("Invalid order.", 400);

    return withTransaction(async client => {
        const found = await client.query(
            `SELECT id, amount_minor, currency, status, payment_method, expires_at
             FROM payment_orders WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
            [orderId, ownerId]
        );
        const order = found.rows[0];
        if (!order) throw fail("Order not found.", 404);
        if (order.status !== "pending") throw fail("This order is no longer waiting for payment.", 409);
        if (order.expires_at && new Date(order.expires_at) <= new Date()) {
            throw fail("This order has expired. Create a new order.", 409);
        }
        if (order.payment_method !== adapter.paymentMethod) {
            throw fail("This order was created for a different payment method.", 400);
        }
        if (String(order.currency).trim() !== "XAF") throw fail("Mobile money payments are charged in XAF.", 400);

        const open = await client.query(
            `SELECT provider_reference FROM payment_transactions
             WHERE order_id = $1 AND provider = $2 AND status = 'pending' AND provider_reference IS NOT NULL
             ORDER BY created_at DESC LIMIT 1`,
            [orderId, provider]
        );
        if (open.rowCount) return { providerReference: open.rows[0].provider_reference, reused: true };

        const amountMinor = Number(order.amount_minor);
        const { providerReference } = await adapter.createCheckout({
            orderId, amountMinor, currency: "XAF", phone, description: "NEXHOST server"
        });
        await client.query(
            `INSERT INTO payment_transactions
                (id, order_id, provider, payment_method, amount_minor, currency, status, provider_reference)
             VALUES ($1, $2, $3, $4, $5, 'XAF', 'pending', $6)`,
            [crypto.randomUUID(), orderId, provider, adapter.paymentMethod, amountMinor, providerReference]
        );
        return { providerReference, reused: false, amountMinor };
    });
}

// Handles a Notch Pay webhook. The payload is read only to choose which adapter
// checks it; the adapter then verifies the signature and the provider re-reads
// the payment before anything is settled.
async function handleNotchPayWebhook({ rawBody, headers, env = process.env }) {
    let reference;
    try {
        reference = JSON.parse(rawBody.toString("utf8"))?.data?.reference;
    } catch {
        throw fail("Webhook body is not valid JSON.", 400);
    }
    const found = await findOrderByReference(reference);
    if (!found) throw fail("Unknown payment reference.", 404);
    const adapter = resolveProviderAdapter(found.provider, adaptersFor(env), env);
    await processProviderWebhook({ adapter, rawBody, headers, settlementService: billing });
    return { success: true };
}

module.exports = { startMobileMoneyCheckout, handleNotchPayWebhook, findOrderByReference };
