require("dotenv").config();
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const storage = require("../storage/paths");
const REPO_ROOT = path.resolve(__dirname, "..");

function inside(parent, candidate) {
    const rel = path.relative(parent, candidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// Runtime dependencies are reproducible from manifests/lockfiles and are
// platform-specific. Do not transfer installed dependency trees or venvs.
const EXCLUDED_DIRS = new Set(["node_modules", ".venv"]);

function files(root, rel = "") {
    const out = [];
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) continue;
        const p = path.join(rel, entry.name);
        const abs = path.join(root, p);
        if (entry.isSymbolicLink()) throw new Error("Symlink refused: " + abs);
        if (entry.isDirectory()) out.push(...files(root, p));
        else if (entry.isFile()) out.push(p);
        else throw new Error("Unsupported filesystem entry: " + abs);
    }
    return out.sort();
}

function hash(file) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash("sha256");
        const s = fs.createReadStream(file);
        s.on("error", reject);
        s.on("data", d => h.update(d));
        s.on("end", () => resolve(h.digest("hex")));
    });
}

async function makeManifest() {
    const manifest = {};
    for (const key of ["bots", "snapshots", "logs", "quarantine"]) {
        const source = storage[key];
        const stat = fs.lstatSync(source);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new Error("Expected real directory: " + source);
        }
        for (const file of files(source)) {
            manifest[key + "/" + file.split(path.sep).join("/")] =
                await hash(path.join(source, file));
        }
    }
    const keyPath = storage.encryptionKey;
    if (fs.existsSync(keyPath)) {
        const stat = fs.lstatSync(keyPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
            throw new Error("Encryption key must be a regular file.");
        }
        manifest[path.basename(keyPath)] = await hash(keyPath);
    }
    return manifest;
}

function ensureDirectory(dir, createdDirs) {
    if (fs.existsSync(dir)) {
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new Error("Expected a real directory: " + dir);
        }
        return;
    }
    const parent = path.dirname(dir);
    if (!fs.existsSync(parent)) ensureDirectory(parent, createdDirs);
    fs.mkdirSync(dir, { mode: 0o700 });
    createdDirs.push(dir);
}

async function main() {
    const destArg = process.argv.find(a => a.startsWith("--dest="));
    const destination = destArg ? path.resolve(destArg.slice(7)) : "";
    const apply = process.argv.includes("--apply");
    const sourceRoot = path.resolve(storage.root);

    if (!destination) throw new Error("Specify --dest=/absolute/path.");
    if (destination === sourceRoot || inside(sourceRoot, destination) ||
        inside(destination, sourceRoot) || inside(REPO_ROOT, destination)) {
        throw new Error("Source/destination must not overlap and destination must be outside repository.");
    }
    if (!fs.existsSync(sourceRoot)) throw new Error("Storage root is missing.");
    const sourceStat = fs.lstatSync(sourceRoot);
    if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
        throw new Error("Storage root must be a real directory, not a symlink.");
    }

    const expected = await makeManifest();
    console.log("Source:", sourceRoot, "\nDestination:", destination,
        "\nFiles:", Object.keys(expected).length);
    if (!apply) {
        console.log("Dry run only. Review destination then rerun with --apply.");
        return;
    }

    let destinationExisted = false;
    if (fs.existsSync(destination)) {
        destinationExisted = true;
        const st = fs.lstatSync(destination);
        if (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(destination).length) {
            throw new Error("Destination must be an empty, real directory.");
        }
    }

    const createdFiles = [];
    const createdDirs = [];
    try {
        ensureDirectory(destination, createdDirs);
        for (const key of ["bots", "snapshots", "logs", "quarantine"]) {
            const src = storage[key];
            const dst = path.join(destination, key);
            ensureDirectory(dst, createdDirs);
            for (const rel of files(src)) {
                const s = path.join(src, rel);
                const d = path.join(dst, rel);
                ensureDirectory(path.dirname(d), createdDirs);
                fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL);
                createdFiles.push(d);
                fs.chmodSync(d, fs.statSync(s).mode & 0o777);
            }
        }

        if (fs.existsSync(storage.encryptionKey)) {
            const keyDst = path.join(destination, path.basename(storage.encryptionKey));
            fs.copyFileSync(storage.encryptionKey, keyDst, fs.constants.COPYFILE_EXCL);
            createdFiles.push(keyDst);
            fs.chmodSync(keyDst, 0o600);
        }

        const actual = {};
        for (const key of ["bots", "snapshots", "logs", "quarantine"]) {
            for (const rel of files(path.join(destination, key))) {
                actual[key + "/" + rel.split(path.sep).join("/")] =
                    await hash(path.join(destination, key, rel));
            }
        }
        const keyDst = path.join(destination, path.basename(storage.encryptionKey));
        if (fs.existsSync(keyDst)) actual[path.basename(keyDst)] = await hash(keyDst);

        if (JSON.stringify(expected) !== JSON.stringify(actual)) {
            throw new Error("SHA-256 transfer verification failed. Keep both copies and investigate.");
        }

        const manifestPath = path.join(destination, ".nexhost-transfer-manifest.json");
        fs.writeFileSync(manifestPath, JSON.stringify({
            createdAt: new Date().toISOString(), sourceRoot, files: actual, verified: true
        }, null, 2), { flag: "wx", mode: 0o600 });
        createdFiles.push(manifestPath);
        console.log("Copied and SHA-256 verified", Object.keys(actual).length,
            "files. Source remains unchanged.");
    } catch (error) {
        for (const file of createdFiles.reverse()) {
            try { fs.rmSync(file, { force: true }); } catch {}
        }
        for (const dir of createdDirs.reverse()) {
            try { fs.rmdirSync(dir); } catch {}
        }
        if (!destinationExisted) {
            try { fs.rmdirSync(destination); } catch {}
        }
        throw error;
    }
}

if (require.main === module) {
    main().catch(e => {
        console.error("[STORAGE TRANSFER]", e.message);
        process.exitCode = 1;
    });
}
