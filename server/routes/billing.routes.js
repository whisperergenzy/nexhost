const express = require("express");
const authenticate = require("../middleware/auth");
const controller = require("../controllers/billing.controller");

const router = express.Router();
router.use(authenticate);
router.post("/admin/server-products", controller.createServerProduct);
router.patch("/admin/server-products/:productId/active", controller.setServerProductActive);
router.put("/admin/server-products/:productId/regional-price", controller.setRegionalServerPrice);
router.get("/server-products", controller.listServerProducts);
router.post("/server-orders", controller.createServerOrder);
router.get("/server-subscriptions", controller.listServerSubscriptions);
router.patch("/servers/:serverId/auto-renew", controller.setServerAutoRenew);
router.post("/servers/:serverId/cancel", controller.cancelServerSubscription);
router.post("/servers/:serverId/downgrade", controller.scheduleServerDowngrade);
router.get("/receipts", controller.listReceipts);
router.post("/orders/:orderId/refund-requests", controller.requestRefund);
router.patch("/admin/refunds/:refundId", controller.reviewRefund);
router.get("/plans", controller.listPlans);
router.post("/plans", controller.createPlan);
router.patch("/plans/:id/active", controller.setPlanActive);
router.post("/orders", controller.createOrder);
router.get("/orders", controller.listOrders);
router.get("/subscription", controller.getSubscription);
router.get("/admin/reconciliation", controller.listPaymentReconciliation);
router.get("/admin/reconciliation/:orderId/observations", controller.listReconciliationObservations);
router.post("/admin/reconciliation/:orderId/observations", controller.recordReconciliationObservation);

module.exports = router;
