const express = require("express");
const router = express.Router();

const authenticate = require("../middleware/auth");
const botMutationLock = require("../middleware/bot-lifecycle-lock");
const botController = require("../controllers/bot.controller");
const fileManager = require("../controllers/file-manager.controller");
const multer = require("multer");
const fileUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const processController = require("../controllers/process.controller");
const uploadBotFile = require("../middleware/bot-upload");
const { uploadLimiter, terminalLimiter } = require("../middleware/rate-limit");

router.use(authenticate);

router.post("/", botController.createBot);
router.post("/:id/upload", botMutationLock, uploadLimiter, uploadBotFile, botController.uploadBotFiles);
router.post("/:id/github", botMutationLock, uploadLimiter, botController.importGitHubRepository);

router.post("/:id/start", botMutationLock, processController.start);
router.post("/:id/stop", botMutationLock, processController.stop);
router.post("/:id/restart", botMutationLock, processController.restart);
router.post("/:id/rollback/:deploymentId", botMutationLock, botController.rollbackDeployment);

router.get("/", botController.listBots);
router.get("/:id", botController.getBot);

router.get("/:id/files", fileManager.list);
router.delete("/:id/files", botMutationLock, fileManager.removeAll);
router.get("/:id/file", fileManager.read);
router.get("/:id/file/download", fileManager.download);
router.put("/:id/file", botMutationLock, fileManager.save);
router.post("/:id/files/create", botMutationLock, fileManager.create);
router.post("/:id/files/folder", botMutationLock, fileManager.folder);
router.post("/:id/files/upload", botMutationLock, uploadLimiter, fileUpload.single("file"), fileManager.upload);
router.patch("/:id/file", botMutationLock, fileManager.rename);
router.delete("/:id/file", botMutationLock, fileManager.remove);




router.get("/:id/config", botController.getBotConfig);
router.put("/:id/config", botMutationLock, botController.updateBotRuntimeConfig);
router.put("/:id/config/startup", botMutationLock, botController.updateBotStartupConfig);
router.put("/:id/config/environment", botMutationLock, botController.updateBotEnvironment);
router.delete("/:id/config/environment/:name", botMutationLock, botController.deleteBotEnvironment);

router.get("/:id/status", processController.status);
router.get("/:id/resources", processController.resources);
router.get("/:id/deployments", botController.listDeployments);
router.get("/:id/logs", processController.logs);
router.delete("/:id/logs", botMutationLock, processController.clearLogs);
router.get("/:id/terminal/status", processController.terminalStatus);
router.post("/:id/terminal", terminalLimiter, processController.terminal);

router.patch("/:id", botMutationLock, botController.updateBot);
router.delete("/:id", botMutationLock, botController.deleteBot);

module.exports = router;
