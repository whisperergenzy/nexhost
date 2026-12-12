const billing = require("../services/payment-billing.service");

async function listPlans(req, res) {
    try {
        const plans = await billing.listPlans();
        return res.json({
            success: true,
            plans,
            paymentMethods: billing.PAYMENT_METHODS
        });
    } catch (error) {
        console.error("[BILLING PLANS]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve plans." });
    }
}

async function createOrder(req, res) {
    try {
        const { planId, paymentMethod, idempotencyKey } = req.body || {};
        if (typeof planId !== "string" || planId.length > 100) {
            return res.status(400).json({ success: false, message: "A valid plan is required." });
        }

        const result = await billing.createOrder({
            ownerId: req.user.id,
            planId,
            paymentMethod,
            idempotencyKey
        });

        return res.status(202).json({
            success: true,
            order: result.order,
            reused: result.reused,
            checkout: {
                available: false,
                livePaymentsEnabled: billing.isPaymentsEnabled(),
                message: "Your order is recorded. Online checkout will become available after NEXHOST payment providers are configured and verified."
            }
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[BILLING ORDER]", error.message);
        return res.status(status).json({
            success: false,
            message: status >= 500 ? "Unable to create your order." : error.message
        });
    }
}

async function listOrders(req, res) {
    try {
        const orders = await billing.listOrders(req.user.id);
        return res.json({ success: true, orders });
    } catch (error) {
        console.error("[BILLING ORDERS]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve payment history." });
    }
}

async function getSubscription(req, res) {
    try {
        const subscription = await billing.getCurrentSubscription(req.user.id);
        return res.json({ success: true, subscription });
    } catch (error) {
        console.error("[BILLING SUBSCRIPTION]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve subscription." });
    }
}

module.exports = { listPlans, createOrder, listOrders, getSubscription };
