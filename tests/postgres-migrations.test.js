const test = require("node:test");
const assert = require("node:assert/strict");
const {
    MIGRATIONS,
    runPostgresMigrations
} = require("../database/postgres-migrations");

function fakeDatabase(initialVersions = []) {
    const applied = new Set(initialVersions);
    const statements = [];

    const database = {
        async query(sql) {
            statements.push(sql.trim());
            return { rows: [], rowCount: 0 };
        },

        async withTransaction(callback) {
            const before = new Set(applied);
            const client = {
                async query(sql, values = []) {
                    const statement = sql.trim();
                    statements.push(statement);

                    if (statement.startsWith("SELECT version FROM schema_migrations")) {
                        return {
                            rows: [...applied].sort((a, b) => a - b).map(version => ({ version })),
                            rowCount: applied.size
                        };
                    }

                    if (statement.includes("SELECT LOWER(email) AS email")) {
                        return {
                            rows: [
                                { email: "nexhostsupport@gmail.com" },
                                { email: "nkamngangprecious5@gmail.com" }
                            ],
                            rowCount: 2
                        };
                    }

                    if (statement.startsWith("INSERT INTO schema_migrations")) {
                        applied.add(Number(values[0]));
                        return { rows: [], rowCount: 1 };
                    }

                    return { rows: [], rowCount: 0 };
                }
            };

            try {
                return await callback(client);
            } catch (error) {
                applied.clear();
                for (const version of before) applied.add(version);
                throw error;
            }
        }
    };

    return { database, applied, statements };
}

test("PostgreSQL migrations are explicitly ordered and contiguous", () => {
    assert.deepEqual(
        MIGRATIONS.map(migration => migration.version),
        Array.from({ length: MIGRATIONS.length }, (_, index) => index + 1)
    );
    assert.ok(MIGRATIONS.every(migration =>
        typeof migration.name === "string" &&
        typeof migration.up === "function"
    ));
});

test("fresh PostgreSQL databases apply each migration in order and record it", async () => {
    const ctx = fakeDatabase();

    await runPostgresMigrations(ctx.database);

    assert.deepEqual(
        [...ctx.applied].sort((a, b) => a - b),
        MIGRATIONS.map(migration => migration.version)
    );

    const recorded = ctx.statements
        .filter(statement => statement.startsWith("INSERT INTO schema_migrations"))
        .length;

    assert.equal(recorded, MIGRATIONS.length);
    assert.ok(ctx.statements.some(statement =>
        statement.includes("pg_advisory_xact_lock")
    ));
});

test("re-running migrations does not apply already-recorded versions", async () => {
    const ctx = fakeDatabase();

    await runPostgresMigrations(ctx.database);
    const firstRunCount = ctx.statements.length;

    await runPostgresMigrations(ctx.database);

    const recorded = ctx.statements
        .filter(statement => statement.startsWith("INSERT INTO schema_migrations"))
        .length;

    assert.equal(recorded, MIGRATIONS.length);
    assert.ok(ctx.statements.length > firstRunCount);
});

test("unknown future migration versions block startup migration", async () => {
    const ctx = fakeDatabase([99]);

    await assert.rejects(
        runPostgresMigrations(ctx.database),
        /unsupported migration version 99/
    );

    assert.deepEqual([...ctx.applied], [99]);
});


test("billing migration creates plans, idempotent orders, transactions, and subscriptions", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(25));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /CREATE TABLE IF NOT EXISTS payment_plans/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS payment_orders/);
    assert.match(sql, /UNIQUE\(owner_id, idempotency_key\)/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS payment_transactions/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS subscriptions/);
});

test("verified payment linkage migration adds an order subscription reference", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(26));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /ADD COLUMN IF NOT EXISTS subscription_id TEXT/);
    assert.match(sql, /REFERENCES subscriptions\(id\) ON DELETE SET NULL/);
});


test("free testing plan allows two servers with CPU and memory caps", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(28));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /server_limit = 2/);
    assert.match(sql, /running_server_limit = 2/);
    assert.match(sql, /provisioning_enabled/);
    assert.match(sql, /cpu_limit/);
    assert.match(sql, /memory_limit_mb/);
});
test("Premium hosting catalogue publishes three preview tiers with explicit resources", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(29));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /premium-starter/);
    assert.match(sql, /premium-growth/);
    assert.match(sql, /premium-professional/);
    assert.match(sql, /payment_coming_soon/);
    assert.match(sql, /cpu_limit/);
    assert.match(sql, /memory_limit_mb/);
    assert.match(sql, /ON CONFLICT/);
});

test("reconciliation observation migration creates a durable audit table", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(27));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /CREATE TABLE IF NOT EXISTS payment_reconciliation_events/);
    assert.match(sql, /REFERENCES payment_orders\(id\) ON DELETE RESTRICT/);
    assert.match(sql, /REFERENCES users\(id\) ON DELETE RESTRICT/);
    assert.match(sql, /amount_mismatch/);
    assert.match(sql, /idx_payment_reconciliation_events_order/);
    assert.match(sql, /CREATE TRIGGER trg_payment_reconciliation_events_immutable/);
    assert.match(sql, /BEFORE UPDATE OR DELETE ON payment_reconciliation_events/);
});

test("per-server billing migration adds regional prices, independent subscriptions, storage add-ons, receipts and refunds", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(30));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /CREATE TABLE IF NOT EXISTS server_products/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS regional_server_prices/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS server_subscriptions/);
    assert.match(sql, /auto_renew BOOLEAN NOT NULL DEFAULT FALSE/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS server_storage_addons/);
    assert.match(sql, /storage_gb INTEGER NOT NULL CHECK \(storage_gb > 0 AND storage_gb % 10 = 0\)/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS payment_receipts/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS payment_refund_requests/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS payment_webhook_events/);
});

test("Premium Starter product is published at USD 1 per server with explicit resources", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(32));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /premium-server-starter/);
    assert.match(sql, /1 vCPU, 1 GB RAM and 10 GB storage/);
    assert.match(sql, /10737418240, 100, 'USD', 'monthly', TRUE/);
    assert.match(sql, /ON CONFLICT \(id\) DO NOTHING/);
});

test("Premium Server Levels 2 and 3 are published at approved USD prices and resource limits", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(33));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /premium-server-level-2/);
    assert.match(sql, /premium-server-level-3/);
    assert.match(sql, /2 vCPU, 2 GB RAM and 20 GB storage/);
    assert.match(sql, /4 vCPU, 4 GB RAM and 40 GB storage/);
    assert.match(sql, /21474836480, 200, 'USD', 'monthly', TRUE/);
    assert.match(sql, /42949672960, 400, 'USD', 'monthly', TRUE/);
    assert.match(sql, /ON CONFLICT \(id\) DO UPDATE SET/);
});

test("server purchase migration stores validated configuration and permits unconfigured workspaces", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(31));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /ADD COLUMN IF NOT EXISTS server_config JSONB/);
    assert.match(sql, /source_type IN \('none', 'github', 'zip'\)/);
    assert.match(sql, /regional_server_prices_payment_method_check/);
});

test("unavailable bot execution status is permitted by migration 36", async () => {
    const ctx = fakeDatabase();
    await runPostgresMigrations(ctx.database);
    assert.ok(ctx.applied.has(36));
    const sql = ctx.statements.join("\n");
    assert.match(sql, /DROP CONSTRAINT IF EXISTS bots_status_check/);
    assert.match(sql, /CHECK \(status IN \('stopped', 'running', 'crashed', 'unavailable'\)\)/);
});
