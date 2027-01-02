"use strict";

const crypto = require("node:crypto");
const { query } = require("../../database/postgres");
const billing = require("./payment-billing.service");

const PROVIDER = "bank_transfer";
const REFERENCE_PATTERN = /^[A-Za-z0-9._:/+ -]+$/;

function fail(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
}

function clean(value, maxLength) {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

// Bank details come from the server's environment, never from the database or the
// browser. Without complete details, bank transfer shows no account to pay into.
function instructions(env = process.env) {
    if (env.NEXHOST_BANK_TRANSFER_ENABLED !== "true") return null;
    const bankName = clean(env.NEXHOST_BANK_NAME, 120);
    const accountName = clean(env.NEXHOST_BANK_ACCOUNT_NAME, 120);
    const accountNumber = clean(env.NEXHOST_BANK_ACCOUNT_NUMBER, 60);
    if (!bankName || !accountName || !accountNumber) return null;
    return {
        bankName,
        accountName,
        accountNumber,
        swift: clean(env.NEXHOST_BANK_SWIFT, 20) || null
    };
}

// The buyer reports the reference they typed on their transfer. This is recorded as
// evidence only; it never activates anything.
async function submitTransferReference({ orderId, ownerId, transferReference }) {
    const reference = clean(transferReference, 180);
    if (reference.length < 4 || !REFERENCE_PATTERN.test(reference)) {
        fail("Enter the reference shown on your bank transfer (letters, numbers and . _ : / + - only).");
    }
    const orderResult = await query(
        "SELECT id, payment_method, status FROM payment_orders WHERE id = $1 AND owner_id = $2",
        [orderId, ownerId]
    );
    const order = orderResult.rows[0];
    if (!order) fail("Payment order not found.", 404);
    if (order.payment_method !== "bank") fail("This order is not a bank transfer.", 409);
    if (order.status !== "pending") fail("This order is no longer awaiting payment.", 409);

    const inserted = await query(
        `INSERT INTO payment_reconciliation_events
            (id, order_id, actor_id, payment_method, result, external_reference, note)
         VALUES ($1, $2, $3, 'bank', 'pending', $4, $5)
         RETURNING id, result, created_at`,
        [crypto.randomUUID(), orderId, ownerId, reference,
            "Buyer submitted the transfer reference for review."]
    );
    return inserted.rows[0];
}

// Only an administrator calls this, after checking the bank statement. The amount
// and currency must match the order exactly; otherwise nothing is activated.
async function confirmTransfer({ orderId, adminId, transferReference, observedAmountMinor, observedCurrency, note }) {
    const reference = clean(transferReference, 180);
    const cleanNote = clean(note, 500);
    const currency = clean(observedCurrency, 3).toUpperCase();
    if (!reference || !REFERENCE_PATTERN.test(reference)) fail("Enter the bank transfer reference from the statement.");
    if (!Number.isSafeInteger(observedAmountMinor) || observedAmountMinor < 0) fail("Enter the amount received, in minor units.");
    if (!/^[A-Z]{3}$/.test(currency)) fail("Enter a three-letter currency code.");
    if (cleanNote.length < 5) fail("Add a short note describing the statement entry.");

    const orderResult = await query(
        "SELECT id, amount_minor, currency, payment_method FROM payment_orders WHERE id = $1",
        [orderId]
    );
    const order = orderResult.rows[0];
    if (!order) fail("Payment order not found.", 404);
    if (order.payment_method !== "bank") fail("This order is not a bank transfer.", 409);
    if (String(order.amount_minor) !== String(observedAmountMinor) || String(order.currency).trim() !== currency) {
        fail("The amount or currency on the statement does not match this order. The order was not activated.", 409);
    }

    const settlement = await billing.applyVerifiedProviderPayment({
        verified: true,
        orderId,
        provider: PROVIDER,
        providerEventId: "confirm-" + orderId,
        providerReference: reference,
        amountMinor: observedAmountMinor,
        currency,
        paymentMethod: "bank",
        safeMetadata: { confirmedBy: adminId }
    });

    await query(
        `INSERT INTO payment_reconciliation_events
            (id, order_id, actor_id, payment_method, result, external_reference,
             observed_amount_minor, observed_currency, note)
         VALUES ($1, $2, $3, 'bank', 'observed', $4, $5, $6, $7)`,
        [crypto.randomUUID(), orderId, adminId, reference, observedAmountMinor, currency, cleanNote]
    );
    return {
        duplicate: Boolean(settlement && settlement.duplicate),
        creditedToBalance: Boolean(settlement && settlement.creditedToBalance),
        reason: settlement?.reason || null
    };
}

module.exports = { instructions, submitTransferReference, confirmTransfer };
