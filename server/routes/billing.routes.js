const express = require("express");
const authenticate = require("../middleware/auth");
const controller = require("../controllers/billing.controller");

const router = express.Router();
router.use(authenticate);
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
