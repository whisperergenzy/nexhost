const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const runtimeEntry = path.join(__dirname, "..", "server", "runtimes");

test("development defaults to the disabled runtime without Docker", () => {
    const script = `
        const runtime = require(${JSON.stringify(runtimeEntry)});
        if (runtime.driver !== "disabled") process.exit(2);
        runtime.startBot().then(
            () => process.exit(3),
            error => {
                if (error.code !== "BOT_RUNTIME_DISABLED") process.exit(4);
                if (!error.message.includes("local development")) process.exit(5);
            }
        );
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        env: {
            ...process.env,
            NODE_ENV: "development",
            BOT_RUNTIME_DRIVER: ""
        }
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("production refuses the disabled runtime", () => {
    const script = `require(${JSON.stringify(runtimeEntry)});`;
    const result = spawnSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        env: {
            ...process.env,
            NODE_ENV: "production",
            BOT_RUNTIME_DRIVER: "disabled"
        }
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Only the isolated Docker runtime is permitted in production/);
});
