const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { MIGRATIONS, runPostgresMigrations } = require("../database/postgres-migrations");

const enabled = process.env.POSTGRES_INTEGRATION === "true" &&
    typeof process.env.DATABASE_URL === "string" &&
    process.env.DATABASE_URL.trim();

function migrationDatabase(pool) {
    return {
        query: (...args) => pool.query(...args),
        async withTransaction(callback) {
            return pool.connect().then(async client => {
                try {
                    await client.query("BEGIN");
                    const value = await callback(client);
                    await client.query("COMMIT");
                    return value;
                } catch (error) {
                    await client.query("ROLLBACK").catch(() => {});
                    throw error;
                } finally {
                    client.release();
                }
            });
        }
    };
}

test("PostgreSQL integration suite is explicitly enabled", {
    skip: !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL"
}, async () => {
    assert.ok(enabled);
});

test("real PostgreSQL applies all migrations and reruns idempotently", {
    skip: !enabled && "Requires disposable PostgreSQL database"
}, async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
        const database = migrationDatabase(pool);

        // Migration 23 assigns the configured administrator roles to these
        // accounts. Prepare its prerequisites after the earlier schema
        // migrations so a genuinely fresh CI database can exercise the full
        // migration chain without weakening the production migration.
        await database.withTransaction(async client => {
            await client.query(`
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                )
            `);
            const appliedResult = await client.query(
                "SELECT version FROM schema_migrations ORDER BY version"
            );
            const applied = new Set(appliedResult.rows.map(row => Number(row.version)));

            for (const migration of MIGRATIONS.filter(item => item.version < 23)) {
                if (applied.has(migration.version)) continue;
                await migration.up(client);
                await client.query(
                    "INSERT INTO schema_migrations (version) VALUES ($1)",
                    [migration.version]
                );
            }

            for (const [email, username] of [
                ["nexhostsupport@gmail.com", "nexhostsupport_ci"],
                ["nkamngangprecious5@gmail.com", "nexhostowner_ci"]
            ]) {
                await client.query(
                    "INSERT INTO users (id, email, password_hash, username) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
                    [require("node:crypto").randomUUID(), email, "integration-hash", username]
                );
            }
        });

        await runPostgresMigrations(database);
        const result = await pool.query("SELECT version FROM schema_migrations ORDER BY version");
        assert.deepEqual(result.rows.map(row => Number(row.version)),
            MIGRATIONS.map(migration => migration.version));

        const before = await pool.query("SELECT COUNT(*)::int AS count FROM schema_migrations");
        await runPostgresMigrations(database);
        const after = await pool.query("SELECT COUNT(*)::int AS count FROM schema_migrations");
        assert.equal(after.rows[0].count, before.rows[0].count);

        const tables = await pool.query(`
            SELECT table_name FROM information_schema.tables
            WHERE table_schema = current_schema()
              AND table_name IN ('users', 'bots', 'deployments', 'sessions', 'oauth_accounts')
        `);
        assert.deepEqual(tables.rows.map(row => row.table_name).sort(),
            ["bots", "deployments", "oauth_accounts", "sessions", "users"].sort());
    } finally {
        await pool.end();
    }
});

test("real PostgreSQL enforces key uniqueness and foreign keys", {
    skip: !enabled && "Requires disposable PostgreSQL database"
}, async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const userId = "pg-it-user-" + require("node:crypto").randomUUID();
    const botId = "pg-it-bot-" + require("node:crypto").randomUUID();
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(
            "INSERT INTO users (id,email,password_hash,username) VALUES ($1,$2,$3,$4)",
            [userId, userId + "@example.test", "integration-hash", "pg_it_" + userId.slice(-8)]
        );
        await client.query(
            "INSERT INTO bots (id,owner_id,name) VALUES ($1,$2,$3)",
            [botId, userId, "integration-bot"]
        );

        await client.query("SAVEPOINT uniqueness_check");
        await assert.rejects(
            client.query("INSERT INTO bots (id,owner_id,name) VALUES ($1,$2,$3)",
                [botId + "_dup", userId, "integration-bot"]),
            error => error && error.code === "23505"
        );
        await client.query("ROLLBACK TO SAVEPOINT uniqueness_check");
        await client.query("RELEASE SAVEPOINT uniqueness_check");

        await client.query("SAVEPOINT foreign_key_check");
        await assert.rejects(
            client.query("INSERT INTO bots (id,owner_id,name) VALUES ($1,$2,$3)",
                [botId + "_orphan", userId + "_missing", "orphan"]),
            error => error && error.code === "23503"
        );
        await client.query("ROLLBACK TO SAVEPOINT foreign_key_check");
        await client.query("RELEASE SAVEPOINT foreign_key_check");
    } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
        await pool.end();
    }
});
