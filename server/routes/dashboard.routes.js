const express = require("express");
const authenticate = require("../middleware/auth");
const controller = require("../controllers/dashboard.controller");

const router = express.Router();
router.use(authenticate);
router.get("/usage", controller.getUsage);
router.get("/notifications", controller.listNotifications);
router.patch("/notifications/:id/read", controller.markNotificationRead);
router.post("/notifications/read-all", controller.markAllNotificationsRead);

module.exports = router;
