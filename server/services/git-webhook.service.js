"use strict";

const crypto = require("node:crypto");
const { query } = require("../../database/postgres");
const gitDeploy = require("./git-deploy.service");
const { parseGitHubRepository, isFullCommitSha } = require("./git-validation");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DELIVERY_ID = /^[A-Za-z0-9-]{8,64}$/;
const NULL_SHA = /^0+$/;
const DELIVERY_RETENTION_DAYS = 30;

// Constant-time HMAC-SHA256 check of GitHub's X-Hub-Signature-256 header
// against the exact bytes GitHub sent.
function verifySignature(rawBody, header, secret) {
    if (!Buffer.isBuffer(rawBody) || typeof secret !== "string" || !secret) return false;
    if (typeof header !== "string" || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;
    const provided = Buffer.from(header.slice("sha256=".length), "hex");
    const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

function result(status, body) {
    return { status, body: { success: status < 400, ...body } };
}

async function recordDelivery(botId, deliveryId, event, sha, outcome) {
    const inserted = await query(`
        INSERT INTO git_webhook_deliveries (bot_id, delivery_id, event, commit_sha, outcome)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (bot_id, delivery_id) DO NOTHING
        RETURNING delivery_id
    `, [botId, deliveryId, event, sha || null, outcome]);
    return inserted.rowCount === 1;
}

async function finishDelivery(botId, deliveryId, outcome, deploymentId = null) {
    await query(
        "UPDATE git_webhook_deliveries SET outcome = $1, deployment_id = $2 WHERE bot_id = $3 AND delivery_id = $4",
        [outcome, deploymentId, botId, deliveryId]
    ).catch(() => {});
}

async function sameCommitInFlight(botId, sha) {
    const found = await query(`
        SELECT 1 FROM deployments d
        JOIN deployment_git_sources gs ON gs.deployment_id = d.id
        WHERE d.bot_id = $1 AND d.source_type = 'git'
          AND d.status = ANY($2::text[]) AND gs.commit_sha = $3
        LIMIT 1
    `, [botId, gitDeploy.ACTIVE_STATUSES, sha]);
    return found.rowCount > 0;
}

// Handles one GitHub webhook request. Nothing from the body is parsed or
// acted on until the signature has been verified with the server's secret.
async function handleGitHubWebhook({ botId, headers, rawBody }) {
    if (typeof botId !== "string" || !UUID.test(botId)) return result(404, { message: "Webhook not found." });

    const config = await gitDeploy.getWebhookConfig(botId);
    if (!config || config.sourceType !== "github" || !config.secret) {
        return result(404, { message: "Webhook not found." });
    }

    if (!verifySignature(rawBody, headers["x-hub-signature-256"], config.secret)) {
        return result(401, { message: "Invalid webhook signature." });
    }

    const event = String(headers["x-github-event"] || "");
    const deliveryId = String(headers["x-github-delivery"] || "");
    if (!DELIVERY_ID.test(deliveryId) || !/^[a-z_]{1,40}$/.test(event)) {
        return result(400, { message: "Missing or invalid GitHub delivery headers." });
    }

    let payload;
    try {
        payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
        return result(400, { message: "Webhook payload is not valid JSON." });
    }
    if (!payload || typeof payload !== "object") return result(400, { message: "Invalid webhook payload." });

    // Opportunistic pruning keeps the delivery log bounded.
    if (Math.random() < 0.02) {
        query("DELETE FROM git_webhook_deliveries WHERE received_at < CURRENT_TIMESTAMP - make_interval(days => $1)",
            [DELIVERY_RETENTION_DAYS]).catch(() => {});
    }

    if (event === "ping") {
        const fresh = await recordDelivery(botId, deliveryId, event, null, "pong");
        return result(200, { message: "pong", duplicate: !fresh });
    }

    if (event !== "push") {
        await recordDelivery(botId, deliveryId, event, null, "ignored_event");
        return result(202, { message: `Ignored ${event} event.` });
    }

    const after = String(payload.after || "").toLowerCase();
    const fresh = await recordDelivery(botId, deliveryId, event, isFullCommitSha(after) ? after : null, "received");
    if (!fresh) return result(200, { message: "Duplicate delivery ignored.", duplicate: true });

    if (!config.autoDeploy) {
        await finishDelivery(botId, deliveryId, "ignored_disabled");
        return result(202, { message: "Deploy on every push is disabled for this server." });
    }

    const repository = parseGitHubRepository(config.sourceUrl);
    const fullName = String(payload.repository?.full_name || "").toLowerCase();
    if (fullName !== repository.fullName.toLowerCase()) {
        await finishDelivery(botId, deliveryId, "ignored_repository");
        return result(202, { message: "Push ignored: it is not for the connected repository." });
    }

    if (payload.ref !== `refs/heads/${config.branch}`) {
        await finishDelivery(botId, deliveryId, "ignored_branch");
        return result(202, { message: "Push ignored: it is not for the configured branch." });
    }

    if (payload.deleted === true || !isFullCommitSha(after) || NULL_SHA.test(after)) {
        await finishDelivery(botId, deliveryId, "ignored_invalid");
        return result(202, { message: "Push ignored: no commit to deploy." });
    }

    if (after === config.deployedCommitSha) {
        await finishDelivery(botId, deliveryId, "ignored_current");
        return result(200, { message: "This commit is already deployed." });
    }

    if (await sameCommitInFlight(botId, after)) {
        await finishDelivery(botId, deliveryId, "ignored_duplicate");
        return result(200, { message: "This commit is already being deployed." });
    }

    try {
        const started = await gitDeploy.startDeployment({
            botId,
            commitSha: after,
            trigger: "webhook",
            initiatedByLabel: "GitHub push"
        });
        await finishDelivery(botId, deliveryId, "deployed", started.deployment.id);
        return result(202, { message: "Deployment started.", deploymentId: started.deployment.id });
    } catch (error) {
        if (error.code === "GIT_DEPLOY_BUSY") {
            await gitDeploy.setPendingCommit(botId, after);
            await finishDelivery(botId, deliveryId, "pending");
            return result(202, { message: "A deployment is running; this push will be deployed next." });
        }
        await finishDelivery(botId, deliveryId, `error:${error.code || "unknown"}`);
        console.error("[GIT WEBHOOK]", botId, error.message);
        return result(error.status && error.status < 500 ? error.status : 502, {
            message: "The push could not be deployed. Review the server's deployment history."
        });
    }
}

module.exports = { handleGitHubWebhook, verifySignature };
