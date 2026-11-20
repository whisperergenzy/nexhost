const manager = require("../services/process-manager");

function handleError(res, error) {
    const status = error.message === "Bot not found."
        ? 404
        : error.code === "BOT_RUNNING_PLATFORM_LIMIT"
            ? 503
            : error.code === "BOT_RUNNING_ACCOUNT_LIMIT"
                ? 429
                : error.code === "BOT_ALREADY_RESERVED"
                    ? 409
                    : 400;

    return res.status(status).json({
        success: false,
        message: error.message || "Process operation failed."
    });
}

async function start(req, res) {
    try {
        const result = await manager.startBot(req.params.id, req.user.id);

        return res.json({
            success: true,
            message: "Bot started successfully.",
            process: result
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function stop(req, res) {
    try {
        const result = await manager.stopBot(req.params.id, req.user.id);

        return res.json({
            success: true,
            message: "Bot stopped successfully.",
            process: result
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function status(req, res) {
    try {
        return res.json({
            success: true,
            process: await manager.getBotStatus(req.params.id, req.user.id)
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function logs(req, res) {
    try {
        const result = await manager.getBotLogs(
            req.params.id,
            req.user.id
        );

        return res.json({
            success: true,
            botId: req.params.id,
            logs: result
        });
    } catch (error) {
        return handleError(res, error);
    }
}

module.exports = { start, stop, status, logs };

module.exports.restart = async function(req, res) {
    try {
        await manager.stopBot(req.params.id, req.user.id);
        const result = await manager.startBot(req.params.id, req.user.id);

        return res.json({
            success: true,
            message: "Bot restarted successfully.",
            process: result
        });
    } catch (error) {
        return handleError(res, error);
    }
};


module.exports.resources = async function(req, res) {
    try {
        const result = await manager.getBotResourceUsage(
            req.params.id,
            req.user.id
        );

        return res.json({
            success: true,
            resources: result
        });
    } catch (error) {
        return handleError(res, error);
    }
};
