"use strict";

const crypto = require("node:crypto");

// Notch Pay covers MTN MoMo and Orange Money in Cameroon through one API.
// Two adapters are exported so each keeps its own NEXHOST payment method and
// enable flag, as the adapter contract requires.
const BASE_URL = "https://api.notchpay.co";
const CHANNELS = { mtn_momo: "cm.mtn", orange_money: "cm.orange" };
const PAYMENT_METHODS = { mtn_momo: "mtn_momo", orange_money: "orange_money" };
const FINAL_SUCCESS = "complete";
const SIGNATURE_HEADER = "x-notch-signature";

function adapterError(message, statusCode = 502) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

// Read keys from the environment. Live and test keys must never be mixed, so
// every key must carry the same mode.
// One settlement per Notch Pay payment: the event id is derived from the
// reference alone, so the webhook and the re-fetched transaction always agree.
function eventIdFor(reference) {
    return `notch-${reference}`.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 180);
}

function readKeys(env) {
    const publicKey = (env.NOTCH_PAY_PUBLIC_KEY || "").trim();
    const privateKey = (env.NOTCH_PAY_PRIVATE_KEY || "").trim();
    const hashKey = (env.NOTCH_PAY_HASH_KEY || "").trim();
    const mode = publicKey.startsWith("pk_test_") ? "test" : publicKey.startsWith("pk_live_") ? "live" : null;
    const complete = mode && privateKey.startsWith(`sk_${mode}_`) && (!hashKey || hashKey.startsWith(mode === "test" ? "hsk_test_" : "hsk_live_"));
    return { publicKey, privateKey, hashKey, mode, complete: Boolean(complete && hashKey) };
}

function createNotchPayAdapter(providerId, { env = process.env, fetchImpl = globalThis.fetch, baseUrl = BASE_URL, resolveOrder = null } = {}) {
    const channel = CHANNELS[providerId];
    if (!channel) throw new Error(`Unsupported Notch Pay channel for ${providerId}`);

    async function call(method, path, body) {
        const keys = readKeys(env);
        const response = await fetchImpl(`${baseUrl}${path}`, {
            method,
            headers: {
                Authorization: keys.publicKey,
                "X-Grant": keys.privateKey,
                "Content-Type": "application/json",
                Accept: "application/json"
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        });
        const json = await response.json().catch(() => null);
        if (!response.ok) throw adapterError(`Notch Pay request failed with status ${response.status}.`, 502);
        return json || {};
    }

    // Notch Pay does not echo our order ID back, so the order is found from our
    // own record of the reference. The provider must match this adapter.
    async function orderFor(reference, echoed) {
        if (typeof resolveOrder !== "function") return typeof echoed === "string" && echoed ? echoed : undefined;
        const found = await resolveOrder(reference);
        if (!found || found.provider !== providerId) return undefined;
        return found.orderId;
    }

    return {
        id: providerId,
        paymentMethod: PAYMENT_METHODS[providerId],

        isConfigured() {
            return readKeys(env).complete;
        },

        // Step 1 creates a payment reference for the order. Step 2 sends the
        // mobile money prompt to the customer's phone on the chosen channel.
        async createCheckout({ orderId, amountMinor, currency, phone, description, onReference }) {
            if (!/^\+237\d{9}$/.test(String(phone || ""))) {
                throw adapterError("Enter a Cameroon phone number in the form +237XXXXXXXXX.", 400);
            }
            const created = await call("POST", "/payments", {
                amount: Number(amountMinor),
                currency,
                description: String(description || "NEXHOST server").slice(0, 120),
                merchant_reference: orderId,
                phone
            });
            const reference = created?.transaction?.reference || created?.payment?.reference || created?.reference;
            if (typeof reference !== "string" || !reference) {
                throw adapterError("Notch Pay did not return a payment reference.", 502);
            }
            // Saved before the prompt is sent, so a timeout cannot lose a payment.
            if (onReference) await onReference(reference);
            await call("POST", `/payments/${encodeURIComponent(reference)}`, {
                channel,
                data: { phone }
            });
            return { providerReference: reference };
        },

        // Authenticates a webhook: HMAC SHA-256 of the raw body, hex-encoded,
        // compared with x-notch-signature using the webhook hash key.
        async verifyWebhook({ rawBody, headers }) {
            const keys = readKeys(env);
            const received = headers?.[SIGNATURE_HEADER];
            if (!keys.complete || typeof received !== "string" || !rawBody) {
                return { authentic: false };
            }
            const expected = crypto.createHmac("sha256", keys.hashKey)
                .update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody)))
                .digest("hex");
            const a = Buffer.from(expected);
            const b = Buffer.from(received.trim().toLowerCase());
            if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { authentic: false };

            // Only the references are taken from the payload. Amount and status
            // are re-read from Notch Pay by fetchTransaction before settlement.
            let payload;
            try { payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody)); }
            catch { return { authentic: false }; }
            const data = payload?.data || {};
            const providerReference = data.reference;
            if (typeof providerReference !== "string" || !providerReference) return { authentic: false };
            const orderId = await orderFor(providerReference, data.merchant_reference);
            if (!orderId) return { authentic: false };
            return { authentic: true, event: { orderId, providerEventId: eventIdFor(providerReference), providerReference } };
        },

        // Independently asks Notch Pay for the payment. Only "complete" counts.
        async fetchTransaction(reference) {
            const json = await call("GET", `/payments/${encodeURIComponent(reference)}`);
            const tx = json?.transaction || json?.payment || {};
            const settled = tx.status === FINAL_SUCCESS;
            return {
                settled,
                orderId: await orderFor(reference, tx.merchant_reference),
                providerEventId: typeof tx.reference === "string" && tx.reference ? eventIdFor(tx.reference) : undefined,
                providerReference: tx.reference,
                amountMinor: Number.isSafeInteger(Number(tx.amount)) ? Number(tx.amount) : undefined,
                currency: typeof tx.currency === "string" ? tx.currency.toUpperCase() : undefined,
                safeMetadata: { providerStatus: String(tx.status || "unknown").slice(0, 40) }
            };
        }
    };
}

function createNotchPayAdapters(options) {
    return {
        mtn_momo: createNotchPayAdapter("mtn_momo", options),
        orange_money: createNotchPayAdapter("orange_money", options)
    };
}

module.exports = { createNotchPayAdapter, createNotchPayAdapters, readKeys, CHANNELS, SIGNATURE_HEADER };
