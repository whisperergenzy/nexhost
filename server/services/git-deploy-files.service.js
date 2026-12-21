"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const storage = require("../../storage/paths");
const { extractZip } = require("./bot-upload.service");
const storageQuota = require("./server-storage-quota.service");

// Applies a Git snapshot to a server directory *in place*.
//
// Unlike a whole-directory swap this keeps the directory identity (a running
// process keeps a valid working directory), preserves every file the
// deployment does not own (databases, .env files, uploads, node_modules) and
// can be undone completely if anything fails part-way through:
//
//   1. The archive is extracted into a private staging directory and checked
//      (path safety, archive limits, storage allowance) before the server
//      directory is touched.
//   2. Files owned by the previous deployment but absent from the new one are
//      moved to a backup directory. Files about to be overwritten are moved
//      there too. New files are then renamed in from staging.
//   3. On any error every move is reversed; on success the backup is deleted.

function botsDirectory() {
    return storage.bots;
}

function isInside(parent, child) {
    const relative = path.relative(parent, child);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function lstatOrNull(target) {
    try {
        return await fs.promises.lstat(target);
    } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
    }
}

// Rejects destinations whose existing parents are symbolic links or files, so
// a deployment can never be redirected outside the server directory.
async function assertSafeDestination(root, relativePath) {
    const segments = relativePath.split("/");
    let current = root;

    for (let index = 0; index < segments.length; index++) {
        current = path.join(current, segments[index]);
        const info = await lstatOrNull(current);
        const isLast = index === segments.length - 1;

        if (!info) return; // nothing deeper can exist either
        if (info.isSymbolicLink()) {
            throw new Error(`Deployment path "${relativePath}" conflicts with a symbolic link and was not written.`);
        }
        if (!isLast && !info.isDirectory()) {
            throw new Error(`Deployment path "${relativePath}" conflicts with an existing file.`);
        }
        if (isLast && info.isDirectory()) {
            throw new Error(`Deployment file "${relativePath}" conflicts with an existing directory.`);
        }
    }
}

async function stageArchive(bot, archive, { subfolder = "" } = {}) {
    if (!bot || !/^[0-9a-f-]{36}$/i.test(bot.id || "")) throw new Error("Invalid bot ID.");
    if (!Buffer.isBuffer(archive) || archive.length < 4 || archive[0] !== 0x50 || archive[1] !== 0x4B) {
        throw new Error("The repository archive is not a valid ZIP file.");
    }

    await fs.promises.mkdir(botsDirectory(), { recursive: true });
    const staging = path.join(botsDirectory(), `.deploy-staging-${crypto.randomUUID()}`);
    await fs.promises.mkdir(staging, { mode: 0o700 });

    const files = [];
    try {
        const result = await extractZip(archive, staging, {
            stripRoot: true,
            subfolder: subfolder || undefined,
            collectFiles: files
        });
        return { staging, files, fileCount: result.fileCount, totalSize: result.totalSize };
    } catch (error) {
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

async function discardStaging(staging) {
    if (!staging) return;
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
}

async function applyStagedFiles(bot, staged, { previousManifest = [] } = {}) {
    const target = path.join(botsDirectory(), bot.id);
    await fs.promises.mkdir(target, { recursive: true });

    const newFiles = [...staged.files].sort();
    const newSet = new Set(newFiles);
    const removals = [];

    for (const relative of previousManifest) {
        if (typeof relative !== "string" || newSet.has(relative)) continue;
        const absolute = path.resolve(target, relative);
        if (!isInside(target, absolute)) continue;
        removals.push(relative);
    }

    // Validate every destination before anything is moved.
    for (const relative of newFiles) {
        await assertSafeDestination(target, relative);
    }

    // Estimate bytes replaced so the storage allowance check is accurate.
    let replacedBytes = 0;
    for (const relative of [...newFiles, ...removals]) {
        const info = await lstatOrNull(path.join(target, relative));
        if (info?.isFile()) replacedBytes += info.size;
    }
    await storageQuota.assertProjectedStorage(bot.id, target, staged.totalSize, replacedBytes);

    const backup = path.join(botsDirectory(), `.deploy-backup-${crypto.randomUUID()}`);
    await fs.promises.mkdir(backup, { mode: 0o700 });

    const journal = [];
    const createdDirectories = [];

    async function moveToBackup(relative) {
        const source = path.join(target, relative);
        const info = await lstatOrNull(source);
        if (!info) return false;
        if (info.isSymbolicLink() || !info.isFile()) return false;
        const destination = path.join(backup, relative);
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        await fs.promises.rename(source, destination);
        journal.push({ type: "backup", relative });
        return true;
    }

    async function ensureDirectory(directory) {
        const missing = [];
        let current = directory;
        while (isInside(target, current) && !(await lstatOrNull(current))) {
            missing.unshift(current);
            current = path.dirname(current);
        }
        for (const entry of missing) {
            await fs.promises.mkdir(entry);
            createdDirectories.push(entry);
        }
    }

    async function undo() {
        for (const action of journal.reverse()) {
            const live = path.join(target, action.relative);
            try {
                if (action.type === "add") {
                    await fs.promises.rm(live, { force: true });
                } else if (action.type === "backup") {
                    await fs.promises.mkdir(path.dirname(live), { recursive: true });
                    await fs.promises.rename(path.join(backup, action.relative), live);
                }
            } catch (error) {
                console.error("[GIT DEPLOY UNDO]", action.type, action.relative, error.message);
            }
        }
        for (const directory of createdDirectories.reverse()) {
            await fs.promises.rmdir(directory).catch(() => {});
        }
    }

    try {
        for (const relative of removals) await moveToBackup(relative);

        for (const relative of newFiles) {
            await assertSafeDestination(target, relative);
            await moveToBackup(relative);
            const destination = path.join(target, relative);
            await ensureDirectory(path.dirname(destination));
            await fs.promises.rename(path.join(staged.staging, relative), destination);
            journal.push({ type: "add", relative });
        }

        // Enforce the allowance on the merged result; undo if it is exceeded.
        await storageQuota.assertDirectoryWithinLimit(bot.id, target);
    } catch (error) {
        await undo();
        await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {});
        throw error;
    }

    await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {});

    return {
        written: newFiles.length,
        removed: removals.length,
        manifest: newFiles
    };
}

// Checks the saved startup file exactly as the runtime does, without ever
// changing it. Returns null when present, otherwise the exact error message.
async function checkStartupFile(botId, entryFile) {
    const root = path.join(botsDirectory(), botId);
    const message = `Cannot find ${entryFile} as the selected startup file. Upload it or choose an existing file.`;

    if (typeof entryFile !== "string" || !entryFile) return message;
    const absolute = path.resolve(root, entryFile);
    if (!isInside(root, absolute)) return message;

    const info = await lstatOrNull(absolute);
    if (!info || !info.isFile() || info.isSymbolicLink()) return message;
    return null;
}

module.exports = {
    stageArchive,
    discardStaging,
    applyStagedFiles,
    checkStartupFile,
    assertSafeDestination
};
