const { Pool } = require("pg");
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
    // Ordered PostgreSQL schema migrations now exist, but the SQLite data
    // transfer and persistent-storage cutover are not implemented or verified.
    // Do not start against an empty PostgreSQL database and strand existing data.
    throw new Error(
        "PostgreSQL cutover is not ready. Startup remains blocked until data and persistent storage migration are verified."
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
