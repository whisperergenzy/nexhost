function createRuntime() {
    const requestedDriver = process.env.BOT_RUNTIME_DRIVER;
    const driver = (requestedDriver || (process.env.NODE_ENV === "production" ? "docker" : "local")).trim().toLowerCase();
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
        return runtime;
    }

    if (driver === "docker") {
        const runtime = require("./docker.runtime");
        runtime.driver = driver;
        return runtime;
    }

    throw new Error(`Unsupported bot runtime driver: ${driver}`);
}

module.exports = createRuntime();
