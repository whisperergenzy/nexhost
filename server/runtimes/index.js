function createRuntime() {
    const requestedDriver = process.env.BOT_RUNTIME_DRIVER;
    const driver = (requestedDriver || "docker").trim().toLowerCase();
    const isProduction = process.env.NODE_ENV === "production";

    if (isProduction && driver !== "docker") {
        throw new Error(
            "Local bot runtime is disabled in production. Configure BOT_RUNTIME_DRIVER=docker."
        );
    }

    if (driver === "local") {
        return require("./local.runtime");
    }

    if (driver === "docker") {
        return require("./docker.runtime");
    }

    throw new Error(`Unsupported bot runtime driver: ${driver}`);
}

module.exports = createRuntime();
