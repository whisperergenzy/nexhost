const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");

const PAYMENT_METHODS = Object.freeze([
    "mtn_momo",
    "orange_money",
    "bank",
    "crypto"
]);

function isPaymentsEnabled() {
    return process.env.NEXHOST_PAYMENTS_ENABLED === "true";
}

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

async function getCurrentSubscription(ownerId) {
    const result = await query(
        `SELECT s.id, s.status, s.starts_at, s.ends_at,
                s.cancel_at_period_end, p.id AS plan_id, p.name AS plan_name
         FROM subscriptions s
         JOIN payment_plans p ON p.id = s.plan_id
         WHERE s.owner_id = $1
           AND s.status IN ('trialing', 'active', 'past_due')
         ORDER BY s.created_at DESC
         LIMIT 1`,
        [ownerId]
    );
    return result.rows[0] || null;
}

module.exports = {
    PAYMENT_METHODS,
    isPaymentsEnabled,
    listPlans,
    createOrder,
    listOrders,
    getCurrentSubscription
};
