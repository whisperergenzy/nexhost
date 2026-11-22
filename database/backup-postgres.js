require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

function hashFile(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash("sha256");
        const stream = fs.createReadStream(file);
        stream.on("error", reject);
        stream.on("data", chunk => hash.update(chunk));
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}

async function main() {
    const configured = process.env.NEXHOST_BACKUP_DIR;
    const databaseUrl = process.env.DATABASE_URL;
    if (!configured || !databaseUrl) {
        throw new Error("NEXHOST_BACKUP_DIR and DATABASE_URL are required.");
    }

    const root = path.resolve(configured);
    const repoRoot = path.resolve(__dirname, "..");
    const rel = path.relative(repoRoot, root);
    const isInsideRepository = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    if (isInsideRepository) {
        throw new Error("Backup directory must be outside the repository.");
    }
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error("Backup directory must be a real existing directory, not a symlink.");
    }

    const apply = process.argv.includes("--apply");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const out = path.join(root, "nexhost-postgres-" + stamp + ".dump");
    const tmp = out + ".partial";
    const sidecar = out + ".sha256";
    const sidecarTmp = sidecar + ".partial";

    console.log("Backup output:", out);
    if (!apply) {
        console.log("Dry run. Add --apply to execute pg_dump and validate via pg_restore --list.");
        return;
    }
    if ([out, tmp, sidecar, sidecarTmp].some(file => fs.existsSync(file))) {
        throw new Error("Refusing to overwrite existing backup or temporary files.");
    }

    let publishedDump = false;
    try {
        const dump = spawnSync("pg_dump", [
            "--format=custom", "--no-owner", "--no-privileges",
            "--file", tmp, databaseUrl
        ], { stdio: "inherit" });
        if (dump.error) throw dump.error;
        if (dump.status !== 0) throw new Error("pg_dump failed with status " + dump.status);
        if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
            throw new Error("Dump artifact is missing or empty.");
        }
        // Dumps contain the full database, so force owner-only permissions before validation/publication.
        fs.chmodSync(tmp, 0o600);

        const list = spawnSync("pg_restore", ["--list", tmp], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"]
        });
        if (list.error || list.status !== 0) {
            throw new Error("pg_restore list validation failed: " +
                (list.stderr || list.error?.message || list.status));
        }

        const digest = await hashFile(tmp);
        fs.writeFileSync(sidecarTmp, digest + "  " + path.basename(out) + "\n", {
            flag: "wx", mode: 0o600
        });
        fs.renameSync(tmp, out);
        publishedDump = true;
        fs.renameSync(sidecarTmp, sidecar);
        console.log("Backup structurally verified. SHA-256:", digest);
        console.log("Restore rehearsal remains separate: use an isolated empty test database.");
    } catch (error) {
        for (const file of [tmp, sidecarTmp]) {
            try { fs.rmSync(file, { force: true }); } catch {}
        }
        if (publishedDump && !fs.existsSync(sidecar)) {
            try { fs.rmSync(out, { force: true }); } catch {}
        }
        throw error;
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error("[POSTGRES BACKUP]", error.message);
        process.exitCode = 1;
    });
}
