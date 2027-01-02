"use strict";

const crypto = require("node:crypto");
const { query } = require("../../database/postgres");
const billing = require("./payment-billing.service");

const PROVIDER = "crypto_manual";
const HASH_PATTERN = /^(0x)?[A-Za-z0-9]{20,120}$/;

function fail(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
}

function clean(value, maxLength) {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

// The receiving wallet comes from the server's environment only. Crypto orders are
// priced in USD, so a USD-pegged stablecoin such as USDT is paid 1:1 in minor units.
function instructions(env = process.env) {
    if (env.NEXHOST_CRYPTO_ENABLED !== "true") return null;
    const wallet = clean(env.NEXHOST_CRYPTO_WALLET_ADDRESS, 120);
    const asset = clean(env.NEXHOST_CRYPTO_ASSET, 20);
    const network = clean(env.NEXHOST_CRYPTO_NETWORK, 40);
    if (!wallet || !asset || !network || !/^[A-Za-z0-9]+$/.test(wallet)) return null;
    return { wallet, asset, network };
}

async function submitTransactionHash({ orderId, ownerId, transactionHash }) {
    const hash = clean(transactionHash, 120);
    if (!HASH_PATTERN.test(hash)) fail("Enter the transaction hash from your wallet.");
    const orderResult = await query(
        "SELECT id, payment_method, status FROM payment_orders WHERE id = $1 AND owner_id = $2",
        [orderId, ownerId]
    );
    const order = orderResult.rows[0];
    if (!order) fail("Payment order not found.", 404);
    if (order.payment_method !== "crypto") fail("This order is not a crypto payment.", 409);
    if (order.status !== "pending") fail("This order is no longer awaiting payment.", 409);
    const config = instructions();
    const networkAsset = config ? (config.asset + " on " + config.network).slice(0, 80) : null;
    const inserted = await query(
        `INSERT INTO payment_reconciliation_events
            (id, order_id, actor_id, payment_method, result, external_reference, network_asset, note)
         VALUES ($1, $2, $3, 'crypto', 'pending', $4, $5, $6)
         RETURNING id, result, created_at`,
        [crypto.randomUUID(), orderId, ownerId, hash, networkAsset,
            "Buyer submitted the transaction hash for review."]
    );
    return inserted.rows[0];
}

// Only an administrator calls this, after checking the transaction on a block explorer.
// The on-chain amount and the receiving wallet must match the order exactly.
async function confirmTransaction({ orderId, adminId, transactionHash, observedAmountMinor, note }) {
    const hash = clean(transactionHash, 120);
    const cleanNote = clean(note, 500);
    if (!HASH_PATTERN.test(hash)) fail("Enter the transaction hash from the block explorer.");
    if (!Number.isSafeInteger(observedAmountMinor) || observedAmountMinor < 0) {
        fail("Enter the amount received in minor units (cents for a USD order).");
    }
    if (cleanNote.length < 5) fail("Add a short note describing what the explorer shows.");

    const orderResult = await query(
        "SELECT id, amount_minor, currency, payment_method FROM payment_orders WHERE id = $1",
        [orderId]
    );
    const order = orderResult.rows[0];
    if (!order) fail("Payment order not found.", 404);
    if (order.payment_method !== "crypto") fail("This order is not a crypto payment.", 409);
    if (String(order.amount_minor) !== String(observedAmountMinor) || String(order.currency).trim() !== "USD") {
        fail("The amount on the explorer does not match this USD order. The order was not activated.", 409);
    }
    const config = instructions();
    const networkAsset = config ? (config.asset + " on " + config.network).slice(0, 80) : null;

    const settlement = await billing.applyVerifiedProviderPayment({
        verified: true,
        orderId,
        provider: PROVIDER,
        providerEventId: "confirm-" + orderId,
        providerReference: hash,
        amountMinor: observedAmountMinor,
        currency: "USD",
        paymentMethod: "crypto",
        safeMetadata: { confirmedBy: adminId, networkAsset: networkAsset || undefined }
    });

    await query(
        `INSERT INTO payment_reconciliation_events
            (id, order_id, actor_id, payment_method, result, external_reference,
             observed_amount_minor, observed_currency, network_asset, note)
         VALUES ($1, $2, $3, 'crypto', 'observed', $4, $5, 'USD', $6, $7)`,
        [crypto.randomUUID(), orderId, adminId, hash, observedAmountMinor, networkAsset, cleanNote]
    );
    return {
        duplicate: Boolean(settlement && settlement.duplicate),
        creditedToBalance: Boolean(settlement && settlement.creditedToBalance),
        reason: settlement?.reason || null
    };
}

module.exports = { instructions, submitTransactionHash, confirmTransaction };
