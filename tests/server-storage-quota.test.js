const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getDirectorySize, FREE_SERVER_STORAGE_BYTES } = require("../server/services/server-storage-quota.service");

test("server storage accounting includes nested regular files", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexhost-server-quota-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, "assets", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "index.js"), "12345");
    fs.writeFileSync(path.join(root, "assets", "nested", "data.bin"), Buffer.alloc(17));
    assert.equal(await getDirectorySize(root), 22);
});

test("server storage accounting does not follow symbolic links", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexhost-server-quota-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexhost-quota-outside-"));
    t.after(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(outside, "private.bin"), Buffer.alloc(100));
    fs.symlinkSync(outside, path.join(root, "linked"), "dir");
    fs.writeFileSync(path.join(root, "inside.bin"), Buffer.alloc(7));
    assert.equal(await getDirectorySize(root), 7);
});

test("free server storage allowance matches the published 512 MiB cap", () => {
    assert.equal(FREE_SERVER_STORAGE_BYTES, 512 * 1024 * 1024);
});
