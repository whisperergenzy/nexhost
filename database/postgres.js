const { Pool } = require("pg");
const fs = require("node:fs");
const path = require("node:path");

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    ssl: process.env.DATABASE_SSL === "true"
        ? { rejectUnauthorized: false }
        : undefined
});

pool.on("error", error => {
    console.error("[POSTGRES] Unexpected pool error:", error.message);
});

function assertConfigured() {
    if (
        typeof process.env.DATABASE_URL !== "string" ||
        !process.env.DATABASE_URL.trim()
    ) {
        throw new Error("DATABASE_URL is not configured.");
    }
}

async function query(text, values = []) {
    assertConfigured();
    return pool.query(text, values);
}

async function withTransaction(callback, options = {}) {
    assertConfigured();

    if (typeof callback !== "function") {
        throw new TypeError("A transaction callback is required.");
    }

    const isolation = options.isolationLevel || "READ COMMITTED";
    const allowed = [
        "READ COMMITTED",
        "REPEATABLE READ",
        "SERIALIZABLE"
    ];

    if (!allowed.includes(isolation)) {
        throw new TypeError("Unsupported transaction isolation level.");
    }

    const client = await pool.connect();
    let transactionStarted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        await client.query(
            `SET TRANSACTION ISOLATION LEVEL ${isolation}`
        );

        const result = await callback(client);

        await client.query("COMMIT");
        transactionStarted = false;

        return result;
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "[POSTGRES] Transaction rollback failed:",
                    rollbackError.message
                );
            }
        }

        throw error;
    } finally {
        client.release();
    }
}

async function initializeDatabase() {
    assertConfigured();

    const client = await pool.connect();
    let lockAcquired = false;

    try {
        await client.query(
            "SELECT pg_advisory_lock($1)",
            [72419031]
        );
        lockAcquired = true;

        const migrationTable = await client.query(
            "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists"
        );

        const existingTables = await client.query(`
            SELECT COUNT(*)::int AS total
            FROM pg_catalog.pg_tables
            WHERE schemaname = 'public'
              AND tablename <> 'schema_migrations'
        `);

        if (!migrationTable.rows[0].exists) {
            if (existingTables.rows[0].total !== 0) {
                throw new Error(
                    "PostgreSQL contains tables but no migration history. Refusing automatic initialization."
                );
            }

            const schemaPath = path.join(
                __dirname,
                "postgres-schema.sql"
            );
            const schema = fs.readFileSync(schemaPath, "utf8");

            await client.query("BEGIN");

            try {
                await client.query(schema);
                await client.query("COMMIT");
            } catch (error) {
                await client.query("ROLLBACK");
                throw error;
            }

            console.log("[POSTGRES] Initial schema created.");
        }

        const migrations = await client.query(
            "SELECT version FROM schema_migrations ORDER BY version"
        );

        const applied = migrations.rows.map(row => Number(row.version));
        const expected = Array.from({ length: 13 }, (_, index) => index + 1);

        if (
            applied.length !== expected.length ||
            !expected.every((version, index) => applied[index] === version)
        ) {
            throw new Error(
                "PostgreSQL migration history is incomplete or unexpected."
            );
        }

        const requiredTables = [
            "users",
            "sessions",
            "bots",
            "deployments",
            "password_reset_tokens",
            "support_tickets",
            "support_messages",
            "email_verification_codes",
            "bot_environment_variables",
            "deployment_git_sources",
            "support_email_events",
            "bot_runtime_reservations",
            "oauth_accounts"
        ];

        const tableResult = await client.query(
            "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'"
        );

        const available = new Set(
            tableResult.rows.map(row => row.tablename)
        );

        const missing = requiredTables.filter(
            table => !available.has(table)
        );

        if (missing.length) {
            throw new Error(
                "PostgreSQL schema is missing required tables: " +
                missing.join(", ")
            );
        }

        console.log("[POSTGRES] Schema validation successful.");
    } finally {
        if (lockAcquired) {
            try {
                await client.query(
                    "SELECT pg_advisory_unlock($1)",
                    [72419031]
                );
            } catch (error) {
                console.error(
                    "[POSTGRES] Advisory unlock failed:",
                    error.message
                );
            }
        }

        client.release();
    }
}

async function closeDatabase() {
    await pool.end();
}

module.exports = {
    pool,
    query,
    withTransaction,
    initializeDatabase,
    closeDatabase
};
