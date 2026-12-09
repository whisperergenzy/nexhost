require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { MIGRATIONS } = require("./postgres-migrations");
const storage = require("../storage/paths");

function outsideDirectory(parent, candidate) {
    const relative = path.relative(parent, candidate);
    return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
}

const REQUIRED_TABLES = [
    "users", "bots", "deployments", "sessions", "password_reset_tokens",
    "support_tickets", "support_messages", "email_verification_codes",
    "bot_environment_variables", "deployment_git_sources",
    "support_email_events", "bot_runtime_reservations", "oauth_accounts",
    "server_activity_events"
];

const REQUIRED_COLUMNS = {
    users: ["id", "username", "email", "password_hash", "role", "email_verified", "deletion_pending", "created_at", "updated_at"],
    bots: ["id", "owner_id", "name", "runtime", "entry_file", "startup_args", "status", "created_at", "updated_at"],
    deployments: ["id", "bot_id", "version", "status", "source_type", "source_ref", "rollback_of", "started_at", "finished_at", "error_message", "created_at"],
    sessions: ["id", "user_id", "token_hash", "expires_at", "revoked_at", "created_at"],
    password_reset_tokens: ["id", "user_id", "token_hash", "expires_at", "used_at", "created_at"],
    support_tickets: ["id", "user_id", "subject", "category", "priority", "status", "created_at", "updated_at"],
    support_messages: ["id", "ticket_id", "sender_id", "message", "created_at"],
    email_verification_codes: ["user_id", "code_hash", "salt", "expires_at", "attempts", "last_sent_at", "created_at"],
    bot_environment_variables: ["bot_id", "name", "iv", "auth_tag", "ciphertext", "updated_at"],
    deployment_git_sources: ["deployment_id", "repo_url", "branch", "commit_sha"],
    support_email_events: ["id", "message_id", "mailbox", "uid_validity", "uid", "ticket_id", "created_at"],
    bot_runtime_reservations: ["bot_id", "owner_id", "state", "created_at"],
    oauth_accounts: ["provider", "provider_user_id", "user_id", "created_at"],
    server_activity_events: ["id", "owner_id", "server_id", "server_name", "event_type", "title", "description", "severity", "created_at"]
};

function checkBackupPrerequisites() {
    const checks = [];
    const repoRoot = path.resolve(__dirname, "..");
    const configured = process.env.NEXHOST_BACKUP_DIR;
    const backupRoot = configured ? path.resolve(configured) : "";
    const outsideRepo = Boolean(backupRoot) && outsideDirectory(repoRoot, backupRoot);
    checks.push({
        name: "backup directory configured outside repository",
        ok: outsideRepo,
        detail: configured || "Set NEXHOST_BACKUP_DIR to a dedicated backup location."
    });

    let directoryOk = false;
    let writableOk = false;
    if (backupRoot) {
        try {
            const stat = fs.lstatSync(backupRoot);
            directoryOk = stat.isDirectory() && !stat.isSymbolicLink();
            if (directoryOk) {
                const probe = path.join(backupRoot, ".nexhost-write-check-" + randomUUID());
                try {
                    fs.writeFileSync(probe, "probe", { flag: "wx", mode: 0o600 });
                    fs.unlinkSync(probe);
                    writableOk = true;
                } catch {
                    try { fs.unlinkSync(probe); } catch {}
                }
            }
        } catch {}
    }
    checks.push({
        name: "backup directory exists and is not a symlink",
        ok: directoryOk,
        detail: backupRoot || "Not configured"
    });
    checks.push({
        name: "backup directory writable",
        ok: writableOk,
        detail: backupRoot || "Not configured"
    });

    for (const binary of ["pg_dump", "pg_restore"]) {
        let available = false;
        let detail = "Not found on PATH";
        try {
            detail = execFileSync(binary, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
            available = true;
        } catch {}
        checks.push({ name: binary + " available", ok: available, detail });
    }
    return checks;
}

function checkStorage() {
    const repoRoot = path.resolve(__dirname, "..");
    const root = path.resolve(storage.root);
    const outsideRepo = outsideDirectory(repoRoot, root);
    const checks = [];

    checks.push({
        name: "storage root configured outside repository",
        ok: outsideRepo,
        detail: root
    });

    for (const [name, target] of Object.entries({
        bots: storage.bots,
        snapshots: storage.snapshots,
        logs: storage.logs,
        quarantine: storage.quarantine
    })) {
        let existsOk = false;
        let writableOk = false;
        try {
            const stat = fs.lstatSync(target);
            existsOk = stat.isDirectory() && !stat.isSymbolicLink();
            if (existsOk) {
                const probe = path.join(target, ".nexhost-write-check-" + randomUUID());
                try {
                    fs.writeFileSync(probe, "probe", { flag: "wx", mode: 0o600 });
                    fs.unlinkSync(probe);
                    writableOk = true;
                } catch {
                    try { fs.unlinkSync(probe); } catch {}
                }
            }
        } catch {}
        checks.push({ name: name + " directory exists and is not a symlink", ok: existsOk, detail: target });
        checks.push({ name: name + " directory writable", ok: writableOk, detail: target });
    }

    const keyPath = storage.encryptionKey;
    let keyOk = false;
    try {
        const stat = fs.lstatSync(keyPath);
        keyOk = stat.isFile() && !stat.isSymbolicLink() && fs.readFileSync(keyPath).length === 32;
    } catch {}
    checks.push({
        name: "configuration encryption key is a regular 32-byte file",
        ok: keyOk,
        detail: keyPath
    });

    return checks;
}

async function checkDatabase(pool) {
    const checks = [];
    const expectedVersions = MIGRATIONS.map(m => m.version);

    let migrationTableExists = false;
    try {
        const result = await pool.query(
            "SELECT to_regclass('public.schema_migrations') AS table_name"
        );
        migrationTableExists = Boolean(result.rows[0].table_name);
    } catch (error) {
        checks.push({ name: "PostgreSQL connection", ok: false, detail: error.message });
        return checks;
    }

    checks.push({ name: "PostgreSQL connection", ok: true, detail: "Read-only inspection succeeded" });
    checks.push({ name: "schema_migrations table exists", ok: migrationTableExists, detail: "" });
    if (!migrationTableExists) return checks;

    let dataImportTableExists = false;
    try {
        const marker = await pool.query(
            "SELECT to_regclass('public.nexhost_data_migrations') AS table_name"
        );
        dataImportTableExists = Boolean(marker.rows[0].table_name);
    } catch {}
    checks.push({
        name: "SQLite import marker table exists",
        ok: dataImportTableExists,
        detail: "This is a marker-table check only; it does not verify imported contents."
    });
    if (dataImportTableExists) {
        try {
            const markerRows = await pool.query(
                "SELECT migration_key, source_fingerprint FROM nexhost_data_migrations WHERE migration_key = $1",
                ["sqlite-main"]
            );
            const markerOk = markerRows.rows.length === 1 &&
                typeof markerRows.rows[0].source_fingerprint === "string" &&
                /^[a-f0-9]{64}$/.test(markerRows.rows[0].source_fingerprint);
            checks.push({
                name: "SQLite import fingerprint marker present",
                ok: markerOk,
                detail: markerOk ? "Fingerprint format is valid; source-to-destination content still requires independent verification." : "Missing or malformed import marker."
            });
        } catch (error) {
            checks.push({
                name: "SQLite import fingerprint marker present",
                ok: false,
                detail: "Marker inspection failed: " + error.message
            });
        }
    }

    try {
        const versionsResult = await pool.query("SELECT version FROM schema_migrations ORDER BY version");
        const versions = versionsResult.rows.map(row => Number(row.version));
        const versionsOk = expectedVersions.every(v => versions.includes(v)) &&
            versions.every(v => expectedVersions.includes(v));
        checks.push({
            name: "all supported schema versions applied (no extras)",
            ok: versionsOk,
            detail: versions.join(", ")
        });
    } catch (error) {
        checks.push({
            name: "all supported schema versions applied (no extras)",
            ok: false,
            detail: "Migration-version inspection failed: " + error.message
        });
    }

    try {
        const tablesResult = await pool.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
        );
        const tables = new Set(tablesResult.rows.map(row => row.table_name));
        const missing = REQUIRED_TABLES.filter(table => !tables.has(table));
        checks.push({
            name: "required application tables exist",
            ok: missing.length === 0,
            detail: missing.length ? "Missing: " + missing.join(", ") : "All 13 tables present"
        });
    } catch (error) {
        checks.push({
            name: "required application tables exist",
            ok: false,
            detail: "Table inspection failed: " + error.message
        });
    }

    try {
        const columnsResult = await pool.query(
            "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'"
        );
        const columnsByTable = new Map();
        for (const row of columnsResult.rows) {
            if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, new Set());
            columnsByTable.get(row.table_name).add(row.column_name);
        }
        const missingColumns = [];
        for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
            const actual = columnsByTable.get(table) || new Set();
            for (const column of required) {
                if (!actual.has(column)) missingColumns.push(table + "." + column);
            }
        }
        checks.push({
            name: "required application columns exist",
            ok: missingColumns.length === 0,
            detail: missingColumns.length ? "Missing: " + missingColumns.join(", ") : "All required columns present across 13 tables"
        });
    } catch (error) {
        checks.push({
            name: "required application columns exist",
            ok: false,
            detail: "Column inspection failed: " + error.message
        });
    }
    return checks;
}

async function main() {
    const checks = [...checkStorage(), ...checkBackupPrerequisites()];
    if (!process.env.DATABASE_URL) {
        checks.push({ name: "DATABASE_URL configured", ok: false, detail: "Missing environment variable" });
    } else {
        const pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            max: 1,
            connectionTimeoutMillis: 5000,
            ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: true } : undefined
        });
        try {
            checks.push(...await checkDatabase(pool));
        } finally {
            await pool.end();
        }
    }

    console.log("\nPostgreSQL cutover readiness diagnostics (read-only; does not enable startup)\n");
    for (const check of checks) {
        console.log((check.ok ? "[PASS] " : "[FAIL] ") + check.name + (check.detail ? " — " + check.detail : ""));
    }
    const failed = checks.filter(check => !check.ok);
    console.log("\n" + failed.length + " of " + checks.length + " checks failed.");
    console.log("Backup prerequisites are checked, but this report does not verify an actual backup artifact, data-import fingerprints, file transfer, or restore/rollback readiness.");
    console.log("Application startup remains blocked pending the full cutover review.");
    if (failed.length) process.exitCode = 1;
}

main().catch(error => {
    console.error("[CUTOVER READINESS]", error.message);
    process.exitCode = 1;
});
