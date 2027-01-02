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

async function createPlan(req, res) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access required." });
    }
    try {
        const body = req.body || {};
        const plan = await billing.createPlan({
            id: body.id,
            name: body.name,
            description: body.description,
            amountMinor: body.amountMinor,
            currency: body.currency || "XAF",
            billingInterval: body.billingInterval,
            serverLimit: body.serverLimit,
            runningServerLimit: body.runningServerLimit,
            storageLimitBytes: body.storageLimitBytes,
            allowedPaymentMethods: body.allowedPaymentMethods
        });
        return res.status(201).json({ success: true, plan });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[BILLING CREATE PLAN]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to create plan." : error.message });
    }
}

async function setPlanActive(req, res) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access required." });
    }
    try {
        const plan = await billing.setPlanActive(req.params.id, req.body?.isActive);
        return res.json({ success: true, plan });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[BILLING UPDATE PLAN]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to update plan." : error.message });
    }
}

const bankTransfer = require("../services/bank-transfer.service");
const cryptoTransfer = require("../services/crypto-transfer.service");

// Tells the admin inbox that a buyer is waiting for confirmation. Never blocks or fails the buyer's request.
function notifyAdminOfPaymentReview({ method, orderId, buyerEmail, reference }) {
    const { sendPaymentReviewEmail } = require("../services/email.service");
    const { query } = require("../../database/postgres");
    query("SELECT amount_minor, currency FROM payment_orders WHERE id = $1", [orderId])
        .then(result => {
            const row = result.rows[0];
            const amountText = row ? `${row.amount_minor} minor units ${row.currency}` : "unknown";
            return sendPaymentReviewEmail({
                method,
                orderId,
                buyerEmail,
                amountText,
                reference: String(reference || "").slice(0, 180)
            });
        })
        .catch(error => console.error("[PAYMENT REVIEW EMAIL]", error.message));
}

async function submitCryptoTransactionHash(req, res) {
    try {
        const body = req.body || {};
        const event = await cryptoTransfer.submitTransactionHash({
            orderId: req.params.orderId,
            ownerId: req.user.id,
            transactionHash: body.transactionHash
        });
        notifyAdminOfPaymentReview({ method: "crypto", orderId: req.params.orderId, buyerEmail: req.user.email, reference: body.transactionHash });
        return res.status(201).json({
            success: true,
            message: "Thanks. NEXHOST will confirm your payment after checking the transaction on the blockchain.",
            event: { id: event.id, result: event.result }
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status === 500) console.error("[CRYPTO HASH SUBMIT]", error.message);
        return res.status(status).json({ success: false, message: status === 500 ? "Unable to record the transaction hash." : error.message });
    }
}

async function confirmCryptoTransaction(req, res) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access required." });
    }
    try {
        const body = req.body || {};
        const result = await cryptoTransfer.confirmTransaction({
            orderId: req.params.orderId,
            adminId: req.user.id,
            transactionHash: body.transactionHash,
            observedAmountMinor: body.observedAmountMinor,
            note: body.note
        });
        return res.status(200).json({
            success: true,
            message: result.duplicate ? "This payment was already confirmed." : result.creditedToBalance
                ? `Payment confirmed and added to the customer's balance. ${result.reason}`
                : "Crypto payment confirmed and the order was activated.",
            duplicate: result.duplicate
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status === 500) console.error("[CRYPTO CONFIRM]", error.message);
        return res.status(status).json({ success: false, message: status === 500 ? "Unable to confirm the crypto payment." : error.message });
    }
}

async function submitBankTransferReference(req, res) {
    try {
        const body = req.body || {};
        const event = await bankTransfer.submitTransferReference({
            orderId: req.params.orderId,
            ownerId: req.user.id,
            transferReference: body.transferReference
        });
        notifyAdminOfPaymentReview({ method: "bank", orderId: req.params.orderId, buyerEmail: req.user.email, reference: body.transferReference });
        return res.status(201).json({
            success: true,
            message: "Thanks. NEXHOST will confirm your transfer after checking the bank account.",
            event: { id: event.id, result: event.result }
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status === 500) console.error("[BANK TRANSFER REFERENCE]", error.message);
        return res.status(status).json({ success: false, message: status === 500 ? "Unable to record the transfer reference." : error.message });
    }
}

async function confirmBankTransfer(req, res) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access required." });
    }
    try {
        const body = req.body || {};
        const result = await bankTransfer.confirmTransfer({
            orderId: req.params.orderId,
            adminId: req.user.id,
            transferReference: body.transferReference,
            observedAmountMinor: body.observedAmountMinor,
            observedCurrency: body.observedCurrency,
            note: body.note
        });
        return res.status(200).json({
            success: true,
            message: result.duplicate ? "This transfer was already confirmed." : result.creditedToBalance
                ? `Payment confirmed and added to the customer's balance. ${result.reason}`
                : "Bank transfer confirmed and the order was activated.",
            duplicate: result.duplicate
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status === 500) console.error("[BANK TRANSFER CONFIRM]", error.message);
        return res.status(status).json({ success: false, message: status === 500 ? "Unable to confirm the bank transfer." : error.message });
    }
}

async function payOrderWithBalance(req, res) {
    try {
        await billing.payOrderWithBalance({ ownerId: req.user.id, orderId: req.params.orderId });
        return res.status(200).json({ success: true, message: "Paid from your balance." });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status === 500) console.error("[BALANCE PAYMENT]", error.message);
        return res.status(status).json({ success: false, message: status === 500 ? "Unable to pay from the balance." : error.message });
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

        const bankDetails = result.order.payment_method === "bank" ? bankTransfer.instructions() : null;
        const cryptoDetails = result.order.payment_method === "crypto" ? cryptoTransfer.instructions() : null;
        return res.status(202).json({
            success: true,
            order: { ...result.order, bankInstructions: bankDetails, cryptoInstructions: cryptoDetails },
            reused: result.reused,
            checkout: {
                available: false,
                livePaymentsEnabled: false,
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


async function createServerOrder(req, res) {
    try {
        const body = req.body || {};
        const result = await billing.createServerOrder({
            ownerId: req.user.id,
            productId: body.productId,
            serverName: body.serverName,
            applicationType: body.applicationType,
            runtime: body.runtime,
            paymentMethod: body.paymentMethod,
            countryCode: body.countryCode,
            currency: body.currency,
            idempotencyKey: body.idempotencyKey,
            autoRenew: body.autoRenew === true,
            billingInterval: body.interval || "monthly"
        });
        const bankDetails = result.order.payment_method === "bank" ? bankTransfer.instructions() : null;
        const cryptoDetails = result.order.payment_method === "crypto" ? cryptoTransfer.instructions() : null;
        return res.status(202).json({
            success: true,
            order: { ...result.order, bankInstructions: bankDetails, cryptoInstructions: cryptoDetails },
            reused: result.reused,
            checkout: {
                available: false,
                livePaymentsEnabled: false,
                message: "Your server order is recorded. The server will be provisioned only after a payment provider verifies settlement."
            }
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[SERVER PURCHASE ORDER]", error.message);
        return res.status(status).json({
            success: false,
            message: status >= 500 ? "Unable to create your server order." : error.message
        });
    }
}

async function createBalanceTopup(req, res) {
    try {
        const body = req.body || {};
        const result = await billing.createBalanceTopupOrder({
            ownerId: req.user.id,
            amountMinor: body.amountMinor,
            currency: body.currency,
            paymentMethod: body.paymentMethod,
            idempotencyKey: body.idempotencyKey
        });
        const order = result.order;
        const bankDetails = order.payment_method === "bank" ? bankTransfer.instructions() : null;
        const cryptoDetails = order.payment_method === "crypto" ? cryptoTransfer.instructions() : null;
        return res.status(result.reused ? 200 : 202).json({
            success: true,
            order: { ...order, bankInstructions: bankDetails, cryptoInstructions: cryptoDetails },
            reused: result.reused
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[BALANCE TOPUP]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to create the top-up order." : error.message });
    }
}

async function listAdminBalances(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const result = await billing.listAdminBalances({ limit: 100 });
        return res.json({ success: true, ...result });
    } catch (error) {
        console.error("[ADMIN BALANCES]", error.message);
        return res.status(500).json({ success: false, message: "Unable to load account balances." });
    }
}

async function creditAdminRefund(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const body = req.body || {};
        const result = await billing.creditRefund({
            adminId: req.user.id,
            ownerId: body.ownerId,
            currency: body.currency,
            amountMinor: body.amountMinor,
            reference: body.reference,
            note: body.note
        });
        return res.status(201).json({ success: true, ...result });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[ADMIN REFUND CREDIT]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to credit the refund." : error.message });
    }
}

async function getBalance(req, res) {
    try {
        const result = await billing.getAccountBalances(req.user.id);
        return res.json({ success: true, ...result });
    } catch (error) {
        console.error("[BALANCE READ]", error.message);
        return res.status(500).json({ success: false, message: "Unable to load the account balance." });
    }
}

async function listOrders(req, res) {
    try {
        const orders = await billing.listOrders(req.user.id);
        const withInstructions = orders.map(order => ({
            ...order,
            bankInstructions: order.payment_method === "bank" ? bankTransfer.instructions() : null,
            cryptoInstructions: order.payment_method === "crypto" ? cryptoTransfer.instructions() : null
        }));
        return res.json({ success: true, orders: withInstructions });
    } catch (error) {
        console.error("[BILLING ORDERS]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve payment history." });
    }
}

async function listPaymentReconciliation(req, res) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access required." });
    }
    try {
        const status = typeof req.query.status === "string" ? req.query.status : "all";
        const paymentMethod = typeof req.query.method === "string" ? req.query.method : "all";
        const orders = await billing.listPaymentReconciliation({ status, paymentMethod, limit: 100 });
        return res.json({ success: true, orders });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[BILLING RECONCILIATION]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to retrieve payment reconciliation queue." : error.message });
    }
}

async function listReconciliationObservations(req, res) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access required." });
    }
    try {
        const observations = await billing.listReconciliationObservations(req.params.orderId);
        return res.json({ success: true, observations });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[BILLING RECONCILIATION AUDIT]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to retrieve reconciliation audit." : error.message });
    }
}

async function recordReconciliationObservation(req, res) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access required." });
    }
    try {
        const body = req.body || {};
        const observation = await billing.recordReconciliationObservation({
            orderId: req.params.orderId,
            actorId: req.user.id,
            paymentMethod: body.paymentMethod,
            result: body.result,
            externalReference: body.externalReference,
            observedAmountMinor: body.observedAmountMinor ?? null,
            observedCurrency: body.observedCurrency ?? null,
            networkAsset: body.networkAsset,
            note: body.note
        });
        return res.status(201).json({
            success: true,
            observation,
            paymentStatusChanged: false,
            subscriptionActivated: false
        });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[BILLING RECONCILIATION AUDIT]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to record reconciliation observation." : error.message });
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



async function createServerProduct(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const body = req.body || {};
        const product = await billing.createServerProduct({
            id: body.id, name: body.name, description: body.description,
            cpuCores: body.cpuCores, memoryMb: body.memoryMb,
            includedStorageBytes: body.includedStorageBytes,
            amountMinor: body.amountMinor, sortOrder: body.sortOrder
        });
        return res.status(201).json({ success: true, product });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[SERVER PRODUCT CREATE]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to create server product." : error.message });
    }
}

async function setRegionalServerPrice(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const body = req.body || {};
        const price = await billing.setRegionalServerPrice({
            productId: req.params.productId, countryCode: body.countryCode,
            currency: body.currency, paymentMethod: body.paymentMethod,
            amountMinor: body.amountMinor, isActive: body.isActive !== false
        });
        return res.status(201).json({ success: true, price });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[REGIONAL SERVER PRICE]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to save regional price." : error.message });
    }
}

async function setServerProductActive(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const product = await billing.setServerProductActive(req.params.productId, req.body?.isActive);
        return res.json({ success: true, product });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[SERVER PRODUCT STATUS]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to update server product." : error.message });
    }
}

async function listServerProducts(req, res) {
    try {
        const products = await billing.listServerProducts({
            countryCode: req.query.country || "US",
            currency: req.query.currency || "USD",
            paymentMethod: req.query.method || "bank"
        });
        return res.json({ success: true, products });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[SERVER PRODUCTS]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to retrieve server products." : error.message });
    }
}

async function listServerSubscriptions(req, res) {
    try {
        const subscriptions = await billing.listServerSubscriptions(req.user.id);
        return res.json({ success: true, subscriptions });
    } catch (error) {
        console.error("[SERVER SUBSCRIPTIONS]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve server subscriptions." });
    }
}

async function setServerAutoRenew(req, res) {
    try {
        const subscription = await billing.setServerAutoRenew({
            ownerId: req.user.id,
            serverId: req.params.serverId,
            enabled: req.body?.enabled
        });
        return res.json({ success: true, subscription });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[SERVER AUTO RENEW]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to update automatic renewal." : error.message });
    }
}

async function cancelServerSubscription(req, res) {
    try {
        const subscription = await billing.cancelServerSubscription({
            ownerId: req.user.id,
            serverId: req.params.serverId
        });
        return res.json({ success: true, subscription });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[SERVER CANCELLATION]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to cancel server subscription." : error.message });
    }
}

async function scheduleServerDowngrade(req, res) {
    try {
        const subscription = await billing.scheduleServerDowngrade({
            ownerId: req.user.id,
            serverId: req.params.serverId,
            productId: req.body?.productId
        });
        return res.json({ success: true, subscription });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[SERVER DOWNGRADE]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to schedule downgrade." : error.message });
    }
}

async function listReceipts(req, res) {
    try {
        const receipts = await billing.listPaymentReceipts(req.user.id);
        return res.json({ success: true, receipts });
    } catch (error) {
        console.error("[PAYMENT RECEIPTS]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve receipts." });
    }
}


async function listAdminServerOverview(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const result = await billing.listAdminServerOverview({ limit: 300 });
        return res.json({ success: true, ...result });
    } catch (error) {
        console.error("[ADMIN SERVER OVERVIEW]", error.message);
        return res.status(500).json({ success: false, message: "Unable to retrieve platform servers." });
    }
}

async function listAdminRefunds(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const refunds = await billing.listAdminPaymentRefunds({
            status: req.query.status || "all",
            limit: 100
        });
        return res.json({ success: true, refunds });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[ADMIN REFUNDS]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to retrieve refund requests." : error.message });
    }
}

async function reviewRefund(req, res) {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
    try {
        const refund = await billing.reviewPaymentRefund({
            refundId: req.params.refundId,
            actorId: req.user.id,
            status: req.body?.status,
            note: req.body?.note
        });
        return res.json({ success: true, refund, moneyTransferred: false });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[REFUND REVIEW]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to review refund request." : error.message });
    }
}

async function requestRefund(req, res) {
    try {
        const refund = await billing.requestPaymentRefund({
            ownerId: req.user.id,
            orderId: req.params.orderId,
            reason: req.body?.reason
        });
        return res.status(201).json({ success: true, refund });
    } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        if (status >= 500) console.error("[REFUND REQUEST]", error.message);
        return res.status(status).json({ success: false, message: status >= 500 ? "Unable to submit refund request." : error.message });
    }
}

function sendBillingError(res, error, label) {
    const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (status >= 500) console.error(label, error.message);
    return res.status(status).json({ success: false, message: status >= 500 ? "Unable to create your order." : error.message });
}

const FOLLOW_UP_CHECKOUT = {
    available: false,
    livePaymentsEnabled: false,
    message: "Your order is recorded. It takes effect only after a payment provider verifies settlement."
};

async function createServerRenewalOrder(req, res) {
    try {
        const body = req.body || {};
        const result = await billing.createServerRenewalOrder({
            ownerId: req.user.id, serverId: req.params.serverId, interval: body.interval || "monthly",
            paymentMethod: body.paymentMethod, countryCode: body.countryCode, currency: body.currency,
            idempotencyKey: body.idempotencyKey
        });
        return res.status(202).json({ success: true, order: result.order, reused: result.reused, checkout: FOLLOW_UP_CHECKOUT });
    } catch (error) { return sendBillingError(res, error, "[SERVER RENEWAL ORDER]"); }
}

async function createServerUpgradeOrder(req, res) {
    try {
        const body = req.body || {};
        const result = await billing.createServerUpgradeOrder({
            ownerId: req.user.id, serverId: req.params.serverId, targetProductId: body.productId,
            paymentMethod: body.paymentMethod, countryCode: body.countryCode, currency: body.currency,
            idempotencyKey: body.idempotencyKey
        });
        return res.status(202).json({ success: true, order: result.order, reused: result.reused, checkout: FOLLOW_UP_CHECKOUT });
    } catch (error) { return sendBillingError(res, error, "[SERVER UPGRADE ORDER]"); }
}


async function startMobileMoneyCheckout(req, res) {
    try {
        const body = req.body || {};
        const result = await require("../services/mobile-money-checkout.service").startMobileMoneyCheckout({
            ownerId: req.user.id,
            orderId: req.params.orderId,
            provider: body.provider,
            phone: body.phone
        });
        return res.status(result.reused ? 200 : 201).json({
            success: true,
            providerReference: result.providerReference,
            reused: result.reused,
            message: "Confirm the payment prompt on your phone. Your server starts after the payment is confirmed."
        });
    } catch (error) { return sendBillingError(res, error, "[MOBILE MONEY CHECKOUT]"); }
}

module.exports = { payOrderWithBalance, createBalanceTopup, getBalance, listAdminBalances, creditAdminRefund, submitBankTransferReference, confirmBankTransfer, submitCryptoTransactionHash, confirmCryptoTransaction, listAdminServerOverview, listAdminRefunds, startMobileMoneyCheckout, createServerRenewalOrder, createServerUpgradeOrder, listPlans, createPlan, setPlanActive, createOrder, createServerOrder, listOrders, listPaymentReconciliation, listReconciliationObservations, recordReconciliationObservation, getSubscription, listServerProducts, listServerSubscriptions, setServerAutoRenew, cancelServerSubscription, scheduleServerDowngrade, listReceipts, requestRefund, reviewRefund, createServerProduct, setRegionalServerPrice, setServerProductActive };
