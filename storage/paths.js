const path = require("node:path");

// Render persistent disks and other durable volumes should be mounted outside
// the application checkout and selected with NEXHOST_STORAGE_DIR.
// The default preserves the existing local development layout.
const root = path.resolve(
    process.env.NEXHOST_STORAGE_DIR || path.join(__dirname)
);

module.exports = Object.freeze({
    root,
    bots: path.join(root, "bots"),
    snapshots: path.join(root, "snapshots"),
    logs: path.join(root, "logs"),
    quarantine: path.join(root, ".delete-quarantine"),
    encryptionKey: path.join(root, "config-encryption.key"),
    sqlite: path.join(root, "nexhost.sqlite")
});
