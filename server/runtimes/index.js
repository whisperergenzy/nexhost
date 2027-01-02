// Records whether the owner's workload should be running. stopAll() stops runtimes
// through their own stopBot, so a panel shutdown leaves the record in place.
function rememberDesiredState(runtime) {
    const { query } = require("../../database/postgres");
    const remember = (botId, ownerId, keepRunning) => query(
        "UPDATE bots SET keep_running = $3 WHERE id = $1 AND owner_id = $2",
        [botId, ownerId, keepRunning]
    );
    return {
        ...runtime,
        async startBot(botId, ownerId) {
            const result = await runtime.startBot(botId, ownerId);
            await remember(botId, ownerId, true);
            return result;
        },
        async stopBot(botId, ownerId) {
            await remember(botId, ownerId, false);
            return runtime.stopBot(botId, ownerId);
        }
    };
}

function createRuntime() {
    const requestedDriver = process.env.BOT_RUNTIME_DRIVER;
    const driver = (requestedDriver || "docker").trim().toLowerCase();
    const isProduction = process.env.NODE_ENV === "production";

    if (isProduction && driver !== "docker") {
        throw new Error(
            "Only the isolated Docker runtime is permitted in production. Configure BOT_RUNTIME_DRIVER=docker."
        );
    }

    if (driver === "disabled") {
        const runtime = require("./disabled.runtime");
        runtime.driver = driver;
        return runtime;
    }

    if (driver === "local") {
        const runtime = require("./local.runtime");
        runtime.driver = driver;
        return rememberDesiredState(runtime);
    }

    if (driver === "docker") {
        const runtime = require("./docker.runtime");
        runtime.driver = driver;
        return rememberDesiredState(runtime);
    }

    throw new Error(`Unsupported bot runtime driver: ${driver}`);
}

module.exports = createRuntime();
