const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

test("file manager reads bot files from NEXHOST_STORAGE_DIR", t => {
    const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexhost-storage-"));
    const botId = "123e4567-e89b-42d3-a456-426614174000";
    const botDirectory = path.join(storageRoot, "bots", botId);

    fs.mkdirSync(botDirectory, { recursive: true });
    fs.writeFileSync(path.join(botDirectory, "index.js"), "console.log('ok');");

    t.after(() => {
        fs.rmSync(storageRoot, { recursive: true, force: true });
    });

    const servicePath = path.resolve(__dirname, "../server/services/file-manager.service.js");
    const script = `
        const service = require(${JSON.stringify(servicePath)});
        service.listFiles(${JSON.stringify(botId)})
            .then(result => process.stdout.write(JSON.stringify(result)))
            .catch(error => { console.error(error); process.exitCode = 1; });
    `;

    const output = execFileSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        env: {
            ...process.env,
            NEXHOST_STORAGE_DIR: storageRoot
        }
    });

    const result = JSON.parse(output);
    assert.equal(result.path, "");
    assert.deepEqual(result.files.map(file => file.name), ["index.js"]);
});
