const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

// The installer reads its storage root and runtime driver when it is loaded,
// so each scenario runs in a child process with its own environment.
const installerModule = path.resolve(__dirname, "../server/services/dependency-installer.service.js");

function runScenario(storageRoot, body) {
    const script = `
        const installer = require(${JSON.stringify(installerModule)});
        const fs = require("node:fs");
        const path = require("node:path");
        const botDir = process.argv[1];
        (async () => {
            const out = [];
            const log = [];
            const install = async () => {
                const result = await installer.installDependencies(botDir, chunk => log.push(chunk));
                return { installed: result.installed, upToDate: Boolean(result.upToDate) };
            };
            ${body}
            process.stdout.write(JSON.stringify({ out, log }));
        })().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
    `;
    const botDir = path.join(storageRoot, "bots", crypto.randomUUID());
    fs.mkdirSync(botDir, { recursive: true });
    fs.writeFileSync(path.join(botDir, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }));
    const stdout = execFileSync(process.execPath, ["-e", script, botDir], {
        encoding: "utf8",
        timeout: 120000,
        env: {
            ...process.env,
            NEXHOST_STORAGE_DIR: storageRoot,
            BOT_RUNTIME_DRIVER: "local",
            DATABASE_URL: "postgres://nexhost:unused@127.0.0.1:1/nexhost"
        }
    });
    return { ...JSON.parse(stdout), botDir };
}

test("dependencies install once, then start/restart skips the install while manifests are unchanged", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexhost-deps-"));
    try {
        const { out, log } = runScenario(root, `
            out.push(await install());                       // first start: installs
            out.push(await install());                       // restart: skipped
            out.push(await install());                       // start again: skipped
            fs.writeFileSync(path.join(botDir, "package.json"), JSON.stringify({ name: "app", version: "1.0.1" }));
            out.push(await install());                       // manifest changed: installs
            out.push(await install());                       // and is cached again
        `);
        assert.deepEqual(out.map(item => item.installed), [true, false, false, true, false]);
        assert.deepEqual(out.map(item => item.upToDate), [false, true, true, false, true]);
        assert.ok(log.join("").includes("already up to date"));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("an app with declared dependencies reinstalls when node_modules has been removed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexhost-deps-"));
    try {
        const { out } = runScenario(root, `
            // A local file: dependency installs without any network access.
            const vendor = path.join(botDir, "vendor-lib");
            fs.mkdirSync(vendor);
            fs.writeFileSync(path.join(vendor, "package.json"), JSON.stringify({ name: "vendor-lib", version: "1.0.0" }));
            fs.writeFileSync(path.join(botDir, "package.json"), JSON.stringify({
                name: "app", version: "1.0.0", dependencies: { "vendor-lib": "file:./vendor-lib" }
            }));
            out.push(await install());                                    // installs, creates node_modules
            out.push(await install());                                    // skipped
            fs.rmSync(path.join(botDir, "node_modules"), { recursive: true, force: true });
            out.push(await install());                                    // artefacts missing: installs again
            out.push(await install());                                    // cached again
        `);
        assert.deepEqual(out.map(item => item.installed), [true, false, true, false]);
        assert.deepEqual(out.map(item => item.upToDate), [false, true, false, true]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
