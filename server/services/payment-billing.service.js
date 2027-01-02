const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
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


async function createServerOrder({ ownerId, productId, serverName, applicationType = "other", runtime = "node", paymentMethod, countryCode, currency, idempotencyKey, autoRenew = false, billingInterval = "monthly" }) {
    const country = String(countryCode || "").trim().toUpperCase();
    const selectedCurrency = String(currency || "").trim().toUpperCase();
    const cleanName = typeof serverName === "string" ? serverName.trim() : "";
    const cameroonMobileMoney = country === "CM" && ["mtn_momo", "orange_money"].includes(paymentMethod);
    const expectedCurrency = cameroonMobileMoney ? "XAF" : "USD";
    if (!PAYMENT_METHODS.includes(paymentMethod) || !/^[A-Z]{2}$/.test(country) ||
        selectedCurrency !== expectedCurrency || typeof productId !== "string" || !productId ||
        !/^[A-Za-z0-9][A-Za-z0-9 _-]{2,47}$/.test(cleanName) ||
        !["bot", "web", "api", "other"].includes(applicationType) ||
        !["node", "python"].includes(runtime) || typeof autoRenew !== "boolean" ||
        !["monthly", "yearly"].includes(billingInterval) ||
        typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
        throw billingError(400, "Server order details, payment method, currency or idempotency key are invalid.");
    }
    const config = { name: cleanName, applicationType, runtime, entryFile: runtime === "python" ? "main.py" : "index.js", interval: billingInterval };
    return withTransaction(async client => {
        const existing = await client.query(
            `SELECT id, order_type, product_id, server_id, server_config, amount_minor,
                    currency, payment_method, country_code, status, expires_at, created_at, auto_renew
             FROM payment_orders WHERE owner_id = $1 AND idempotency_key = $2 FOR UPDATE`,
            [ownerId, idempotencyKey]
        );
        if (existing.rowCount) {
            const order = existing.rows[0], prior = order.server_config || {};
            if (order.order_type !== "server_purchase" || order.product_id !== productId ||
                order.payment_method !== paymentMethod || order.currency.trim() !== selectedCurrency || order.country_code !== country ||
                prior.name !== config.name || prior.applicationType !== config.applicationType || prior.runtime !== config.runtime || (prior.interval || "monthly") !== config.interval || order.auto_renew !== autoRenew) {
                throw billingError(409, "The idempotency key has already been used for a different order.");
            }
            return { order, reused: true };
        }
        const productResult = await client.query(
            `SELECT p.id, p.name,
                    COALESCE(r.amount_minor, p.base_amount_minor) AS amount_minor,
                    COALESCE(r.currency, p.base_currency) AS currency
             FROM server_products p
             LEFT JOIN regional_server_prices r
               ON r.product_id = p.id AND r.country_code = $2
              AND r.currency = $3 AND r.payment_method = $4 AND r.is_active = TRUE
             WHERE p.id = $1 AND p.is_active = TRUE
               AND ($3 = p.base_currency OR r.id IS NOT NULL)
             FOR SHARE OF p`,
            [productId, country, selectedCurrency, paymentMethod]
        );
        if (!productResult.rowCount) throw billingError(404, "The selected server product or regional price is unavailable.");
        if (await serverNameTaken(client, ownerId, cleanName)) {
            throw billingError(409, "You already have a server with this name. Choose another name.");
        }
        const product = productResult.rows[0], serverId = crypto.randomUUID();
        const inserted = await client.query(
            `INSERT INTO payment_orders
                (id, owner_id, plan_id, plan_name, amount_minor, currency, payment_method,
                 idempotency_key, expires_at, order_type, product_id, server_id,
                 country_code, auto_renew, server_config)
             VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP + INTERVAL '30 minutes',
                     'server_purchase',$8,$9,$10,$11,$12::jsonb)
             ON CONFLICT (owner_id, idempotency_key) DO NOTHING
             RETURNING id, order_type, product_id, server_id, server_config, plan_name,
                       amount_minor, currency, payment_method, status, expires_at, created_at, auto_renew`,
            [crypto.randomUUID(), ownerId, product.name, periodAmount(product.amount_minor, billingInterval), product.currency,
                paymentMethod, idempotencyKey, productId, serverId, country, autoRenew, JSON.stringify(config)]
        );
        if (inserted.rowCount) return { order: inserted.rows[0], reused: false };
        const raced = await client.query(
            `SELECT id, order_type, product_id, server_id, server_config, amount_minor,
                    currency, payment_method, country_code, status, expires_at, created_at, auto_renew
             FROM payment_orders WHERE owner_id = $1 AND idempotency_key = $2`,
            [ownerId, idempotencyKey]
        );
        const order = raced.rows[0], prior = order?.server_config || {};
        if (!order || order.order_type !== "server_purchase" || order.product_id !== productId ||
            order.payment_method !== paymentMethod || order.currency.trim() !== selectedCurrency || order.country_code !== country ||
            prior.name !== config.name || prior.applicationType !== config.applicationType || prior.runtime !== config.runtime || (prior.interval || "monthly") !== config.interval || order.auto_renew !== autoRenew) {
            throw billingError(409, "The idempotency key has already been used for a different order.");
        }
        return { order, reused: true };
    }, { isolationLevel: "SERIALIZABLE" });
}

async function serverNameTaken(client, ownerId, name) {
    const result = await client.query(
        `SELECT 1 FROM bots WHERE owner_id = $1 AND name = $2
         UNION ALL SELECT 1 FROM servers WHERE owner_id = $1 AND name = $2 LIMIT 1`,
        [ownerId, name]
    );
    return result.rowCount > 0;
}

// A name can be taken between ordering and payment. Paid orders get a numbered name
// instead of failing.
async function availableServerName(client, ownerId, name) {
    let candidate = name;
    for (let n = 2; await serverNameTaken(client, ownerId, candidate); n += 1) {
        candidate = `${name.slice(0, 43).trim()} ${n}`;
    }
    return candidate;
}

const YEARLY_DISCOUNT = 0.10;

function periodAmount(monthlyMinor, interval) {
    const monthly = Number(monthlyMinor);
    if (interval === "yearly") return Math.round(monthly * 12 * (1 - YEARLY_DISCOUNT));
    return monthly;
}

async function lookupProductPrice(client, productId, country, currency, paymentMethod) {
    const result = await client.query(
        `SELECT p.id, p.name, p.cpu_cores, p.memory_mb, p.included_storage_bytes,
                COALESCE(r.amount_minor, p.base_amount_minor) AS amount_minor,
                COALESCE(r.currency, p.base_currency) AS currency
         FROM server_products p
         LEFT JOIN regional_server_prices r
           ON r.product_id = p.id AND r.country_code = $2
          AND r.currency = $3 AND r.payment_method = $4 AND r.is_active = TRUE
         WHERE p.id = $1 AND p.is_active = TRUE
           AND ($3 = p.base_currency OR r.id IS NOT NULL)`,
        [productId, country, currency, paymentMethod]
    );
    return result.rows[0] || null;
}

function validateFollowUpInput({ paymentMethod, countryCode, currency, idempotencyKey, interval }) {
    const country = String(countryCode || "").trim().toUpperCase();
    const selectedCurrency = String(currency || "").trim().toUpperCase();
    const cameroonMobileMoney = country === "CM" && ["mtn_momo", "orange_money"].includes(paymentMethod);
    const expectedCurrency = cameroonMobileMoney ? "XAF" : "USD";
    if (!PAYMENT_METHODS.includes(paymentMethod) || !/^[A-Z]{2}$/.test(country) ||
        selectedCurrency !== expectedCurrency || !["monthly", "yearly"].includes(interval) ||
        typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
        throw billingError(400, "Order details, payment method, currency, billing period or idempotency key are invalid.");
    }
    return { country, selectedCurrency };
}

async function insertFollowUpOrder(client, { ownerId, orderType, product, amountMinor, currency, paymentMethod, idempotencyKey, serverId, country, autoRenew, config }) {
    const existing = await client.query(
        `SELECT id, order_type, product_id, server_id, server_config, plan_name, amount_minor, currency,
                payment_method, status, expires_at, created_at, auto_renew
         FROM payment_orders WHERE owner_id = $1 AND idempotency_key = $2 FOR UPDATE`,
        [ownerId, idempotencyKey]
    );
    if (existing.rowCount) {
        const order = existing.rows[0];
        if (order.order_type !== orderType || order.server_id !== serverId || order.product_id !== product.id ||
            order.payment_method !== paymentMethod || !isDeepStrictEqual(order.server_config, config)) {
            throw billingError(409, "The idempotency key has already been used for a different order.");
        }
        return { order, reused: true };
    }
    const inserted = await client.query(
        `INSERT INTO payment_orders
            (id, owner_id, plan_id, plan_name, amount_minor, currency, payment_method,
             idempotency_key, expires_at, order_type, product_id, server_id,
             country_code, auto_renew, server_config)
         VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP + INTERVAL '30 minutes',
                 $8,$9,$10,$11,$12,$13::jsonb)
         RETURNING id, order_type, product_id, server_id, server_config, plan_name,
                   amount_minor, currency, payment_method, status, expires_at, created_at, auto_renew`,
        [crypto.randomUUID(), ownerId, product.name, amountMinor, currency, paymentMethod,
            idempotencyKey, orderType, product.id, serverId, country, autoRenew, JSON.stringify(config)]
    );
    return { order: inserted.rows[0], reused: false };
}

async function loadOwnedSubscription(client, ownerId, serverId) {
    const result = await client.query(
        `SELECT ss.id, ss.product_id, ss.status, ss.currency, ss.auto_renew, ss.billing_interval,
                ss.current_period_start, ss.current_period_end, ss.downgrade_product_id,
                ss.current_period_end::text AS period_key
         FROM server_subscriptions ss
         JOIN servers s ON s.id = ss.server_id AND s.owner_id = ss.user_id
         WHERE ss.user_id = $1 AND ss.server_id = $2 FOR UPDATE OF ss`,
        [ownerId, serverId]
    );
    return result.rows[0] || null;
}

// Pay for another month or year of an existing paid server. Allowed while the
// server is active, in grace, or stopped for non-payment but not yet deleted.
async function createServerRenewalOrder({ ownerId, serverId, interval = "monthly", paymentMethod, countryCode, currency, idempotencyKey }) {
    const { country, selectedCurrency } = validateFollowUpInput({ paymentMethod, countryCode, currency, idempotencyKey, interval });
    return withTransaction(async client => {
        const subscription = await loadOwnedSubscription(client, ownerId, serverId);
        if (!subscription || !["active", "past_due", "grace_period", "suspended", "cancelled"].includes(subscription.status)) {
            throw billingError(404, "A renewable server subscription was not found.");
        }
        // A scheduled downgrade takes effect at renewal, so it is priced here.
        const productId = subscription.downgrade_product_id || subscription.product_id;
        const product = await lookupProductPrice(client, productId, country, selectedCurrency, paymentMethod);
        if (!product) throw billingError(404, "The server product or regional price is unavailable.");
        const amountMinor = periodAmount(product.amount_minor, interval);
        return insertFollowUpOrder(client, {
            ownerId, orderType: "renewal", product, amountMinor, currency: product.currency,
            paymentMethod, idempotencyKey, serverId, country, autoRenew: subscription.auto_renew,
            config: { interval, fromProductId: subscription.product_id }
        });
    }, { isolationLevel: "SERIALIZABLE" });
}

// Move a running paid server to a bigger product and pay only for the rest of
// the current period.
async function createServerUpgradeOrder({ ownerId, serverId, targetProductId, paymentMethod, countryCode, currency, idempotencyKey }) {
    if (typeof targetProductId !== "string" || !targetProductId) throw billingError(400, "A valid target product is required.");
    return withTransaction(async client => {
        const subscription = await loadOwnedSubscription(client, ownerId, serverId);
        if (!subscription || subscription.status !== "active" ||
            !subscription.current_period_end || new Date(subscription.current_period_end) <= new Date()) {
            throw billingError(409, "Only a server with an active, paid period can be upgraded. Renew it first.");
        }
        const interval = subscription.billing_interval;
        const { country, selectedCurrency } = validateFollowUpInput({ paymentMethod, countryCode, currency, idempotencyKey, interval });
        if (String(subscription.currency).trim() !== selectedCurrency) {
            throw billingError(409, "Upgrades must be paid in the same currency as this server's subscription.");
        }
        if (subscription.product_id === targetProductId) throw billingError(400, "This server is already on that plan.");
        const [current, target] = await Promise.all([
            lookupProductPrice(client, subscription.product_id, country, selectedCurrency, paymentMethod),
            lookupProductPrice(client, targetProductId, country, selectedCurrency, paymentMethod)
        ]);
        if (!target || !current) throw billingError(404, "The selected plan or its regional price is unavailable.");
        if (Number(target.cpu_cores) < Number(current.cpu_cores) || target.memory_mb < current.memory_mb ||
            BigInt(String(target.included_storage_bytes)) < BigInt(String(current.included_storage_bytes)) ||
            Number(target.amount_minor) <= Number(current.amount_minor)) {
            throw billingError(400, "That plan is not an upgrade. Use the downgrade option instead.");
        }
        // Measured against one billing period, not against the stored start and end: after
        // an early renewal more than one period can be left, and all of it is upgraded.
        const end = new Date(subscription.current_period_end);
        const periodStart = new Date(end);
        periodStart.setUTCMonth(periodStart.getUTCMonth() - (interval === "yearly" ? 12 : 1));
        const remaining = Math.max(0, (end - Date.now()) / (end - periodStart));
        const difference = periodAmount(target.amount_minor, interval) - periodAmount(current.amount_minor, interval);
        const amountMinor = Math.max(1, Math.ceil(difference * remaining));
        return insertFollowUpOrder(client, {
            ownerId, orderType: "server_upgrade", product: target, amountMinor, currency: target.currency,
            paymentMethod, idempotencyKey, serverId, country, autoRenew: subscription.auto_renew,
            config: { fromProductId: subscription.product_id, toProductId: targetProductId, periodEnd: subscription.period_key }
        });
    }, { isolationLevel: "SERIALIZABLE" });
}

async function listOrders(ownerId) {
    const result = await query(
        `SELECT payment_orders.id, order_type, plan_name, amount_minor, currency, payment_method,
                status, expires_at, paid_at, payment_orders.created_at,
                submitted.external_reference AS submitted_reference,
                submitted.created_at AS submitted_at
         FROM payment_orders
         LEFT JOIN LATERAL (
            SELECT external_reference, created_at
            FROM payment_reconciliation_events
            WHERE order_id = payment_orders.id AND result = 'pending'
            ORDER BY created_at DESC
            LIMIT 1
         ) submitted ON true
         WHERE payment_orders.owner_id = $1
         ORDER BY payment_orders.created_at DESC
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
    // "account_balance" is reserved for payOrderWithBalance, which debits the money itself.
    if (verification?.provider === "account_balance") throw billingError(400, "Verified settlement details are invalid.");
    const settlement = checkSettlement(verification);
    return withTransaction(client => settleWithClient(client, settlement), { isolationLevel: "SERIALIZABLE" });
}

function checkSettlement(verification) {
    if (!verification || verification.verified !== true) throw billingError(403, "A verified provider settlement is required.");
    const { orderId, provider, providerEventId, providerReference, amountMinor, currency, paymentMethod, safeMetadata = {} } = verification;
    if (typeof orderId !== "string" || !orderId ||
        typeof provider !== "string" || !/^[a-z0-9_-]{2,40}$/.test(provider) ||
        typeof providerEventId !== "string" || !/^[A-Za-z0-9._:-]{1,180}$/.test(providerEventId) ||
        typeof providerReference !== "string" || !providerReference.trim() ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 0 ||
        typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
        !PAYMENT_METHODS.includes(paymentMethod) || !safeMetadata ||
        typeof safeMetadata !== "object" || Array.isArray(safeMetadata)) {
        throw billingError(400, "Verified settlement details are invalid.");
    }
    const safeJson = JSON.stringify(safeMetadata);
    if (safeJson.length > 4000) throw billingError(400, "Payment metadata exceeds the allowed size.");
    return { orderId, provider, providerEventId, providerReference, amountMinor, currency, paymentMethod, safeJson };
}

async function settleWithClient(client, { orderId, provider, providerEventId, providerReference, amountMinor, currency, paymentMethod, safeJson }) {
    const orderResult = await client.query(
        `SELECT o.*, lp.billing_interval AS legacy_billing_interval,
                sp.billing_interval AS product_billing_interval
         FROM payment_orders o
         LEFT JOIN payment_plans lp ON lp.id = o.plan_id
         LEFT JOIN server_products sp ON sp.id = o.product_id
         WHERE o.id = $1 FOR UPDATE OF o`,
        [orderId]
    );
    const order = orderResult.rows[0];
    if (!order) throw billingError(404, "Payment order not found.");
    if (String(order.amount_minor) !== String(amountMinor) || String(order.currency).trim() !== currency ||
        order.payment_method !== paymentMethod) {
        throw billingError(409, "Verified payment does not match the order amount, currency or payment method.");
    }
    const existingEvent = await client.query(
        `SELECT order_id, amount_minor, currency FROM payment_transactions
         WHERE provider = $1 AND provider_event_id = $2 LIMIT 1`,
        [provider, providerEventId]
    );
    if (existingEvent.rowCount) {
        const event = existingEvent.rows[0];
        if (event.order_id !== orderId || String(event.amount_minor) !== String(amountMinor) ||
            String(event.currency).trim() !== currency) throw billingError(409, "Provider event has already been used for a different payment.");
        return { duplicate: true, subscriptionId: order.subscription_id || null, serverId: order.server_id || null };
    }
    // Order expiry limits when a payment can be started, not whether money that has
    // already been verified counts: manual and late confirmations must not be lost.
    // A second mobile money payment for a paid order goes to the customer's balance.
    const paidTwice = order.status === "paid" && (["mtn_momo", "orange_money"].includes(paymentMethod) ||
        (await client.query(
            "SELECT 1 FROM payment_transactions WHERE order_id = $1 AND provider = 'account_balance' LIMIT 1",
            [orderId]
        )).rowCount > 0);
    if (order.status !== "pending" && !paidTwice) {
        throw billingError(409, "This order is no longer payable.");
    }
    if (!["legacy_plan", "server_purchase", "renewal", "server_upgrade", "balance_topup"].includes(order.order_type)) {
        throw billingError(409, "This order type is not yet supported for payment settlement.");
    }
    const billingInterval = order.order_type === "legacy_plan" ? order.legacy_billing_interval : order.product_billing_interval;
    if (order.order_type !== "balance_topup" && (!billingInterval || billingInterval === "free")) {
        throw billingError(409, "This order cannot be activated through payment settlement.");
    }
    const cleanReference = providerReference.trim().slice(0, 180);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 723)", [`${provider}:${cleanReference.toLowerCase()}`]);
    const reusedReference = await client.query(
        `SELECT 1 FROM payment_transactions
         WHERE provider = $1 AND status = 'succeeded' AND lower(provider_reference) = lower($2)
           AND order_id <> $3 LIMIT 1`,
        [provider, cleanReference, orderId]
    );
    if (reusedReference.rowCount) {
        throw billingError(409, "This payment reference has already paid for another order.");
    }
    const transactionId = crypto.randomUUID();
    const transactionInsert = await client.query(
        `INSERT INTO payment_transactions
            (id, order_id, provider, payment_method, amount_minor, currency, status,
             provider_reference, provider_event_id, safe_metadata, verified_at)
         VALUES ($1,$2,$3,$4,$5,$6,'succeeded',$7,$8,$9::jsonb,CURRENT_TIMESTAMP)
         ON CONFLICT (provider, provider_event_id)
         WHERE provider_event_id IS NOT NULL DO NOTHING RETURNING id`,
        [transactionId, orderId, provider, paymentMethod, amountMinor, currency,
            cleanReference, providerEventId, safeJson]
    );
    if (!transactionInsert.rowCount) {
        const collision = await client.query(
            `SELECT order_id, amount_minor, currency FROM payment_transactions
             WHERE provider = $1 AND provider_event_id = $2`,
            [provider, providerEventId]
        );
        const event = collision.rows[0];
        if (event && event.order_id === orderId && String(event.amount_minor) === String(amountMinor) &&
            String(event.currency).trim() === currency) return { duplicate: true, subscriptionId: order.subscription_id || null, serverId: order.server_id || null };
        throw billingError(409, "Provider event has already been used for a different payment.");
    }

    // Decide whether the order can still be delivered. If not, the money is kept
    // for the customer as account balance.
    let sub = null;
    let unfulfilled = paidTwice ? "The order had already been paid." : null;
    if (!unfulfilled && (order.order_type === "renewal" || order.order_type === "server_upgrade")) {
        sub = (await client.query(
            `SELECT ss.id, ss.product_id, ss.status, ss.billing_interval, ss.current_period_start,
                    ss.current_period_end,
                    ss.current_period_end = $3::timestamptz AS same_period
             FROM server_subscriptions ss
             JOIN servers s ON s.id = ss.server_id AND s.owner_id = ss.user_id
             WHERE ss.user_id=$1 AND ss.server_id=$2 FOR UPDATE OF ss`,
            [order.owner_id, order.server_id, order.server_config?.periodEnd || null]
        )).rows[0];
        if (!sub || !["active", "past_due", "grace_period", "suspended", "cancelled"].includes(sub.status)) {
            unfulfilled = "The server no longer exists.";
        } else if (order.order_type === "renewal" && order.server_config?.fromProductId &&
            sub.product_id !== order.server_config.fromProductId) {
            unfulfilled = "The server's plan changed after the renewal order was created.";
        } else if (order.order_type === "server_upgrade" &&
            (sub.status !== "active" || sub.same_period !== true ||
                sub.product_id !== order.server_config?.fromProductId ||
                new Date(sub.current_period_end) <= new Date())) {
            unfulfilled = "The server changed after the upgrade order was created.";
        }
    }

    let activated = {};
    if (unfulfilled) {
        const referenceId = "unfulfilled:" + transactionId;
        await creditBalance(client, { ownerId: order.owner_id, currency, amountMinor, referenceId, kind: "topup" });
        await client.query(
            "UPDATE account_balance_ledger SET note = $2 WHERE reference_id = $1",
            [referenceId, unfulfilled]
        );
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id, event_type, entity_type, entity_id, details)
             VALUES ($1,'payment_credited_to_balance','payment_order',$2,$3::jsonb)`,
            [order.owner_id, orderId, JSON.stringify({ reason: unfulfilled, amountMinor, currency })]
        );
        activated = { creditedToBalance: true, reason: unfulfilled };
    } else if (order.order_type === "server_purchase") {
        const config = order.server_config;
        if (!config || typeof config !== "object" || Array.isArray(config) ||
            typeof config.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 _-]{2,47}$/.test(config.name) ||
            !["bot", "web", "api", "other"].includes(config.applicationType) ||
            !["node", "python"].includes(config.runtime) ||
            config.entryFile !== (config.runtime === "python" ? "main.py" : "index.js") ||
            typeof order.server_id !== "string" || !order.product_id) {
            throw billingError(409, "The stored server configuration is invalid. Payment has not been activated.");
        }
        const accountResult = await client.query("SELECT deletion_pending, banned_at FROM users WHERE id = $1 FOR UPDATE", [order.owner_id]);
        const account = accountResult.rows[0];
        if (!account || account.deletion_pending || account.banned_at) throw billingError(409, "This account cannot provision a server. Contact NEXHOST support.");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 722)", [String(order.owner_id)]);
        config.name = await availableServerName(client, order.owner_id, config.name);
        await client.query(
            `INSERT INTO bots (id, owner_id, name, runtime, entry_file) VALUES ($1,$2,$3,$4,$5)`,
            [order.server_id, order.owner_id, config.name, config.runtime, config.entryFile]
        );
        await client.query(
            `INSERT INTO servers (id, bot_id, owner_id, name, application_type, runtime, entry_file,
                source_type, status, progress, status_message)
             VALUES ($1,$1,$2,$3,$4,$5,$6,'none','queued',0,'Preparing your server workspace')`,
            [order.server_id, order.owner_id, config.name, config.applicationType, config.runtime, config.entryFile]
        );
        const jobId = crypto.randomUUID();
        await client.query(
            `INSERT INTO server_provisioning_jobs (id, server_id, owner_id, job_type)
             VALUES ($1,$2,$3,'server_install')`,
            [jobId, order.server_id, order.owner_id]
        );
        await client.query(
            `INSERT INTO server_installation_events (server_id, job_id, phase, message, progress)
             VALUES ($1,$2,'queued','Server installation queued after verified payment',0)`,
            [order.server_id, jobId]
        );
        const subscriptionId = crypto.randomUUID();
        const subscription = await client.query(
            `INSERT INTO server_subscriptions
                (id, user_id, server_id, product_id, status, currency, amount_minor,
                 auto_renew, current_period_start, current_period_end, billing_interval)
             VALUES ($1,$2,$3,$4,'active',$5,$6,$7,CURRENT_TIMESTAMP,
                CURRENT_TIMESTAMP + CASE WHEN $8='yearly' THEN INTERVAL '1 year' ELSE INTERVAL '1 month' END,$8)
             RETURNING id, server_id, product_id, status, currency, amount_minor, auto_renew,
                       current_period_start, current_period_end`,
            [subscriptionId, order.owner_id, order.server_id, order.product_id, currency, amountMinor, order.auto_renew, config.interval === "yearly" ? "yearly" : "monthly"]
        );
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id, event_type, entity_type, entity_id, details)
             VALUES ($1,'server_subscription_activated','server_subscription',$2,$3::jsonb)`,
            [order.owner_id, subscriptionId, JSON.stringify({ orderId, serverId: order.server_id, productId: order.product_id })]
        );
        activated = { serverId: order.server_id, serverSubscription: subscription.rows[0] };
    } else if (order.order_type === "renewal" || order.order_type === "server_upgrade") {
        let updated;
        if (order.order_type === "renewal") {
            const interval = order.server_config?.interval === "yearly" ? "yearly" : "monthly";
            const stillPaid = sub.status === "active" && sub.current_period_end && new Date(sub.current_period_end) > new Date();
            updated = await client.query(
                `UPDATE server_subscriptions SET
                    product_id=$3, status='active', billing_interval=$4,
                        downgrade_product_id=CASE WHEN downgrade_product_id=$3 THEN NULL ELSE downgrade_product_id END,
                    amount_minor=$5, currency=$6,
                    current_period_start=CASE WHEN $7 THEN current_period_start ELSE CURRENT_TIMESTAMP END,
                    current_period_end=(CASE WHEN $7 THEN current_period_end ELSE CURRENT_TIMESTAMP END)
                        + CASE WHEN $4='yearly' THEN INTERVAL '1 year' ELSE INTERVAL '1 month' END,
                    grace_period_end=NULL, purge_after=NULL, cancel_at_period_end=FALSE,
                    updated_at=CURRENT_TIMESTAMP
                 WHERE id=$1 AND user_id=$2
                 RETURNING id, server_id, product_id, status, billing_interval, current_period_start, current_period_end`,
                [sub.id, order.owner_id, order.product_id, interval, amountMinor, currency, stillPaid]
            );
        } else {
            const full = await client.query(
                `SELECT COALESCE(r.amount_minor, p.base_amount_minor) AS amount_minor
                 FROM server_products p
                 LEFT JOIN regional_server_prices r ON r.product_id=p.id AND r.country_code=$2
                  AND r.currency=$3 AND r.payment_method=$4 AND r.is_active=TRUE
                 WHERE p.id=$1`,
                [order.product_id, order.country_code, currency, paymentMethod]
            );
            const newPeriodAmount = periodAmount(full.rows[0]?.amount_minor ?? amountMinor, sub.billing_interval);
            updated = await client.query(
                `UPDATE server_subscriptions SET product_id=$3, amount_minor=$4, downgrade_product_id=NULL,
                    updated_at=CURRENT_TIMESTAMP
                 WHERE id=$1 AND user_id=$2
                 RETURNING id, server_id, product_id, status, billing_interval, current_period_start, current_period_end`,
                [sub.id, order.owner_id, order.product_id, newPeriodAmount]
            );
        }
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id, event_type, entity_type, entity_id, details)
             VALUES ($1,$2,'server_subscription',$3,$4::jsonb)`,
            [order.owner_id, order.order_type === "renewal" ? "server_subscription_renewed" : "server_subscription_upgraded",
                sub.id, JSON.stringify({ orderId, serverId: order.server_id, productId: order.product_id })]
        );
        activated = { serverId: order.server_id, serverSubscription: updated.rows[0] };
    } else if (order.order_type !== "balance_topup") {
        await client.query(
            `UPDATE subscriptions SET status='expired', ends_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
             WHERE owner_id=$1 AND status IN ('trialing','active','past_due')
               AND (ends_at IS NULL OR ends_at > CURRENT_TIMESTAMP)`,
            [order.owner_id]
        );
        const subscriptionId = crypto.randomUUID();
        const subscription = await client.query(
            `INSERT INTO subscriptions (id, owner_id, plan_id, order_id, status, starts_at, ends_at)
             VALUES ($1,$2,$3,$4,'active',CURRENT_TIMESTAMP,
                CASE WHEN $5='monthly' THEN CURRENT_TIMESTAMP + INTERVAL '1 month'
                     WHEN $5='yearly' THEN CURRENT_TIMESTAMP + INTERVAL '1 year' ELSE NULL END)
             RETURNING id, status, starts_at, ends_at`,
            [subscriptionId, order.owner_id, order.plan_id, order.id, billingInterval]
        );
        await client.query("UPDATE payment_orders SET subscription_id=$2 WHERE id=$1", [orderId, subscriptionId]);
        activated = { subscription: subscription.rows[0] };
    }
    if (order.order_type === "balance_topup" && !unfulfilled) {
        await creditBalance(client, { ownerId: order.owner_id, currency, amountMinor, referenceId: orderId, kind: "topup" });
    }
    await client.query("UPDATE payment_orders SET status='paid', paid_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=$1", [orderId]);
    const receiptNumber = `NEX-${new Date().toISOString().slice(0,10).replace(/-/g,"")}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    const receiptData = {
        receiptNumber, orderId, transactionId, ownerId: order.owner_id, planName: order.plan_name,
        amountMinor, currency, paymentMethod, providerReference: providerReference.trim().slice(0,180),
        paidAt: new Date().toISOString(), ...(activated.serverId ? { serverId: activated.serverId } : {})
    };
    await client.query(
        `INSERT INTO payment_receipts (id, order_id, user_id, receipt_number, amount_minor, currency, receipt_data)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT (order_id) DO NOTHING`,
        [crypto.randomUUID(), orderId, order.owner_id, receiptNumber, amountMinor, currency, JSON.stringify(receiptData)]
    );
    return { duplicate: false, transactionId, ...activated };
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

async function setRegionalServerPrice({ productId, countryCode, currency, paymentMethod, amountMinor, isActive = true }) {
    const country = String(countryCode || "").trim().toUpperCase();
    const code = String(currency || "").trim().toUpperCase();
    const cameroonMobileMoney = country === "CM" && ["mtn_momo", "orange_money"].includes(paymentMethod);
    if (typeof productId !== "string" || !productId || !/^[A-Z]{2}$/.test(country) ||
        !["USD", "XAF"].includes(code) || !PAYMENT_METHODS.includes(paymentMethod) ||
        (code === "XAF" && !cameroonMobileMoney) || (cameroonMobileMoney && code !== "XAF") ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 0 || typeof isActive !== "boolean") {
        throw billingError(400, "Regional price details are invalid. XAF is reserved for MTN or Orange Money in Cameroon.");
    }
    const result = await query(
        `INSERT INTO regional_server_prices
            (id, product_id, country_code, currency, payment_method, amount_minor, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (product_id, country_code, currency, payment_method)
         DO UPDATE SET amount_minor=EXCLUDED.amount_minor, is_active=EXCLUDED.is_active,
                       updated_at=CURRENT_TIMESTAMP
         RETURNING id, product_id, country_code, currency, payment_method, amount_minor, is_active`,
        [crypto.randomUUID(), productId, country, code, paymentMethod, amountMinor, isActive]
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

// Adds money to an account balance once per reference. The ledger is the record; the balance is its total.
async function creditBalance(client, { ownerId, currency, amountMinor, referenceId, kind }) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw billingError(400, "Balance amount is invalid.");
    const entry = await client.query(
        `INSERT INTO account_balance_ledger (id, owner_id, currency, amount_minor, kind, reference_id)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (reference_id, kind) WHERE reference_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [crypto.randomUUID(), ownerId, currency, amountMinor, kind, referenceId]
    );
    if (!entry.rowCount) return { credited: false };
    await client.query(
        `INSERT INTO account_balances (owner_id, currency, balance_minor)
         VALUES ($1,$2,$3)
         ON CONFLICT (owner_id, currency)
         DO UPDATE SET balance_minor = account_balances.balance_minor + EXCLUDED.balance_minor,
                       updated_at = CURRENT_TIMESTAMP`,
        [ownerId, currency, amountMinor]
    );
    return { credited: true };
}

const BALANCE_PAYABLE = Object.freeze(["server_purchase", "renewal", "server_upgrade"]);

// Pays a pending order from the account balance. The debit and the delivery happen in
// one transaction, so neither can happen without the other.
async function payOrderWithBalance({ ownerId, orderId }) {
    if (typeof orderId !== "string" || !orderId || orderId.length > 100) throw billingError(400, "Invalid order.");
    return withTransaction(async client => {
        const found = await client.query(
            `SELECT id, order_type, amount_minor, currency, payment_method, status, expires_at
             FROM payment_orders WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
            [orderId, ownerId]
        );
        const order = found.rows[0];
        if (!order) throw billingError(404, "Order not found.");
        if (!BALANCE_PAYABLE.includes(order.order_type)) throw billingError(400, "This order cannot be paid from the balance.");
        if (order.status !== "pending") throw billingError(409, "This order is no longer waiting for payment.");
        if (order.expires_at && new Date(order.expires_at) <= new Date()) {
            throw billingError(409, "This order has expired. Create a new order.");
        }
        const amountMinor = Number(order.amount_minor);
        const currency = String(order.currency).trim();
        const debit = await client.query(
            `UPDATE account_balances SET balance_minor = balance_minor - $3, updated_at = CURRENT_TIMESTAMP
             WHERE owner_id = $1 AND currency = $2 AND balance_minor >= $3 RETURNING balance_minor`,
            [ownerId, currency, amountMinor]
        );
        if (!debit.rowCount) throw billingError(409, `Your ${currency} balance does not cover this order.`);
        await client.query(
            `INSERT INTO account_balance_ledger (id, owner_id, currency, amount_minor, kind, reference_id)
             VALUES ($1,$2,$3,$4,'debit',$5)`,
            [crypto.randomUUID(), ownerId, currency, -amountMinor, "order:" + orderId]
        );
        const result = await settleWithClient(client, checkSettlement({
            verified: true, orderId, provider: "account_balance", providerEventId: "balance-" + orderId,
            providerReference: "balance-" + orderId, amountMinor, currency, paymentMethod: order.payment_method
        }));
        // Nothing to deliver: roll the debit back and say why.
        if (result.creditedToBalance) throw billingError(409, `${result.reason} Your balance was not charged.`);
        return result;
    }, { isolationLevel: "SERIALIZABLE" });
}

// The per-period price of a scheduled downgrade, in the subscription's currency and in
// the region the server was bought in. Returns null if the plan cannot be priced.
async function priceScheduledDowngrade(client, { productId, serverId, ownerId, currency, interval }) {
    const bought = (await client.query(
        `SELECT country_code, payment_method FROM payment_orders
         WHERE owner_id = $1 AND server_id = $2 AND status = 'paid' AND currency = $3
         ORDER BY paid_at DESC NULLS LAST LIMIT 1`,
        [ownerId, serverId, currency]
    )).rows[0];
    const cameroon = String(currency).trim() === "XAF";
    const price = await lookupProductPrice(client, productId,
        bought?.country_code || (cameroon ? "CM" : "US"), String(currency).trim(),
        bought?.payment_method || (cameroon ? "mtn_momo" : "bank"));
    return price ? periodAmount(price.amount_minor, interval) : null;
}

const TOPUP_LIMITS = Object.freeze({
    USD: { min: 100, max: 1000000 },
    XAF: { min: 500, max: 10000000 }
});

async function createBalanceTopupOrder({ ownerId, amountMinor, currency, paymentMethod, idempotencyKey }) {
    const code = String(currency || "").trim().toUpperCase();
    const limits = TOPUP_LIMITS[code];
    if (!limits || !Number.isSafeInteger(amountMinor) || amountMinor < limits.min || amountMinor > limits.max) {
        throw billingError(400, "Top-up amount or currency is invalid.");
    }
    // Step 1 supports bank transfer and crypto. Crypto is USD only, at 1:1 USDT.
    if (!["bank", "crypto"].includes(paymentMethod) || (paymentMethod === "crypto" && code !== "USD")) {
        throw billingError(400, "Choose bank transfer, or crypto for a USD top-up.");
    }
    if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
        throw billingError(400, "Idempotency key is invalid.");
    }
    return withTransaction(async client => {
        const inserted = await client.query(
            `INSERT INTO payment_orders
                (id, owner_id, plan_id, plan_name, amount_minor, currency, payment_method,
                 idempotency_key, expires_at, order_type, product_id, server_id, country_code, auto_renew)
             VALUES ($1,$2,NULL,'Account balance top-up',$3,$4,$5,$6,CURRENT_TIMESTAMP + INTERVAL '30 minutes',
                     'balance_topup',NULL,NULL,NULL,FALSE)
             ON CONFLICT (owner_id, idempotency_key) DO NOTHING
             RETURNING id, order_type, plan_name, amount_minor, currency, payment_method, status, expires_at, created_at`,
            [crypto.randomUUID(), ownerId, amountMinor, code, paymentMethod, idempotencyKey]
        );
        if (inserted.rowCount) return { order: inserted.rows[0], reused: false };
        const existing = await client.query(
            `SELECT id, order_type, plan_name, amount_minor, currency, payment_method, status, expires_at, created_at
             FROM payment_orders WHERE owner_id=$1 AND idempotency_key=$2 AND order_type='balance_topup'`,
            [ownerId, idempotencyKey]
        );
        if (!existing.rowCount) throw billingError(409, "Idempotency key conflicts with another order.");
        const order = existing.rows[0];
        if (String(order.amount_minor) !== String(amountMinor) || order.currency !== code || order.payment_method !== paymentMethod) {
            throw billingError(409, "This idempotency key was already used for a different top-up.");
        }
        return { order, reused: true };
    });
}

async function listAdminBalances({ limit = 100 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const [balances, ledger] = await Promise.all([
        query(
            `SELECT b.owner_id, u.email, b.currency, b.balance_minor, b.updated_at
             FROM account_balances b JOIN users u ON u.id = b.owner_id
             ORDER BY b.updated_at DESC LIMIT $1`,
            [cap]
        ),
        query(
            `SELECT l.id, l.owner_id, u.email, l.currency, l.amount_minor, l.kind, l.reference_id,
                    l.note, l.actor_id, l.created_at
             FROM account_balance_ledger l JOIN users u ON u.id = l.owner_id
             ORDER BY l.created_at DESC LIMIT $1`,
            [cap]
        )
    ]);
    return { balances: balances.rows, ledger: ledger.rows };
}

// Credits a refund into the customer's balance. The reference makes it safe to retry.
async function creditRefund({ adminId, ownerId, currency, amountMinor, reference, note }) {
    const code = String(currency || "").trim().toUpperCase();
    const limits = TOPUP_LIMITS[code];
    const cleanReference = typeof reference === "string" ? reference.trim() : "";
    const cleanNote = typeof note === "string" ? note.trim() : "";
    if (!limits || !Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > limits.max ||
        typeof ownerId !== "string" || !ownerId || !/^[A-Za-z0-9._:-]{4,120}$/.test(cleanReference) ||
        cleanNote.length < 5 || cleanNote.length > 500) {
        throw billingError(400, "Refund amount, currency, reference or note is invalid.");
    }
    return withTransaction(async client => {
        const user = await client.query("SELECT id FROM users WHERE id = $1", [ownerId]);
        if (!user.rowCount) throw billingError(404, "Account not found.");
        const referenceId = "refund:" + cleanReference;
        const result = await creditBalance(client, { ownerId, currency: code, amountMinor, referenceId, kind: "refund" });
        if (!result.credited) throw billingError(409, "This refund reference was already credited.");
        await client.query(
            "UPDATE account_balance_ledger SET actor_id = $2, note = $3 WHERE reference_id = $1 AND kind = 'refund'",
            [referenceId, adminId, cleanNote.slice(0, 500)]
        );
        return { credited: true };
    });
}

async function getAccountBalances(ownerId) {
    const [balances, ledger] = await Promise.all([
        query("SELECT currency, balance_minor FROM account_balances WHERE owner_id=$1 ORDER BY currency", [ownerId]),
        query(
            `SELECT currency, amount_minor, kind, created_at FROM account_balance_ledger
             WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 20`,
            [ownerId]
        )
    ]);
    return { balances: balances.rows, ledger: ledger.rows };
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
          AND r.payment_method = $3
          AND r.is_active = TRUE
         WHERE p.is_active = TRUE
           AND ($2 = p.base_currency OR r.id IS NOT NULL)
         ORDER BY p.sort_order, p.base_amount_minor, p.name`,
        [country, selectedCurrency, paymentMethod]
    );
    return result.rows;
}

async function listServerSubscriptions(ownerId) {
    const result = await query(
        `SELECT ss.id,ss.server_id,s.name AS server_name,ss.product_id,p.name AS product_name,
                p.cpu_cores,p.memory_mb,p.included_storage_bytes,ss.status,ss.currency,ss.amount_minor,
                ss.auto_renew,ss.current_period_start,ss.current_period_end,ss.grace_period_end,
                ss.cancel_at_period_end,ss.downgrade_product_id,ss.billing_interval,ss.purge_after,ss.created_at
         FROM server_subscriptions ss
         JOIN servers s ON s.id=ss.server_id AND s.owner_id=ss.user_id
         JOIN server_products p ON p.id=ss.product_id
         WHERE ss.user_id=$1 AND s.owner_id=$1
         ORDER BY ss.created_at DESC`,
        [ownerId]
    );
    return result.rows;
}

async function setServerAutoRenew({ ownerId, serverId, enabled }) {
    if (typeof enabled !== "boolean") throw billingError(400, "enabled must be true or false.");
    return withTransaction(async client => {
        const updated = await client.query(
            `UPDATE server_subscriptions SET auto_renew=$3,
                cancel_at_period_end=CASE WHEN $3 THEN FALSE ELSE cancel_at_period_end END,
                updated_at=CURRENT_TIMESTAMP
             WHERE user_id=$1 AND server_id=$2 AND status IN ('active','past_due')
               AND EXISTS (SELECT 1 FROM servers WHERE servers.id=$2 AND servers.owner_id=$1)
             RETURNING id,server_id,auto_renew,status,current_period_end`,
            [ownerId,serverId,enabled]
        );
        if (!updated.rowCount) throw billingError(404,"An active server subscription was not found.");
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id,event_type,entity_type,entity_id,details)
             VALUES ($1,$2,'server_subscription',$3,$4::jsonb)`,
            [ownerId,enabled?"auto_renew_enabled":"auto_renew_disabled",updated.rows[0].id,
                JSON.stringify({serverId,autoRenew:enabled})]
        );
        return updated.rows[0];
    });
}

async function cancelServerSubscription({ ownerId, serverId }) {
    return withTransaction(async client => {
        const result=await client.query(
            `SELECT ss.id,ss.status,ss.current_period_end FROM server_subscriptions ss
             JOIN servers s ON s.id=ss.server_id AND s.owner_id=ss.user_id
             WHERE ss.user_id=$1 AND ss.server_id=$2 FOR UPDATE OF ss`,
            [ownerId,serverId]
        );
        const subscription=result.rows[0];
        if (!subscription || !["active","past_due","suspended"].includes(subscription.status)) {
            throw billingError(404,"A cancellable server subscription was not found.");
        }
        const updated=await client.query(
            `UPDATE server_subscriptions SET auto_renew=FALSE,cancel_at_period_end=TRUE,
                updated_at=CURRENT_TIMESTAMP WHERE id=$1
             RETURNING id,server_id,status,auto_renew,cancel_at_period_end,current_period_end`,
            [subscription.id]
        );
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id,event_type,entity_type,entity_id,details)
             VALUES ($1,'subscription_cancelled_at_period_end','server_subscription',$2,$3::jsonb)`,
            [ownerId,subscription.id,JSON.stringify({serverId,currentPeriodEnd:subscription.current_period_end})]
        );
        return updated.rows[0];
    });
}

async function scheduleServerDowngrade({ ownerId, serverId, productId }) {
    if (typeof productId!=="string" || !productId) throw billingError(400,"A valid target product is required.");
    return withTransaction(async client => {
        const subscription=await client.query(
            `SELECT ss.id,ss.product_id,p.cpu_cores,p.memory_mb,p.included_storage_bytes
             FROM server_subscriptions ss JOIN server_products p ON p.id=ss.product_id
             JOIN servers s ON s.id=ss.server_id AND s.owner_id=ss.user_id
             WHERE ss.user_id=$1 AND ss.server_id=$2 AND s.owner_id=$1 AND ss.status='active'
             FOR UPDATE OF ss`,
            [ownerId,serverId]
        );
        if (!subscription.rowCount) throw billingError(404,"An active server subscription was not found.");
        const target=await client.query(
            "SELECT id,cpu_cores,memory_mb,included_storage_bytes FROM server_products WHERE id=$1 AND is_active=TRUE",
            [productId]
        );
        if (!target.rowCount) throw billingError(404,"The selected target product is unavailable.");
        const current=subscription.rows[0],next=target.rows[0];
        if (Number(next.cpu_cores)>Number(current.cpu_cores) || next.memory_mb>current.memory_mb ||
            Number(next.included_storage_bytes)>Number(current.included_storage_bytes)) {
            throw billingError(400,"This change increases resources. Use the upgrade process instead.");
        }
        if (BigInt(String(next.included_storage_bytes))<BigInt(String(current.included_storage_bytes))) {
            throw billingError(409,"Storage usage metering is not yet available, so a lower storage allowance cannot safely be scheduled.");
        }
        const updated=await client.query(
            `UPDATE server_subscriptions SET downgrade_product_id=$2,updated_at=CURRENT_TIMESTAMP
             WHERE id=$1 RETURNING id,server_id,downgrade_product_id,current_period_end`,
            [current.id,productId]
        );
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id,event_type,entity_type,entity_id,details)
             VALUES ($1,'downgrade_scheduled','server_subscription',$2,$3::jsonb)`,
            [ownerId,current.id,JSON.stringify({serverId,productId})]
        );
        return updated.rows[0];
    });
}

async function reviewPaymentRefund({ refundId, actorId, status, note }) {
    if (!["under_review","approved","rejected"].includes(status)) throw billingError(400,"Refund review status is invalid.");
    const cleanNote=typeof note==="string"?note.trim():"";
    if (cleanNote.length>1000 || (status!=="under_review" && cleanNote.length<5)) {
        throw billingError(400,"A review note of 5 to 1000 characters is required for approval or rejection.");
    }
    return withTransaction(async client => {
        const updated=await client.query(
            `UPDATE payment_refund_requests SET status=$2,reviewed_by=$3,review_note=$4,updated_at=CURRENT_TIMESTAMP
             WHERE id=$1 AND status IN ('requested','under_review')
             RETURNING id,user_id,order_id,amount_minor,status,review_note`,
            [refundId,status,actorId,cleanNote||null]
        );
        if (!updated.rowCount) throw billingError(404,"An open refund request was not found.");
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id,event_type,entity_type,entity_id,details)
             VALUES ($1,$2,'refund_request',$3,$4::jsonb)`,
            [actorId,"refund_"+status,refundId,JSON.stringify({orderId:updated.rows[0].order_id,note:cleanNote})]
        );
        return updated.rows[0];
    });
}

async function listAdminServerOverview({ limit = 200 } = {}) {
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 200;
    const [serversResult, statisticsResult] = await Promise.all([
        query(
            `SELECT s.id, s.name, s.application_type, s.runtime, s.status,
                    s.progress, s.status_message, s.created_at, s.updated_at,
                    u.id AS owner_id, u.email AS owner_email,
                    COALESCE(ss.status, 'free') AS subscription_status,
                    p.name AS product_name, p.cpu_cores, p.memory_mb,
                    p.included_storage_bytes, ss.amount_minor, ss.currency,
                    ss.current_period_end
             FROM servers s
             JOIN users u ON u.id = s.owner_id
             LEFT JOIN LATERAL (
                 SELECT status, product_id, amount_minor, currency, current_period_end
                 FROM server_subscriptions
                 WHERE server_id = s.id AND user_id = s.owner_id
                 ORDER BY created_at DESC
                 LIMIT 1
             ) ss ON TRUE
             LEFT JOIN server_products p ON p.id = ss.product_id
             ORDER BY s.created_at DESC
             LIMIT $1`,
            [safeLimit]
        ),
        query(
            `SELECT COUNT(*)::int AS total_servers,
                    COUNT(*) FILTER (WHERE status = 'running')::int AS running_servers,
                    COUNT(*) FILTER (WHERE status = 'stopped')::int AS stopped_servers,
                    COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_servers,
                    COUNT(*) FILTER (WHERE status = 'awaiting_source')::int AS awaiting_source_servers,
                    COUNT(*) FILTER (WHERE status IN ('queued','provisioning','installing','starting'))::int AS provisioning_servers
             FROM servers`
        )
    ]);
    return { statistics: statisticsResult.rows[0], servers: serversResult.rows };
}

async function listAdminPaymentRefunds({ status = "all", limit = 100 } = {}) {
    const allowedStatuses = new Set(["all", "requested", "under_review", "approved", "rejected", "processed"]);
    if (!allowedStatuses.has(status)) throw billingError(400, "Invalid refund status filter.");
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 100;
    const result = await query(
        `SELECT r.id, r.user_id, u.email AS user_email, r.order_id,
                o.plan_name, r.amount_minor, o.currency, r.reason, r.status,
                r.reviewed_by, reviewer.email AS reviewer_email,
                r.review_note, r.provider_refund_reference,
                r.created_at, r.updated_at,
                EXISTS (SELECT 1 FROM payment_transactions t
                        WHERE t.order_id = r.order_id AND t.provider = 'account_balance') AS paid_from_balance
         FROM payment_refund_requests r
         JOIN users u ON u.id = r.user_id
         JOIN payment_orders o ON o.id = r.order_id
         LEFT JOIN users reviewer ON reviewer.id = r.reviewed_by
         WHERE ($1 = 'all' OR r.status = $1)
         ORDER BY CASE WHEN r.status IN ('requested','under_review') THEN 0 ELSE 1 END,
                  r.created_at DESC
         LIMIT $2`,
        [status, safeLimit]
    );
    return result.rows;
}

async function listPaymentReceipts(ownerId) {
    const result=await query(
        `SELECT id,receipt_number,order_id,amount_minor,currency,receipt_data,created_at
         FROM payment_receipts WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100`,
        [ownerId]
    );
    return result.rows;
}

async function requestPaymentRefund({ ownerId, orderId, reason }) {
    const cleanReason=typeof reason==="string"?reason.trim():"";
    if (!cleanReason || cleanReason.length<10 || cleanReason.length>1000) {
        throw billingError(400,"Please provide a refund reason between 10 and 1000 characters.");
    }
    return withTransaction(async client => {
        const payment=await client.query(
            `SELECT o.id,o.status,t.amount_minor FROM payment_orders o
             JOIN payment_transactions t ON t.order_id=o.id AND t.status='succeeded'
              -- Money already returned as account balance cannot be refunded again.
              AND NOT EXISTS (SELECT 1 FROM account_balance_ledger l WHERE l.reference_id='unfulfilled:'||t.id)
             WHERE o.id=$1 AND o.owner_id=$2
             ORDER BY t.verified_at DESC NULLS LAST LIMIT 1 FOR UPDATE OF o`,
            [orderId,ownerId]
        );
        if (!payment.rowCount) throw billingError(404,"A successful payment for this order was not found.");
        const existing=await client.query(
            `SELECT id FROM payment_refund_requests
             WHERE order_id=$1 AND status IN ('requested','under_review','approved','processed')
             LIMIT 1 FOR UPDATE`,
            [orderId]
        );
        if (existing.rowCount) throw billingError(409,"A refund request for this payment is already open or has been processed.");
        const inserted=await client.query(
            `INSERT INTO payment_refund_requests (id,user_id,order_id,amount_minor,reason)
             VALUES ($1,$2,$3,$4,$5) RETURNING id,order_id,amount_minor,reason,status,created_at`,
            [crypto.randomUUID(),ownerId,orderId,payment.rows[0].amount_minor,cleanReason]
        );
        await client.query(
            `INSERT INTO billing_audit_events (actor_user_id,event_type,entity_type,entity_id,details)
             VALUES ($1,'refund_requested','refund_request',$2,$3::jsonb)`,
            [ownerId,inserted.rows[0].id,JSON.stringify({orderId})]
        );
        return inserted.rows[0];
    });
}

module.exports = {
    payOrderWithBalance,
    priceScheduledDowngrade,
    listAdminServerOverview,
    listAdminPaymentRefunds,
    PAYMENT_METHODS,
    listPlans,
    createPlan,
    setPlanActive,
    createOrder,
    createServerOrder,
    listOrders,
    listPaymentReconciliation,
    recordReconciliationObservation,
    listReconciliationObservations,
    getCurrentSubscription,
    applyVerifiedProviderPayment,
    listServerProducts,
    listServerSubscriptions,
    setServerAutoRenew,
    createServerRenewalOrder,
    createServerUpgradeOrder,
    periodAmount,
    cancelServerSubscription,
    scheduleServerDowngrade,
    listPaymentReceipts,
    requestPaymentRefund,
    reviewPaymentRefund,
    createServerProduct,
    createBalanceTopupOrder,
    getAccountBalances,
    listAdminBalances,
    creditRefund,
    setRegionalServerPrice,
    setServerProductActive
};
