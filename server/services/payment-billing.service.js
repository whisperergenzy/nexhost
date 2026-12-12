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

        const receiptNumber = `NEX-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
        const receiptData = {
            receiptNumber,
            orderId,
            transactionId,
            ownerId: order.owner_id,
            planName: order.plan_name,
            amountMinor,
            currency,
            paymentMethod,
            providerReference: providerReference.trim().slice(0, 180),
            paidAt: new Date().toISOString()
        };
        await client.query(
            `INSERT INTO payment_receipts
                (id, receipt_number, owner_id, order_id, transaction_id,
                 amount_minor, currency, receipt_data)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
             ON CONFLICT (order_id) DO NOTHING`,
            [crypto.randomUUID(), receiptNumber, order.owner_id, orderId,
                transactionId, amountMinor, currency, JSON.stringify(receiptData)]
        );

        return {
            duplicate: false,
            transactionId,
            subscription: subscriptionResult.rows[0]
        };
    }, { isolationLevel: "SERIALIZABLE" });
}



async function createServerProduct({ id, name, description, cpuCores, memoryMb, includedStorageBytes, amountMinor, sortOrder = 0 }) {
    const cleanId = String(id || "").trim().toLowerCase();
    const cleanName = String(name || "").trim();
    if (!/^[a-z0-9][a-z0-9-]{2,49}$/.test(cleanId) ||
        !cleanName || cleanName.length > 80 ||
        typeof cpuCores !== "number" || !Number.isFinite(cpuCores) || cpuCores <= 0 || cpuCores > 64 ||
        !Number.isInteger(memoryMb) || memoryMb < 64 || memoryMb > 65536 ||
        !Number.isSafeInteger(includedStorageBytes) || includedStorageBytes < 0 ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 0 ||
        !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 100000) {
        throw billingError(400, "Server product details are invalid.");
    }
    const result = await query(
        `INSERT INTO server_products
            (id, name, description, cpu_cores, memory_mb, included_storage_bytes,
             base_amount_minor, base_currency, billing_interval, is_active, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'USD','monthly',FALSE,$8)
         RETURNING id, name, description, cpu_cores, memory_mb,
                   included_storage_bytes, base_amount_minor, base_currency,
                   billing_interval, is_active, sort_order`,
        [cleanId, cleanName, String(description || "").slice(0, 500), cpuCores,
            memoryMb, includedStorageBytes, amountMinor, sortOrder]
    );
    return result.rows[0];
}

async function setRegionalServerPrice({ productId, countryCode, currency, amountMinor, isActive = true }) {
    const country = String(countryCode || "").trim().toUpperCase();
    const code = String(currency || "").trim().toUpperCase();
    if (typeof productId !== "string" || !productId ||
        !/^[A-Z]{2}$/.test(country) || !/^[A-Z]{3}$/.test(code) ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 0 ||
        typeof isActive !== "boolean") {
        throw billingError(400, "Regional price details are invalid.");
    }
    const result = await query(
        `INSERT INTO regional_server_prices
            (id, product_id, country_code, currency, amount_minor, is_active)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (product_id, country_code, currency)
         DO UPDATE SET amount_minor = EXCLUDED.amount_minor,
                       is_active = EXCLUDED.is_active,
                       updated_at = CURRENT_TIMESTAMP
         RETURNING id, product_id, country_code, currency, amount_minor, is_active`,
        [crypto.randomUUID(), productId, country, code, amountMinor, isActive]
    );
    return result.rows[0];
}

async function setServerProductActive(productId, isActive) {
    if (typeof isActive !== "boolean") throw billingError(400, "isActive must be true or false.");
    const result = await query(
        `UPDATE server_products SET is_active = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING id, name, is_active`,
        [productId, isActive]
    );
    if (!result.rowCount) throw billingError(404, "Server product not found.");
    return result.rows[0];
}

function billingError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

async function listServerProducts({ countryCode = "US", currency = "USD", paymentMethod = "bank" } = {}) {
    const country = String(countryCode).trim().toUpperCase();
    const selectedCurrency = String(currency).trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country) || !/^[A-Z]{3}$/.test(selectedCurrency) ||
        !PAYMENT_METHODS.includes(paymentMethod)) {
        throw billingError(400, "Country, currency or payment method is invalid.");
    }
    const cameroonMobileMoney = country === "CM" && ["mtn_momo", "orange_money"].includes(paymentMethod);
    if ((selectedCurrency === "XAF" && !cameroonMobileMoney) ||
        (cameroonMobileMoney && selectedCurrency !== "XAF")) {
        throw billingError(400, "XAF is displayed only when MTN Mobile Money Cameroon or Orange Money Cameroon is selected.");
    }
    const result = await query(
        `SELECT p.id, p.name, p.description, p.cpu_cores, p.memory_mb,
                p.included_storage_bytes, p.base_amount_minor,
                p.base_currency, p.billing_interval,
                COALESCE(r.amount_minor, p.base_amount_minor) AS amount_minor,
                COALESCE(r.currency, p.base_currency) AS currency,
                (r.id IS NOT NULL) AS regional_price
         FROM server_products p
         LEFT JOIN regional_server_prices r
           ON r.product_id = p.id
          AND r.country_code = $1
          AND r.currency = $2
          AND r.is_active = TRUE
         WHERE p.is_active = TRUE
           AND ($2 = p.base_currency OR r.id IS NOT NULL)
         ORDER BY p.sort_order, p.base_amount_minor, p.name`,
        [country, selectedCurrency]
    );
    return result.rows;
}

async function listServerSubscriptions(ownerId) {
    const result = await query(
        `SELECT ss.id, ss.server_id, s.name AS server_name, ss.product_id,
                p.name AS product_name, p.cpu_cores, p.memory_mb,
                p.included_storage_bytes, ss.status, ss.currency,
                ss.amount_minor, ss.auto_renew, ss.current_period_start,
                ss.current_period_end, ss.grace_period_end,
                ss.cancel_at_period_end, ss.downgrade_product_id,
                ss.created_at
         FROM server_subscriptions ss
         JOIN servers s ON s.id = ss.server_id
         JOIN server_products p ON p.id = ss.product_id
         WHERE ss.owner_id = $1
         ORDER BY ss.created_at DESC`,
        [ownerId]
    );
    return result.rows;
}

async function setServerAutoRenew({ ownerId, serverId, enabled }) {
    if (typeof enabled !== "boolean") throw billingError(400, "enabled must be true or false.");
    const result = await withTransaction(async client => {
        const updated = await client.query(
            `UPDATE server_subscriptions
             SET auto_renew = $3,
                 cancel_at_period_end = CASE WHEN $3 THEN FALSE ELSE cancel_at_period_end END,
                 updated_at = CURRENT_TIMESTAMP
             WHERE owner_id = $1 AND server_id = $2
               AND status IN ('active', 'past_due')
             RETURNING id, server_id, auto_renew, status, current_period_end`,
            [ownerId, serverId, enabled]
        );
        if (!updated.rowCount) throw billingError(404, "An active server subscription was not found.");
        await client.query(
            `INSERT INTO billing_audit_events (id, owner_id, server_id, event_type, details)
             VALUES ($1,$2,$3,$4,$5::jsonb)`,
            [crypto.randomUUID(), ownerId, serverId, enabled ? "auto_renew_enabled" : "auto_renew_disabled",
                JSON.stringify({ autoRenew: enabled })]
        );
        return updated.rows[0];
    });
    return result;
}

async function cancelServerSubscription({ ownerId, serverId }) {
    return withTransaction(async client => {
        const result = await client.query(
            `SELECT id, status, current_period_end
             FROM server_subscriptions
             WHERE owner_id = $1 AND server_id = $2
             FOR UPDATE`,
            [ownerId, serverId]
        );
        const subscription = result.rows[0];
        if (!subscription || !["active", "past_due", "suspended"].includes(subscription.status)) {
            throw billingError(404, "A cancellable server subscription was not found.");
        }
        const updated = await client.query(
            `UPDATE server_subscriptions
             SET auto_renew = FALSE,
                 cancel_at_period_end = TRUE,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING id, server_id, status, auto_renew, cancel_at_period_end,
                       current_period_end`,
            [subscription.id]
        );
        await client.query(
            `INSERT INTO billing_audit_events (id, owner_id, server_id, event_type, details)
             VALUES ($1,$2,$3,$4,$5::jsonb)`,
            [crypto.randomUUID(), ownerId, serverId, "subscription_cancelled_at_period_end",
                JSON.stringify({ currentPeriodEnd: subscription.current_period_end })]
        );
        return updated.rows[0];
    });
}

async function scheduleServerDowngrade({ ownerId, serverId, productId }) {
    if (typeof productId !== "string" || !productId) throw billingError(400, "A valid target product is required.");
    return withTransaction(async client => {
        const subscription = await client.query(
            `SELECT ss.id, ss.product_id, p.cpu_cores, p.memory_mb, p.included_storage_bytes
             FROM server_subscriptions ss
             JOIN server_products p ON p.id = ss.product_id
             WHERE ss.owner_id = $1 AND ss.server_id = $2 AND ss.status = 'active'
             FOR UPDATE OF ss`,
            [ownerId, serverId]
        );
        if (!subscription.rowCount) throw billingError(404, "An active server subscription was not found.");
        const target = await client.query(
            `SELECT id, cpu_cores, memory_mb, included_storage_bytes
             FROM server_products WHERE id = $1 AND is_active = TRUE`,
            [productId]
        );
        if (!target.rowCount) throw billingError(404, "The selected target plan is unavailable.");
        const current = subscription.rows[0], next = target.rows[0];
        if (Number(next.cpu_cores) > Number(current.cpu_cores) ||
            next.memory_mb > current.memory_mb ||
            Number(next.included_storage_bytes) > Number(current.included_storage_bytes)) {
            throw billingError(400, "This change increases resources. Use the upgrade process instead.");
        }
        if (BigInt(String(next.included_storage_bytes)) < BigInt(String(current.included_storage_bytes))) {
            throw billingError(409, "Storage usage metering is not yet available, so a lower storage allowance cannot safely be scheduled.");
        }
        const updated = await client.query(
            `UPDATE server_subscriptions
             SET downgrade_product_id = $2, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING id, server_id, downgrade_product_id, current_period_end`,
            [subscription.rows[0].id, productId]
        );
        await client.query(
            `INSERT INTO billing_audit_events (id, owner_id, server_id, event_type, details)
             VALUES ($1,$2,$3,'downgrade_scheduled',$4::jsonb)`,
            [crypto.randomUUID(), ownerId, serverId, JSON.stringify({ productId })]
        );
        return updated.rows[0];
    });
}


async function reviewPaymentRefund({ refundId, actorId, status, note }) {
    if (!["under_review", "approved", "rejected"].includes(status)) {
        throw billingError(400, "Refund review status is invalid.");
    }
    const cleanNote = typeof note === "string" ? note.trim() : "";
    if (cleanNote.length > 1000 || (status !== "under_review" && cleanNote.length < 5)) {
        throw billingError(400, "A review note of 5 to 1000 characters is required for approval or rejection.");
    }
    return withTransaction(async client => {
        const updated = await client.query(
            `UPDATE payment_refund_requests
             SET status = $2, reviewed_by = $3, review_note = $4,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND status IN ('requested', 'under_review')
             RETURNING id, owner_id, order_id, transaction_id, status,
                       requested_amount_minor, approved_amount_minor, review_note`,
            [refundId, status, actorId, cleanNote || null]
        );
        if (!updated.rowCount) throw billingError(404, "An open refund request was not found.");
        await client.query(
            `INSERT INTO billing_audit_events (id, owner_id, actor_id, order_id, event_type, details)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
            [crypto.randomUUID(), updated.rows[0].owner_id, actorId, updated.rows[0].order_id,
                "refund_" + status, JSON.stringify({ refundRequestId: refundId, note: cleanNote })]
        );
        return updated.rows[0];
    });
}

async function listPaymentReceipts(ownerId) {
    const result = await query(
        `SELECT id, receipt_number, order_id, amount_minor, currency, receipt_data, issued_at
         FROM payment_receipts WHERE owner_id = $1
         ORDER BY issued_at DESC LIMIT 100`,
        [ownerId]
    );
    return result.rows;
}

async function requestPaymentRefund({ ownerId, orderId, reason }) {
    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    if (!cleanReason || cleanReason.length < 10 || cleanReason.length > 1000) {
        throw billingError(400, "Please provide a refund reason between 10 and 1000 characters.");
    }
    return withTransaction(async client => {
        const payment = await client.query(
            `SELECT o.id, o.status, t.id AS transaction_id, t.amount_minor
             FROM payment_orders o
             JOIN payment_transactions t ON t.order_id = o.id AND t.status = 'succeeded'
             WHERE o.id = $1 AND o.owner_id = $2
             ORDER BY t.verified_at DESC NULLS LAST LIMIT 1
             FOR SHARE OF o, t`,
            [orderId, ownerId]
        );
        if (!payment.rowCount) throw billingError(404, "A successful payment for this order was not found.");
        const inserted = await client.query(
            `INSERT INTO payment_refund_requests
                (id, owner_id, order_id, transaction_id, reason, requested_amount_minor)
             VALUES ($1,$2,$3,$4,$5,$6)
             RETURNING id, order_id, reason, status, requested_amount_minor, created_at`,
            [crypto.randomUUID(), ownerId, orderId, payment.rows[0].transaction_id,
                cleanReason, payment.rows[0].amount_minor]
        );
        await client.query(
            `INSERT INTO billing_audit_events (id, owner_id, order_id, event_type, details)
             VALUES ($1,$2,$3,'refund_requested',$4::jsonb)`,
            [crypto.randomUUID(), ownerId, orderId, JSON.stringify({ refundRequestId: inserted.rows[0].id })]
        );
        return inserted.rows[0];
    });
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
    applyVerifiedProviderPayment,
    listServerProducts,
    listServerSubscriptions,
    setServerAutoRenew,
    cancelServerSubscription,
    scheduleServerDowngrade,
    listPaymentReceipts,
    requestPaymentRefund,
    reviewPaymentRefund,
    createServerProduct,
    setRegionalServerPrice,
    setServerProductActive
};
