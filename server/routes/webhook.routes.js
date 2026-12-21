"use strict";

const express = require("express");
const { webhookLimiter } = require("../middleware/rate-limit");
const { handleGitHubWebhook } = require("../services/git-webhook.service");

const router = express.Router();

// The raw body is required to verify GitHub's HMAC signature, so this router
// is mounted before the global JSON parser and parses nothing itself.
router.post(
    "/git/:botId",
    webhookLimiter,
    express.raw({ type: "application/json", limit: "5mb" }),
    async (req, res) => {
        if (!Buffer.isBuffer(req.body)) {
            return res.status(415).json({ success: false, message: "Webhook content type must be application/json." });
        }
        try {
            const outcome = await handleGitHubWebhook({
                botId: req.params.botId,
                headers: req.headers,
                rawBody: req.body
            });
            return res.status(outcome.status).json(outcome.body);
        } catch (error) {
            console.error("[GIT WEBHOOK]", error.message);
            return res.status(500).json({ success: false, message: "Webhook processing failed." });
        }
    }
);

module.exports = router;
