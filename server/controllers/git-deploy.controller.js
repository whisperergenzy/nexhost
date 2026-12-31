"use strict";

const gitDeploy = require("../services/git-deploy.service");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(res, error, fallback) {
    const known = error && error.code && String(error.code).startsWith("GIT");
    const status = Number.isInteger(error?.status)
        ? error.status
        : known ? 400 : error?.code === "GITHUB_API_ERROR" ? 502 : 500;
    if (status >= 500) console.error("[GIT DEPLOY API]", error?.message);
    return res.status(status).json({
        success: false,
        code: error?.code || undefined,
        field: error?.field || undefined,
        message: status >= 500 && !known && error?.code !== "GITHUB_API_ERROR"
            ? fallback
            : (error?.message || fallback)
    });
}

function deploymentRequestLabel(req) {
    return String(req.user.email || "User").slice(0, 120);
}

async function overview(req, res) {
    try {
        return res.json({ success: true, git: await gitDeploy.getOverview(req.params.id, req.user.id) });
    } catch (error) {
        return fail(res, error, "Unable to load Git deployments.");
    }
}

async function updateSettings(req, res) {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const result = await gitDeploy.updateSettings(req.params.id, req.user.id, body);
        return res.json({
            success: true,
            message: "Git deployment settings saved.",
            settings: result.settings,
            webhookSecret: result.webhookSecret
        });
    } catch (error) {
        return fail(res, error, "Unable to save Git deployment settings.");
    }
}

async function regenerateSecret(req, res) {
    try {
        const result = await gitDeploy.regenerateWebhookSecret(req.params.id, req.user.id);
        return res.json({ success: true, message: "A new webhook secret was generated. Update it in GitHub.", webhookSecret: result.webhookSecret });
    } catch (error) {
        return fail(res, error, "Unable to generate a webhook secret.");
    }
}

async function commits(req, res) {
    try {
        const data = await gitDeploy.listCommits(req.params.id, req.user.id, {
            page: req.query.page,
            perPage: req.query.perPage
        });
        return res.json({ success: true, ...data });
    } catch (error) {
        return fail(res, error, "Unable to load commits.");
    }
}

async function history(req, res) {
    try {
        const deployments = await gitDeploy.listHistory(req.params.id, req.user.id);
        return res.json({ success: true, count: deployments.length, deployments });
    } catch (error) {
        return fail(res, error, "Unable to load deployment history.");
    }
}

async function deploymentStatus(req, res) {
    try {
        if (!UUID.test(req.params.deploymentId)) {
            return res.status(400).json({ success: false, message: "Invalid deployment ID." });
        }
        const deployment = await gitDeploy.getDeployment(req.params.id, req.user.id, req.params.deploymentId);
        return res.json({ success: true, deployment });
    } catch (error) {
        return fail(res, error, "Unable to load the deployment.");
    }
}

async function deploy(req, res) {
    try {
        const commitSha = req.body?.commitSha;
        if (commitSha !== undefined && commitSha !== null && typeof commitSha !== "string") {
            return res.status(400).json({ success: false, message: "Enter a valid commit SHA." });
        }
        const started = await gitDeploy.deployCommit({
            botId: req.params.id,
            ownerId: req.user.id,
            commitSha: commitSha || null,
            trigger: "manual",
            initiatedByUserId: req.user.id,
            initiatedByLabel: deploymentRequestLabel(req)
        });
        return res.status(202).json({
            success: true,
            message: `Deployment of ${started.deployment.shortSha} started.`,
            deployment: started.deployment
        });
    } catch (error) {
        return fail(res, error, "Unable to start the deployment.");
    }
}

async function rollback(req, res) {
    try {
        const started = await gitDeploy.rollback({
            botId: req.params.id,
            ownerId: req.user.id,
            trigger: "rollback",
            initiatedByUserId: req.user.id,
            initiatedByLabel: deploymentRequestLabel(req)
        });
        return res.status(202).json({
            success: true,
            message: `Rolling back to ${started.deployment.shortSha}.`,
            deployment: started.deployment
        });
    } catch (error) {
        return fail(res, error, "Unable to start the rollback.");
    }
}

async function changeRepository(req, res) {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const started = await gitDeploy.changeRepository({
            botId: req.params.id,
            ownerId: req.user.id,
            sourceUrl: body.sourceUrl,
            sourceBranch: body.sourceBranch || "main",
            sourceToken: body.sourceToken || "",
            initiatedByUserId: req.user.id,
            initiatedByLabel: deploymentRequestLabel(req)
        });
        return res.status(202).json({
            success: true,
            message: `Repository changed. Deploying ${started.deployment.shortSha} from the new repository.`,
            deployment: started.deployment
        });
    } catch (error) {
        return fail(res, error, "Unable to change the repository.");
    }
}

module.exports = {
    overview,
    updateSettings,
    regenerateSecret,
    commits,
    history,
    deploymentStatus,
    deploy,
    rollback,
    changeRepository
};
