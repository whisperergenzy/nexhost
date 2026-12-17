function createRuntime() {
    const requestedDriver = process.env.BOT_RUNTIME_DRIVER;
    const driver = (requestedDriver || (process.env.NODE_ENV === "production" ? "docker" : "disabled")).trim().toLowerCase();
    const isProduction = process.env.NODE_ENV === "production";

    if (isProduction && driver !== "docker") {
        throw new Error(
            "Only the isolated Docker runtime is permitted in production. Configure BOT_RUNTIME_DRIVER=docker."
        );
    }

    if (driver === "disabled") { return require("./disabled.runtime"); }

    if (driver === "local") {
        return require("./local.runtime");
    }

    if (driver === "docker") {
        return require("./docker.runtime");
    }

    throw new Error(`Unsupported bot runtime driver: ${driver}`);
}

module.exports = createRuntime();
