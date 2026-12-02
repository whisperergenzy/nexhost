require("dotenv").config();

const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
    query,
    withTransaction,
    migratePostgresSchema,
    closeDatabase
} = require("./postgres");

const storage = require("../storage/paths");
const SQLITE_PATH = path.resolve(
    process.env.NEXHOST_SQLITE_PATH || storage.sqlite
);

const TABLES = [
    {
        name: "users",
        columns: ["id", "username", "email", "password_hash", "role", "email_verified", "deletion_pending", "created_at", "updated_at"]
    },
    {
        name: "bots",
        columns: ["id", "owner_id", "name", "runtime", "entry_file", "startup_args", "status", "created_at", "updated_at"]
    },
    {
        name: "deployments",
        columns: ["id", "bot_id", "version", "status", "source_type", "source_ref", "rollback_of", "started_at", "finished_at", "error_message", "created_at"]
    },
    {
        name: "sessions",
        columns: ["id", "user_id", "token_hash", "expires_at", "revoked_at", "created_at"]
    },
    {
        name: "password_reset_tokens",
        columns: ["id", "user_id", "token_hash", "expires_at", "used_at", "created_at"]
    },
    {
        name: "support_tickets",
        columns: ["id", "user_id", "subject", "category", "priority", "status", "created_at", "updated_at"]
    },
    {
        name: "support_messages",
        columns: ["id", "ticket_id", "sender_id", "message", "created_at"]
    },
    {
        name: "email_verification_codes",
        columns: ["user_id", "code_hash", "salt", "expires_at", "attempts", "last_sent_at", "created_at"]
    },
    {
        name: "bot_environment_variables",
        columns: ["bot_id", "name", "iv", "auth_tag", "ciphertext", "updated_at"]
    },
    {
        name: "deployment_git_sources",
        columns: ["deployment_id", "repo_url", "branch", "commit_sha"]
    },
    {
        name: "support_email_events",
        columns: ["id", "message_id", "mailbox", "uid_validity", "uid", "ticket_id", "created_at"]
    },
    {
        name: "bot_runtime_reservations",
        columns: ["bot_id", "owner_id", "state", "created_at"]
    },
    {
        name: "oauth_accounts",
        columns: ["provider", "provider_user_id", "user_id", "created_at"]
    }
];

function quoteIdentifier(value) {
    if (!/^[a-z_][a-z0-9_]*$/.test(value)) {
        throw new Error("Unsafe database identifier.");
    }
    return '"' + value + '"';
}

const DATE_COLUMNS = new Set([
    "created_at", "updated_at", "expires_at", "revoked_at",
    "used_at", "last_sent_at", "started_at", "finished_at"
]);
const INTEGER_COLUMNS = new Set([
    "attempts", "uid", "version", "email_verified", "deletion_pending"
]);

function normalizeImportedRow(table, row) {
    return table.columns.map(column => {
        const value = row[column];
        if (value instanceof Date) return value.toISOString();
        if (value === null || value === undefined) return null;
        if (DATE_COLUMNS.has(column) && typeof value === "string") {
            // SQLite timestamps without an explicit timezone are treated as UTC,
            // regardless of the host timezone running the migration.
            const normalized = value.replace(" ", "T");
            const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
            const parsed = new Date(hasTimezone ? normalized : normalized + "Z");
            if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
        }
        if (INTEGER_COLUMNS.has(column)) {
            const numeric = Number(value);
            if (Number.isSafeInteger(numeric)) return numeric;
        }
        return value;
    });
}

const DIGEST_MODULUS = 1n << 256n;
function createRowDigest() {
    let count = 0;
    let sum = 0n;
    let xor = 0n;
    return {
        add(row) {
            const digest = BigInt("0x" + crypto.createHash("sha256")
                .update(JSON.stringify(row))
                .digest("hex"));
            count++;
            sum = (sum + digest) % DIGEST_MODULUS;
            xor ^= digest;
        },
        matches(other) {
            return count === other.countValue() &&
                sum === other.sumValue() &&
                xor === other.xorValue();
        },
        countValue() { return count; },
        sumValue() { return sum; },
        xorValue() { return xor; }
    };
}

function openSourceDatabase() {
    if (!fs.existsSync(SQLITE_PATH)) {
        throw new Error(
            `SQLite source database not found at ${SQLITE_PATH}. The source file must be backed up and available before migration.`
        );
    }

    const stat = fs.lstatSync(SQLITE_PATH);
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("SQLite source path must be a regular file.");
    }

    const database = new DatabaseSync(SQLITE_PATH, { readOnly: true });
    database.exec("PRAGMA query_only = ON");
    database.exec("BEGIN");
    return database;
}

function inspectSource(database) {
    const versions = database.prepare(
        "SELECT version FROM schema_migrations ORDER BY version"
    ).all().map(row => Number(row.version));

    const requiredVersions = Array.from({ length: 13 }, (_, index) => index + 1);
    const missingVersions = requiredVersions.filter(version => !versions.includes(version));
    const unsupportedVersions = versions.filter(version => !requiredVersions.includes(version));
    if (missingVersions.length || unsupportedVersions.length) {
        const details = [];
        if (missingVersions.length) details.push("missing: " + missingVersions.join(", "));
        if (unsupportedVersions.length) details.push("unsupported: " + unsupportedVersions.join(", "));
        throw new Error(
            "SQLite migration history is incompatible (" + details.join("; ") + "). Refusing data transfer."
        );
    }

    const existingTables = new Set(database.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).all().map(row => row.name));

    const counts = {};
    const hash = crypto.createHash("sha256");

    for (const table of TABLES) {
        if (!existingTables.has(table.name)) {
            throw new Error(`SQLite source is missing required table: ${table.name}.`);
        }

        const actualColumns = new Set(database.prepare(
            `PRAGMA table_info(${quoteIdentifier(table.name)})`
        ).all().map(column => column.name));

        for (const column of table.columns) {
            if (!actualColumns.has(column)) {
                throw new Error(
                    `SQLite table ${table.name} is missing required column ${column}.`
                );
            }
        }

        const count = database.prepare(
            `SELECT COUNT(*) AS total FROM ${quoteIdentifier(table.name)}`
        ).get().total;

        counts[table.name] = count;
        hash.update(table.name + "\n");

        const select = database.prepare(
            `SELECT ${table.columns.map(quoteIdentifier).join(", ")}
             FROM ${quoteIdentifier(table.name)}
             ORDER BY rowid`
        );

        for (const row of select.iterate()) {
            hash.update(JSON.stringify(table.columns.map(column => row[column])) + "\n");
        }
    }

    return {
        counts,
        fingerprint: hash.digest("hex"),
        totalRows: Object.values(counts).reduce((sum, count) => sum + count, 0)
    };
}

function verifyConfigurationKey(source, requireConfiguredKey) {
    if (source.counts.bot_environment_variables === 0) return;

    const keyPath = storage.encryptionKey;
    if (!fs.existsSync(keyPath)) {
        throw new Error(
            "Encrypted bot variables exist, but the source configuration key file is missing. Do not migrate until the original key is recovered."
        );
    }

    const stat = fs.lstatSync(keyPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("The source configuration key is not a regular file.");
    }

    const fileKey = fs.readFileSync(keyPath);
    if (fileKey.length !== 32) {
        throw new Error("The source configuration encryption key is invalid.");
    }

    const configured = process.env.NEXHOST_CONFIG_ENCRYPTION_KEY;
    if (!configured) {
        if (requireConfiguredKey) {
            throw new Error(
                "Encrypted bot variables exist. Set NEXHOST_CONFIG_ENCRYPTION_KEY to the base64 encoding of the original 32-byte key before applying the migration."
            );
        }
        console.log(
            "WARNING: encrypted bot variables exist; apply mode will require NEXHOST_CONFIG_ENCRYPTION_KEY to match the source key file."
        );
        return;
    }

    const configuredKey = Buffer.from(configured, "base64");
    if (
        configuredKey.length !== 32 ||
        configuredKey.toString("base64") !== configured.trim() ||
        !crypto.timingSafeEqual(fileKey, configuredKey)
    ) {
        throw new Error(
            "NEXHOST_CONFIG_ENCRYPTION_KEY does not match the source encryption key file."
        );
    }
}

async function importRows(database, client, table, expectedCount) {
    const columns = table.columns;
    const placeholders = columns.map((_, index) => "$" + (index + 1)).join(", ");
    const insert = `INSERT INTO ${quoteIdentifier(table.name)}
        (${columns.map(quoteIdentifier).join(", ")})
        VALUES (${placeholders})`;

    const select = database.prepare(
        `SELECT ${columns.map(quoteIdentifier).join(", ")}
         FROM ${quoteIdentifier(table.name)}
         ORDER BY rowid`
    );

    let imported = 0;

    for (const row of select.iterate()) {
        await client.query(
            insert,
            normalizeImportedRow(table, row)
        );
        imported++;
    }

    if (imported !== expectedCount) {
        throw new Error(
            `Row count changed while importing ${table.name}; expected ${expectedCount}, received ${imported}.`
        );
    }

    return imported;
}

async function applyImport(database, source) {
    await migratePostgresSchema();

    await withTransaction(async client => {
        // Serialize migration/import attempts to prevent two operators from racing
        // through the empty-table and migration-marker checks.
        await client.query("SELECT pg_advisory_xact_lock(721, 14)");

        await client.query(`
            CREATE TABLE IF NOT EXISTS nexhost_data_migrations (
                migration_key TEXT PRIMARY KEY,
                source_fingerprint TEXT NOT NULL,
                imported_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);

        const previous = await client.query(
            "SELECT source_fingerprint FROM nexhost_data_migrations WHERE migration_key = $1",
            ["sqlite-main"]
        );

        if (previous.rows[0]) {
            throw new Error(
                previous.rows[0].source_fingerprint === source.fingerprint
                    ? "This SQLite database has already been imported."
                    : "A different SQLite database was already imported. Refusing a second import."
            );
        }

        for (const table of TABLES) {
            const result = await client.query(
                `SELECT COUNT(*)::bigint AS total FROM ${quoteIdentifier(table.name)}`
            );

            if (Number(result.rows[0].total) !== 0) {
                throw new Error(
                    `PostgreSQL table ${table.name} is not empty. Refusing to mix existing data with the SQLite import.`
                );
            }
        }

        const importedCounts = {};

        for (const table of TABLES) {
            importedCounts[table.name] = await importRows(
                database,
                client,
                table,
                source.counts[table.name]
            );
        }

        for (const table of TABLES) {
            const countResult = await client.query(
                `SELECT COUNT(*)::bigint AS total FROM ${quoteIdentifier(table.name)}`
            );
            if (Number(countResult.rows[0].total) !== source.counts[table.name]) {
                throw new Error(`PostgreSQL verification failed for table ${table.name} row count.`);
            }

            // Streaming, order-independent content verification. SQLite is iterated
            // row-by-row and PostgreSQL is fetched in bounded batches; no full
            // table arrays or sorting are retained in memory.
            const sourceDigest = createRowDigest();
            const sourceSelect = database.prepare(
                `SELECT ${table.columns.map(quoteIdentifier).join(", ")}
                 FROM ${quoteIdentifier(table.name)} ORDER BY rowid`
            );
            for (const row of sourceSelect.iterate()) {
                sourceDigest.add(normalizeImportedRow(table, row));
            }

            const destinationDigest = createRowDigest();
            const batchSize = 500;
            for (let offset = 0; offset < source.counts[table.name]; offset += batchSize) {
                const result = await client.query(
                    `SELECT ${table.columns.map(quoteIdentifier).join(", ")}
                     FROM ${quoteIdentifier(table.name)} LIMIT $1 OFFSET $2`,
                    [batchSize, offset]
                );
                for (const row of result.rows) {
                    destinationDigest.add(normalizeImportedRow(table, row));
                }
            }

            if (!sourceDigest.matches(destinationDigest)) {
                throw new Error(`PostgreSQL content verification failed for table ${table.name}.`);
            }
        }

        await client.query(
            `INSERT INTO nexhost_data_migrations
                (migration_key, source_fingerprint)
             VALUES ($1, $2)`,
            ["sqlite-main", source.fingerprint]
        );

        console.log("[POSTGRES IMPORT] Verified row counts:", importedCounts);
    }, { isolationLevel: "REPEATABLE READ" });
}

async function main() {
    const apply = process.argv.includes("--apply");
    const storageBackupVerified = process.argv.includes("--storage-backup-verified");
    const confirmation = process.argv.find(argument =>
        argument.startsWith("--confirm-fingerprint=")
    )?.slice("--confirm-fingerprint=".length);

    let sourceDatabase;

    try {
        sourceDatabase = openSourceDatabase();
        const source = inspectSource(sourceDatabase);

        console.log("\nNEXHOST SQLite migration preflight");
        console.log("Source:", SQLITE_PATH);
        console.log("Total rows:", source.totalRows);
        console.log("Source fingerprint:", source.fingerprint);
        for (const [table, count] of Object.entries(source.counts)) {
            console.log(`  ${table}: ${count}`);
        }

        verifyConfigurationKey(source, apply);

        if (!apply) {
            console.log("\nDry run only. No PostgreSQL data was changed.");
            console.log(
                "To apply, pass --apply --confirm-fingerprint=" + source.fingerprint
            );
            if (source.counts.bots > 0) {
                console.log(
                    "Bot source folders and deployment snapshots must first be copied to durable storage; the database import does not copy files."
                );
                console.log(
                    "Only after that separate transfer is verified, add --storage-backup-verified."
                );
            }
            return;
        }

        if (confirmation !== source.fingerprint) {
            throw new Error(
                "Apply requires --confirm-fingerprint with the exact fingerprint printed by the dry run."
            );
        }

        if (source.counts.bots > 0 && !storageBackupVerified) {
            throw new Error(
                "Bot records exist. Verify that bot source folders and snapshots are already copied to durable storage, then pass --storage-backup-verified."
            );
        }

        await applyImport(sourceDatabase, source);
        console.log("\nSQLite data imported and verified. The original SQLite database was not modified or deleted.");
    } finally {
        if (sourceDatabase) {
            try { sourceDatabase.exec("ROLLBACK"); } catch {}
            sourceDatabase.close();
        }

        await closeDatabase();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error("[SQLITE TO POSTGRES MIGRATION]", error.message);
        process.exitCode = 1;
    });
}

module.exports = { TABLES, inspectSource, normalizeImportedRow };
