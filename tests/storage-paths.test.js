const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const pathsModule = path.resolve(__dirname, "../storage/paths.js");

function loadWithStorageRoot(storageRoot) {
    const output = execFileSync(process.execPath, [
        "-e",
        `process.stdout.write(JSON.stringify(require(${JSON.stringify(pathsModule)})))`
    ], {
        encoding: "utf8",
        env: {
            ...process.env,
            ...(storageRoot === undefined
                ? { NEXHOST_STORAGE_DIR: "" }
                : { NEXHOST_STORAGE_DIR: storageRoot })
        }
    });

    return JSON.parse(output);
}

test("storage paths preserve the local storage directory by default", () => {
    const paths = loadWithStorageRoot(undefined);
    const root = path.resolve(__dirname, "../storage");

    assert.equal(paths.root, root);
    assert.equal(paths.bots, path.join(root, "bots"));
    assert.equal(paths.snapshots, path.join(root, "snapshots"));
    assert.equal(paths.logs, path.join(root, "logs"));
    assert.equal(paths.quarantine, path.join(root, ".delete-quarantine"));
    assert.equal(paths.encryptionKey, path.join(root, "config-encryption.key"));
    assert.equal(paths.sqlite, path.join(root, "nexhost.sqlite"));
});

test("all runtime storage paths follow the configured persistent volume", () => {
    const root = path.resolve("/var/data/nexhost");
    const paths = loadWithStorageRoot(root);

    assert.equal(paths.root, root);
    assert.equal(paths.bots, path.join(root, "bots"));
    assert.equal(paths.snapshots, path.join(root, "snapshots"));
    assert.equal(paths.logs, path.join(root, "logs"));
    assert.equal(paths.quarantine, path.join(root, ".delete-quarantine"));
    assert.equal(paths.encryptionKey, path.join(root, "config-encryption.key"));
    assert.equal(paths.sqlite, path.join(root, "nexhost.sqlite"));
});
