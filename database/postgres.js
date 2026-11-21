const { Pool } = require("pg");
const fs = require("node:fs");
const { runPostgresMigrations } = require("./postgres-migrations");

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

async function migratePostgresSchema() {
    assertConfigured();
    await runPostgresMigrations({ query, withTransaction });
}

async function initializeDatabase() {
    assertConfigured();

    // SAFETY GATE:
    // The PostgreSQL schema is still a draft. Never create tables or mark
    // historical SQLite migrations as applied automatically. Startup stays
    // blocked until validated, ordered PostgreSQL migrations and a data
    // migration procedure are implemented and reviewed.
    throw new Error(
        "PostgreSQL migration is not ready. Startup is blocked until the validated migration runner is installed."
    );
}

async function closeDatabase() {
    await pool.end();
}

module.exports = {
    pool,
    query,
    withTransaction,
    initializeDatabase,
    migratePostgresSchema,
    closeDatabase
};
