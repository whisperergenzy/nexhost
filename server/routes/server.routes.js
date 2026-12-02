const express = require("express");
const multer = require("multer");
const authenticate = require("../middleware/auth");
const controller = require("../controllers/server.controller");
const { uploadLimiter } = require("../middleware/rate-limit");

const router = express.Router();
const sourceUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 1 }
});

router.use(authenticate);
router.get("/", controller.listServers);
router.post("/", controller.createServer);
router.get("/:id", controller.getServer);
router.get("/:id/installation", controller.getInstallation);
router.post("/:id/start", controller.startServer);
router.post("/:id/stop", controller.stopServer);
router.post("/:id/restart", controller.restartServer);
router.post("/:id/source", uploadLimiter, sourceUpload.single("file"), controller.uploadSource);

module.exports = router;
