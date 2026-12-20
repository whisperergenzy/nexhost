const express = require("express");
const multer = require("multer");
const authenticate = require("../middleware/auth");
const botMutationLock = require("../middleware/bot-lifecycle-lock");
const controller = require("../controllers/server.controller");
const { uploadLimiter } = require("../middleware/rate-limit");

const router = express.Router();
const sourceUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 1 }
});

router.use(authenticate);
router.get("/", controller.listServers);
router.get("/activity", controller.listActivity);
router.get("/uptime", controller.listUptime);
router.post("/", controller.createServer);
router.get("/:id", controller.getServer);
router.get("/:id/installation", controller.getInstallation);
router.post("/:id/start", botMutationLock, controller.startServer);
router.post("/:id/stop", botMutationLock, controller.stopServer);
router.post("/:id/restart", botMutationLock, controller.restartServer);
router.post("/:id/retry", botMutationLock, controller.retryServer);
router.get("/:id/redeploy-preview", controller.previewLatestGitHubCommit);
router.patch("/:id/source/branch", controller.updateGitHubBranch);
router.post("/:id/redeploy", botMutationLock, controller.redeployLatestGitHubSource);
router.delete("/:id", botMutationLock, controller.deleteServer);
router.patch("/:id", botMutationLock, controller.renameServer);
router.post("/:id/source/github", controller.connectGitHubSource);
router.post("/:id/source", uploadLimiter, sourceUpload.single("file"), controller.uploadSource);

module.exports = router;
