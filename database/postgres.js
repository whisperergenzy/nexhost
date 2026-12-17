const { Pool } = require("pg");
const { MIGRATIONS, runPostgresMigrations } = require("./postgres-migrations");

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.DATABASE_POOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    ssl: process.env.DATABASE_SSL === "true"
        ? { rejectUnauthorized: true }
        : undefined
});

// Do not print connection strings or server error messages here; they may
// contain infrastructure details. Callers receive the actual error for
// controlled handling, while the pool listener only records a safe code.
pool.on("error", error => {
    console.error("[POSTGRES] Unexpected idle client error:", error.code || "unknown");
});

function assertConfigured() {
    const connectionString = process.env.DATABASE_URL;
    if (typeof connectionString !== "string" || !connectionString.trim()) {
        throw new Error("DATABASE_URL is required; PostgreSQL is the only supported operational database.");
    }

    let parsed;
    try {
        parsed = new URL(connectionString);
    } catch {
        throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL.");
    }
    if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
        throw new Error("DATABASE_URL must use the postgres: or postgresql: protocol.");
    }

    if (process.env.DATABASE_SSL !== undefined &&
        !["true", "false"].includes(process.env.DATABASE_SSL)) {
        throw new Error("DATABASE_SSL must be either true or false.");
    }

    const configuredMax = process.env.DATABASE_POOL_MAX;
    if (configuredMax !== undefined &&
        (!/^\d+$/.test(configuredMax) || Number(configuredMax) < 1 || Number(configuredMax) > 100)) {
        throw new Error("DATABASE_POOL_MAX must be an integer from 1 to 100.");
    }
}

async function query(text, values = []) {
    assertConfigured();
    return pool.query(text, values);
}

// PostgreSQL asks the client to retry a whole transaction on a serialization
// failure (40001) or a detected deadlock (40P01). Callbacks passed to
// withTransaction must therefore only perform database work, because they can
// run more than once; each attempt starts from a rolled-back transaction.
const RETRYABLE_TRANSACTION_CODES = new Set(["40001", "40P01"]);
const MAX_TRANSACTION_ATTEMPTS = 4;

function isRetryableTransactionError(error) {
    return Boolean(error) && RETRYABLE_TRANSACTION_CODES.has(error.code);
}

async function runTransactionAttempt(callback, isolation) {
    const client = await pool.connect();
    let transactionStarted = false;
    try {
        await client.query("BEGIN");
        transactionStarted = true;
        await client.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
        const result = await callback(client);
        await client.query("COMMIT");
        transactionStarted = false;
        return result;
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error("[POSTGRES] Transaction rollback failed:", rollbackError.code || "unknown");
            }
        }
        throw error;
    } finally {
        client.release();
    }
}

async function withTransaction(callback, options = {}) {
    assertConfigured();
    if (typeof callback !== "function") {
        throw new TypeError("A transaction callback is required.");
    }

    const isolation = options.isolationLevel || "READ COMMITTED";
    const allowed = ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"];
    if (!allowed.includes(isolation)) {
        throw new TypeError("Unsupported transaction isolation level.");
    }

    // READ COMMITTED never raises 40001; a deadlock there is rare and its
    // callers have not been reviewed for re-execution, so only the stricter
    // isolation levels, which require retries by design, are retried.
    const maxAttempts = isolation === "READ COMMITTED" ? 1 : MAX_TRANSACTION_ATTEMPTS;

    for (let attempt = 1; ; attempt += 1) {
        try {
            return await runTransactionAttempt(callback, isolation);
        } catch (error) {
            if (attempt >= maxAttempts || !isRetryableTransactionError(error)) throw error;
            const delayMs = Math.floor(Math.random() * 20 * attempt) + 5;
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
}

async function migratePostgresSchema() {
    assertConfigured();
    await runPostgresMigrations({ query, withTransaction });
}

let initialization;
async function initializeDatabase() {
    assertConfigured();
    if (initialization) return initialization;

    initialization = (async () => {
        // Fail early on unavailable infrastructure or invalid credentials.
        await query("SELECT 1 AS connected");
        await migratePostgresSchema();

        const applied = await query("SELECT version FROM schema_migrations ORDER BY version");
        const expected = MIGRATIONS.map(migration => migration.version);
        const actual = applied.rows.map(row => Number(row.version));
        if (actual.length !== expected.length ||
            expected.some((version, index) => actual[index] !== version)) {
            throw new Error("PostgreSQL schema migration verification failed; refusing application startup.");
        }

        // The importer records this marker in the same transaction as the
        // verified data copy. A fresh, intentionally empty installation must
        // opt in explicitly so a missing import cannot look like success.
        const markerTable = await query("SELECT to_regclass('public.nexhost_data_migrations') AS table_name");
        if (!markerTable.rows[0].table_name && process.env.NEXHOST_ALLOW_EMPTY_DATABASE !== "true") {
            throw new Error("No verified SQLite import marker exists. Complete npm run db:migrate:sqlite, or explicitly set NEXHOST_ALLOW_EMPTY_DATABASE=true for a new empty installation.");
        }
        if (markerTable.rows[0].table_name) {
            const marker = await query(
                "SELECT source_fingerprint FROM nexhost_data_migrations WHERE migration_key = $1",
                ["sqlite-main"]
            );
            const validMarker = marker.rows.length === 1 &&
                /^[a-f0-9]{64}$/.test(marker.rows[0].source_fingerprint || "");
            if (!validMarker && process.env.NEXHOST_ALLOW_EMPTY_DATABASE !== "true") {
                throw new Error("The SQLite import marker is missing or invalid; refusing application startup.");
            }
        }
    })();

    try {
        await initialization;
    } catch (error) {
        initialization = undefined;
        throw error;
    }
}

async function closeDatabase() {
    initialization = undefined;
    await pool.end();
}

module.exports = {
    pool,
    query,
    withTransaction,
    isRetryableTransactionError,
    initializeDatabase,
    migratePostgresSchema,
    closeDatabase
};
