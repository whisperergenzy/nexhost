const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");

const PAYMENT_METHODS = Object.freeze([
    "mtn_momo",
    "orange_money",
    "bank",
    "crypto"
]);

async function listPlans() {
    const result = await query(
        `SELECT id, name, description, amount_minor, currency, billing_interval,
                server_limit, running_server_limit, storage_limit_bytes,
                features, allowed_payment_methods
         FROM payment_plans
         WHERE is_active = TRUE
         ORDER BY sort_order ASC, amount_minor ASC, name ASC`
    );
    return result.rows;
}

async function createPlan({ id, name, description, amountMinor, currency, billingInterval, serverLimit, runningServerLimit, storageLimitBytes, allowedPaymentMethods }) {
    const cleanId = String(id || "").trim().toLowerCase();
    const cleanName = String(name || "").trim();
    const cleanCurrency = String(currency || "XAF").trim().toUpperCase();
    if (!/^[a-z0-9][a-z0-9-]{2,49}$/.test(cleanId) ||
        !cleanName || cleanName.length > 80 ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 0 ||
        !/^[A-Z]{3}$/.test(cleanCurrency) ||
        !["monthly", "yearly", "one_time", "free"].includes(billingInterval) ||
        !Number.isInteger(serverLimit) || serverLimit < 0 || serverLimit > 10000 ||
        !Number.isInteger(runningServerLimit) || runningServerLimit < 0 || runningServerLimit > 10000 ||
        !Number.isSafeInteger(storageLimitBytes) || storageLimitBytes < 0 ||
        !Array.isArray(allowedPaymentMethods) ||
        allowedPaymentMethods.some(method => !PAYMENT_METHODS.includes(method))) {
        const error = new Error("Plan details are invalid. Check the ID, name, price, currency, billing interval and limits.");
        error.statusCode = 400;
        throw error;
    }
    if (billingInterval === "free" && amountMinor !== 0) {
        const error = new Error("Free plans must have a zero price.");
        error.statusCode = 400;
        throw error;
    }
    const result = await query(
        `INSERT INTO payment_plans
            (id, name, description, amount_minor, currency, billing_interval,
             server_limit, running_server_limit, storage_limit_bytes, allowed_payment_methods)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
         RETURNING id, name, description, amount_minor, currency, billing_interval,
                   server_limit, running_server_limit, storage_limit_bytes,
                   allowed_payment_methods, is_active`,
        [cleanId, cleanName, String(description || "").slice(0, 500), amountMinor,
            cleanCurrency, billingInterval, serverLimit, runningServerLimit,
            storageLimitBytes, JSON.stringify(allowedPaymentMethods)]
    );
    return result.rows[0];
}

async function setPlanActive(planId, isActive) {
    if (typeof isActive !== "boolean") {
        const error = new Error("isActive must be true or false.");
        error.statusCode = 400;
        throw error;
    }
    const result = await query(
        `UPDATE payment_plans SET is_active = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING id, name, is_active`,
        [planId, isActive]
    );
    if (!result.rowCount) {
        const error = new Error("Plan not found.");
        error.statusCode = 404;
        throw error;
    }
    return result.rows[0];
}

async function createOrder({ ownerId, planId, paymentMethod, idempotencyKey }) {
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
        const error = new Error("Unsupported payment method.");
        error.statusCode = 400;
        throw error;
    }
    if (typeof idempotencyKey !== "string" ||
        !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
        const error = new Error("A valid idempotency key is required.");
        error.statusCode = 400;
        throw error;
    }

    return withTransaction(async client => {
        const planResult = await client.query(
            `SELECT id, name, amount_minor, currency, allowed_payment_methods
             FROM payment_plans
             WHERE id = $1 AND is_active = TRUE
             FOR SHARE`,
            [planId]
        );
        if (!planResult.rowCount) {
            const error = new Error("The selected plan is unavailable.");
            error.statusCode = 404;
            throw error;
        }

        const plan = planResult.rows[0];
        const allowedMethods = Array.isArray(plan.allowed_payment_methods)
            ? plan.allowed_payment_methods
            : [];
        if (!allowedMethods.includes(paymentMethod)) {
            const error = new Error("This payment method is not available for the selected plan.");
            error.statusCode = 400;
            throw error;
        }

        const inserted = await client.query(
            `INSERT INTO payment_orders
                (id, owner_id, plan_id, plan_name, amount_minor, currency,
                 payment_method, idempotency_key, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP + INTERVAL '30 minutes')
             ON CONFLICT (owner_id, idempotency_key) DO NOTHING
             RETURNING id, plan_id, plan_name, amount_minor, currency,
                       payment_method, status, expires_at, created_at`,
            [crypto.randomUUID(), ownerId, plan.id, plan.name,
                plan.amount_minor, plan.currency, paymentMethod, idempotencyKey]
        );

        if (inserted.rowCount) return { order: inserted.rows[0], reused: false };

        const existing = await client.query(
            `SELECT id, plan_id, plan_name, amount_minor, currency,
                    payment_method, status, expires_at, created_at
             FROM payment_orders
             WHERE owner_id = $1 AND idempotency_key = $2`,
            [ownerId, idempotencyKey]
        );
        const order = existing.rows[0];
        if (!order || order.plan_id !== planId || order.payment_method !== paymentMethod) {
            const error = new Error("The idempotency key has already been used for a different order.");
            error.statusCode = 409;
            throw error;
        }
        return { order, reused: true };
    });
}

async function listOrders(ownerId) {
    const result = await query(
        `SELECT id, plan_name, amount_minor, currency, payment_method,
                status, expires_at, paid_at, created_at
         FROM payment_orders
         WHERE owner_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [ownerId]
    );
    return result.rows;
}

async function listPaymentReconciliation({ status = "all", paymentMethod = "all", limit = 100 } = {}) {
    const allowedStatuses = new Set(["all", "pending", "paid", "failed", "expired", "cancelled"]);
    const allowedMethods = new Set(["all", "bank", "crypto", "mtn_momo", "orange_money"]);
    if (!allowedStatuses.has(status) || !allowedMethods.has(paymentMethod)) {
        const error = new Error("Invalid reconciliation filter.");
        error.statusCode = 400;
        throw error;
    }
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 100;
    const result = await query(
        `SELECT o.id, o.owner_id, o.plan_name, o.amount_minor, o.currency,
                o.payment_method, o.status, o.expires_at, o.paid_at, o.created_at,
                t.id AS transaction_id, t.provider, t.provider_reference,
                t.status AS transaction_status, t.verified_at
         FROM payment_orders o
         LEFT JOIN LATERAL (
             SELECT id, provider, provider_reference, status, verified_at
             FROM payment_transactions
             WHERE order_id = o.id
             ORDER BY created_at DESC
             LIMIT 1
         ) t ON TRUE
         WHERE ($1 = 'all' OR o.status = $1)
           AND ($2 = 'all' OR o.payment_method = $2)
         ORDER BY
             CASE WHEN o.status = 'pending' THEN 0 ELSE 1 END,
             o.created_at DESC
         LIMIT $3`,
        [status, paymentMethod, safeLimit]
    );
    return result.rows;
}

const RECONCILIATION_RESULTS = Object.freeze([
    "observed", "not_found", "pending",
    "amount_mismatch", "reference_mismatch", "needs_follow_up"
]);

async function recordReconciliationObservation({
    orderId, actorId, paymentMethod, result,
    externalReference = null, observedAmountMinor = null,
    observedCurrency = null, networkAsset = null, note
}) {
    const cleanReference = typeof externalReference === "string" ? externalReference.trim() : "";
    const cleanCurrency = typeof observedCurrency === "string" ? observedCurrency.trim().toUpperCase() : "";
    const cleanNetworkAsset = typeof networkAsset === "string" ? networkAsset.trim() : "";
    const cleanNote = typeof note === "string" ? note.trim() : "";

    if (typeof orderId !== "string" || !orderId ||
        typeof actorId !== "string" || !actorId ||
        !["bank", "crypto"].includes(paymentMethod) ||
        !RECONCILIATION_RESULTS.includes(result) ||
        !cleanNote || cleanNote.length < 5 || cleanNote.length > 500 ||
        (externalReference !== null && externalReference !== undefined && typeof externalReference !== "string") ||
        (observedCurrency !== null && observedCurrency !== undefined && typeof observedCurrency !== "string") ||
        (networkAsset !== null && networkAsset !== undefined && typeof networkAsset !== "string") ||
        cleanReference.length > 180 ||
        (cleanReference && !/^[A-Za-z0-9._:/+-]+$/.test(cleanReference)) ||
        (observedAmountMinor !== null && (!Number.isSafeInteger(observedAmountMinor) || observedAmountMinor < 0)) ||
        (cleanCurrency && !/^[A-Z]{3}$/.test(cleanCurrency)) ||
        cleanNetworkAsset.length > 80 ||
        (paymentMethod === "bank" && cleanNetworkAsset) ||
        (result === "observed" && !cleanReference)) {
        const error = new Error("Reconciliation observation details are invalid.");
        error.statusCode = 400;
        throw error;
    }

    return withTransaction(async client => {
        const orderResult = await client.query(
            `SELECT id, payment_method
             FROM payment_orders
             WHERE id = $1
             FOR SHARE`,
            [orderId]
        );
        const order = orderResult.rows[0];
        if (!order) {
            const error = new Error("Payment order not found.");
            error.statusCode = 404;
            throw error;
        }
        if (order.payment_method !== paymentMethod) {
            const error = new Error("Observation method does not match the payment order.");
            error.statusCode = 409;
            throw error;
        }

        const inserted = await client.query(
            `INSERT INTO payment_reconciliation_events
                (id, order_id, actor_id, payment_method, result, external_reference,
                 observed_amount_minor, observed_currency, network_asset, note)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING id, order_id, actor_id, payment_method, result,
                       external_reference, observed_amount_minor, observed_currency,
                       network_asset, note, created_at`,
            [crypto.randomUUID(), orderId, actorId, paymentMethod, result,
                cleanReference || null, observedAmountMinor, cleanCurrency || null,
                cleanNetworkAsset || null, cleanNote]
        );
        return inserted.rows[0];
    });
}

async function listReconciliationObservations(orderId) {
    if (typeof orderId !== "string" || !orderId) {
        const error = new Error("A valid payment order is required.");
        error.statusCode = 400;
        throw error;
    }
    const result = await query(
        `SELECT id, order_id, actor_id, payment_method, result,
                external_reference, observed_amount_minor, observed_currency,
                network_asset, note, created_at
         FROM payment_reconciliation_events
         WHERE order_id = $1
         ORDER BY created_at DESC
         LIMIT 100`,
        [orderId]
    );
    return result.rows;
}

async function getCurrentSubscription(ownerId) {
    const result = await query(
        `SELECT s.id, s.status, s.starts_at, s.ends_at,
                s.cancel_at_period_end, p.id AS plan_id, p.name AS plan_name
         FROM subscriptions s
         JOIN payment_plans p ON p.id = s.plan_id
         WHERE s.owner_id = $1
           AND s.status IN ('trialing', 'active', 'past_due')
           AND (s.ends_at IS NULL OR s.ends_at > CURRENT_TIMESTAMP)
         ORDER BY s.created_at DESC
         LIMIT 1`,
        [ownerId]
    );
    return result.rows[0] || null;
}

/**
 * Apply a provider payment only after a trusted provider adapter has verified
 * its signature/authenticity and fetched the final settled transaction directly
 * from the provider. This function is intentionally not exposed as an HTTP
 * controller or client-callable route.
 */
async function applyVerifiedProviderPayment(verification) {
    if (!verification || verification.verified !== true) {
        const error = new Error("A verified provider settlement is required.");
        error.statusCode = 403;
        throw error;
    }

    const {
        orderId, provider, providerEventId, providerReference,
        amountMinor, currency, paymentMethod, safeMetadata = {}
    } = verification;

    if (typeof orderId !== "string" || !orderId ||
        typeof provider !== "string" || !/^[a-z0-9_-]{2,40}$/.test(provider) ||
        typeof providerEventId !== "string" || !/^[A-Za-z0-9._:-]{1,180}$/.test(providerEventId) ||
        typeof providerReference !== "string" || !providerReference.trim() ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 0 ||
        typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
        !PAYMENT_METHODS.includes(paymentMethod) ||
        !safeMetadata || typeof safeMetadata !== "object" || Array.isArray(safeMetadata)) {
        const error = new Error("Verified settlement details are invalid.");
        error.statusCode = 400;
        throw error;
    }

    const safeJson = JSON.stringify(safeMetadata);
    if (safeJson.length > 4000) {
        const error = new Error("Payment metadata exceeds the allowed size.");
        error.statusCode = 400;
        throw error;
    }

    return withTransaction(async client => {
        const orderResult = await client.query(
            `SELECT o.*, p.billing_interval
             FROM payment_orders o
             JOIN payment_plans p ON p.id = o.plan_id
             WHERE o.id = $1
             FOR UPDATE OF o`,
            [orderId]
        );
        const order = orderResult.rows[0];
        if (!order) {
            const error = new Error("Payment order not found.");
            error.statusCode = 404;
            throw error;
        }

        if (String(order.amount_minor) !== String(amountMinor) ||
            String(order.currency).trim() !== currency ||
            order.payment_method !== paymentMethod) {
            const error = new Error("Verified payment does not match the order amount, currency or payment method.");
            error.statusCode = 409;
            throw error;
        }

        const existingEvent = await client.query(
            `SELECT order_id, amount_minor, currency
             FROM payment_transactions
             WHERE provider = $1 AND provider_event_id = $2
             LIMIT 1`,
            [provider, providerEventId]
        );
        if (existingEvent.rowCount) {
            const event = existingEvent.rows[0];
            if (event.order_id !== orderId ||
                String(event.amount_minor) !== String(amountMinor) ||
                String(event.currency).trim() !== currency) {
                const error = new Error("Provider event has already been used for a different payment.");
                error.statusCode = 409;
                throw error;
            }
            return { duplicate: true, subscriptionId: order.subscription_id || null };
        }

        if (order.status !== "pending" || (order.expires_at && new Date(order.expires_at) <= new Date())) {
            const error = new Error("This order is no longer payable.");
            error.statusCode = 409;
            throw error;
        }
        if (order.billing_interval === "free") {
            const error = new Error("Free plans cannot be activated through payment settlement.");
            error.statusCode = 409;
            throw error;
        }

        const transactionId = crypto.randomUUID();
        const transactionInsert = await client.query(
            `INSERT INTO payment_transactions
                (id, order_id, provider, payment_method, amount_minor, currency,
                 status, provider_reference, provider_event_id, safe_metadata, verified_at)
             VALUES ($1,$2,$3,$4,$5,$6,'succeeded',$7,$8,$9::jsonb,CURRENT_TIMESTAMP)
             ON CONFLICT (provider, provider_event_id)
             WHERE provider_event_id IS NOT NULL
             DO NOTHING
             RETURNING id`,
            [transactionId, orderId, provider, paymentMethod, amountMinor, currency,
                providerReference.trim().slice(0, 180), providerEventId, safeJson]
        );
        if (!transactionInsert.rowCount) {
            const collision = await client.query(
                `SELECT order_id, amount_minor, currency
                 FROM payment_transactions
                 WHERE provider = $1 AND provider_event_id = $2`,
                [provider, providerEventId]
            );
            const event = collision.rows[0];
            if (event && event.order_id === orderId &&
                String(event.amount_minor) === String(amountMinor) &&
                String(event.currency).trim() === currency) {
                return { duplicate: true, subscriptionId: order.subscription_id || null };
            }
            const error = new Error("Provider event has already been used for a different payment.");
            error.statusCode = 409;
            throw error;
        }

        // Keep subscription history, but end the previous entitlement at the
        // exact transition point before inserting the new active subscription.
        await client.query(
            `UPDATE subscriptions
             SET status = 'expired', ends_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE owner_id = $1 AND status IN ('trialing', 'active', 'past_due')
               AND (ends_at IS NULL OR ends_at > CURRENT_TIMESTAMP)`,
            [order.owner_id]
        );

        const subscriptionId = crypto.randomUUID();
        const subscriptionResult = await client.query(
            `INSERT INTO subscriptions
                (id, owner_id, plan_id, order_id, status, starts_at, ends_at)
             VALUES (
                $1, $2, $3, $4, 'active', CURRENT_TIMESTAMP,
                CASE
                    WHEN $5 = 'monthly' THEN CURRENT_TIMESTAMP + INTERVAL '1 month'
                    WHEN $5 = 'yearly' THEN CURRENT_TIMESTAMP + INTERVAL '1 year'
                    ELSE NULL
                END
             )
             RETURNING id, status, starts_at, ends_at`,
            [subscriptionId, order.owner_id, order.plan_id, order.id, order.billing_interval]
        );

        await client.query(
            `UPDATE payment_orders
             SET status = 'paid', paid_at = CURRENT_TIMESTAMP,
                 subscription_id = $2, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [orderId, subscriptionId]
        );

        return {
            duplicate: false,
            transactionId,
            subscription: subscriptionResult.rows[0]
        };
    }, { isolationLevel: "SERIALIZABLE" });
}

module.exports = {
    PAYMENT_METHODS,
    listPlans,
    createPlan,
    setPlanActive,
    createOrder,
    listOrders,
    listPaymentReconciliation,
    recordReconciliationObservation,
    listReconciliationObservations,
    getCurrentSubscription,
    applyVerifiedProviderPayment
};
