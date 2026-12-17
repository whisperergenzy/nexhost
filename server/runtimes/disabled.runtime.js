const localRuntime = require("./local.runtime");

const DISABLED_MESSAGE =
    "Application execution is disabled in local development. File management, source imports, and the NEXHOST dashboard remain available. Use an isolated Linux host with Docker to run applications.";

function runtimeDisabledError() {
    const error = new Error(DISABLED_MESSAGE);
    error.code = "BOT_RUNTIME_DISABLED";
    return error;
}

async function startBot() {
    throw runtimeDisabledError();
}

async function runBotTerminalCommand() {
    throw runtimeDisabledError();
}

async function openBotTerminalSession() {
    throw runtimeDisabledError();
}

async function getTerminalAvailability() {
    return {
        available: false,
        message: "Interactive terminals and application execution are disabled in local development. Use the Files and Console views; isolated execution requires Docker on a Linux host."
    };
}

module.exports = {
    ...localRuntime,
    driver: "disabled",
    startBot,
    runBotTerminalCommand,
    openBotTerminalSession,
    getTerminalAvailability
};
