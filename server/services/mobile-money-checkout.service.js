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

// Starts a mobile money payment for one of the customer's pending orders. A claim row
// is committed first, so a double tap cannot create two prompts, and the provider is
// called outside the transaction so its reference is saved even if a later step fails.
async function startMobileMoneyCheckout({ ownerId, orderId, provider, phone, env = process.env }) {
    const adapter = resolveProviderAdapter(provider, adaptersFor(env), env);
    if (typeof orderId !== "string" || !orderId || orderId.length > 100) throw fail("Invalid order.", 400);

    const claim = await withTransaction(async client => {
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

        await client.query(
            `DELETE FROM payment_transactions
             WHERE order_id = $1 AND status = 'pending' AND provider_reference IS NULL
               AND created_at < CURRENT_TIMESTAMP - INTERVAL '2 minutes'`,
            [orderId]
        );
        const open = await client.query(
            `SELECT provider_reference FROM payment_transactions
             WHERE order_id = $1 AND provider = $2 AND status = 'pending'
             ORDER BY created_at DESC LIMIT 1`,
            [orderId, provider]
        );
        if (open.rowCount) {
            if (!open.rows[0].provider_reference) throw fail("This payment is already being started. Check your phone.", 409);
            return { reference: open.rows[0].provider_reference };
        }
        const id = crypto.randomUUID();
        const amountMinor = Number(order.amount_minor);
        await client.query(
            `INSERT INTO payment_transactions
                (id, order_id, provider, payment_method, amount_minor, currency, status)
             VALUES ($1, $2, $3, $4, $5, 'XAF', 'pending')`,
            [id, orderId, provider, adapter.paymentMethod, amountMinor]
        );
        return { id, amountMinor };
    });
    if (claim.reference) return { providerReference: claim.reference, reused: true };

    let saved = null;
    const saveReference = async reference => {
        if (saved) return;
        await query(
            "UPDATE payment_transactions SET provider_reference = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            [claim.id, reference]
        );
        saved = reference;
    };
    try {
        const { providerReference } = await adapter.createCheckout({
            orderId, amountMinor: claim.amountMinor, currency: "XAF", phone,
            description: "NEXHOST server", onReference: saveReference
        });
        await saveReference(providerReference);
        return { providerReference, reused: false, amountMinor: claim.amountMinor };
    } catch (error) {
        // With a reference the prompt may have reached the phone, so the record stays
        // findable by the webhook and the recheck. The customer can still try again.
        await query(
            saved
                ? "UPDATE payment_transactions SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = $1"
                : "DELETE FROM payment_transactions WHERE id = $1",
            [claim.id]
        );
        throw error;
    }
}

// Asks Notch Pay about recent unsettled payments, in case a webhook never arrived.
async function reconcileMobileMoneyPayments({ env = process.env, limit = 20 } = {}) {
    const due = await query(
        `SELECT t.id, t.provider, t.provider_reference FROM payment_transactions t
         WHERE t.provider IN ('mtn_momo','orange_money') AND t.status IN ('pending','failed')
           AND t.provider_reference IS NOT NULL
           AND t.created_at > CURRENT_TIMESTAMP - INTERVAL '7 days'
           AND NOT EXISTS (SELECT 1 FROM payment_transactions s
                WHERE s.provider = t.provider AND s.provider_reference = t.provider_reference AND s.status = 'succeeded')
         ORDER BY t.updated_at ASC LIMIT $1`,
        [limit]
    );
    let settled = 0;
    for (const row of due.rows) {
        try {
            await query("UPDATE payment_transactions SET updated_at = CURRENT_TIMESTAMP WHERE id = $1", [row.id]);
            const adapter = resolveProviderAdapter(row.provider, adaptersFor(env), env);
            const transaction = await adapter.fetchTransaction(row.provider_reference);
            if (transaction.settled !== true || transaction.providerReference !== row.provider_reference) continue;
            await billing.applyVerifiedProviderPayment({
                ...transaction, provider: adapter.id, paymentMethod: adapter.paymentMethod, verified: true
            });
            settled += 1;
        } catch (error) {
            console.error("[MOBILE MONEY RECHECK]", error.message);
        }
    }
    return { checked: due.rowCount, settled };
}

let timer = null;
let busy = false;

function startReconciliation() {
    if (timer) return;
    const run = async () => {
        if (busy) return;
        busy = true;
        try { await reconcileMobileMoneyPayments(); }
        catch (error) { console.error("[MOBILE MONEY RECHECK]", error.message); }
        finally { busy = false; }
    };
    timer = setInterval(run, 2 * 60 * 1000);
    timer.unref();
    run();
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

module.exports = { startMobileMoneyCheckout, reconcileMobileMoneyPayments, startReconciliation, handleNotchPayWebhook, findOrderByReference };
