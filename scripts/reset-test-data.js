// Clears customer and test data from the database and the local storage folders.
// Keeps admin accounts, plans, server products, regional prices and the schema.
//
//   node scripts/reset-test-data.js --dry-run   show what would be removed
//   node scripts/reset-test-data.js             remove it after typing the confirmation
//
// Stop NEXHOST before running this, and take a backup first with npm run db:postgres:backup.

require("dotenv").config({ quiet: true });
const fs = require("node:fs/promises");
const path = require("node:path");
const readline = require("node:readline/promises");
const { pool, withTransaction } = require("../database/postgres");
const storage = require("../storage/paths");

const CONFIRMATION = "DELETE TEST DATA";

const DATA_TABLES = [
    "sessions", "oauth_accounts", "email_verification_codes", "password_reset_tokens",
    "servers", "bots", "bot_configuration_history", "bot_environment_variables",
    "bot_runtime_reservations", "deployments", "deployment_git_sources", "git_webhook_deliveries",
    "server_git_settings", "server_activity_events", "server_backups", "server_billing_notices",
    "server_installation_events", "server_notification_attempts", "server_provisioning_jobs",
    "server_storage_addons", "server_subscriptions", "server_uptime_checks", "server_uptime_incidents",
    "resource_usage_history", "dashboard_notifications",
    "payment_orders", "payment_receipts", "payment_reconciliation_events", "payment_refund_requests",
    "payment_transactions", "payment_webhook_events", "billing_audit_events", "subscriptions",
    "support_messages", "support_tickets", "support_email_events"
];

const STORAGE_FOLDERS = ["bots", "snapshots", "server-sources", "quarantine"];

async function existingTables(names) {
    const result = await pool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)",
        [names]
    );
    return result.rows.map(row => row.table_name);
}

async function countRows() {
    const tables = await existingTables(DATA_TABLES);
    const counts = {};
    for (const table of tables) {
        const result = await pool.query(`SELECT COUNT(*)::int AS n FROM "${table}"`);
        counts[table] = result.rows[0].n;
    }
    const users = await pool.query("SELECT role, COUNT(*)::int AS n FROM users GROUP BY role");
    return { counts, users: users.rows };
}

async function clearStorage() {
    const removed = [];
    for (const folder of STORAGE_FOLDERS) {
        const target = path.join(storage.root, folder);
        const entries = await fs.readdir(target).catch(() => []);
        for (const entry of entries) {
            await fs.rm(path.join(target, entry), { recursive: true, force: true });
        }
        removed.push(`${folder}: ${entries.length} item(s)`);
    }
    return removed;
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");
    const summary = await countRows();

    console.log("Accounts by role:");
    for (const row of summary.users) console.log(`  ${row.role}: ${row.n}`);
    console.log("Rows that will be removed:");
    for (const [table, n] of Object.entries(summary.counts)) {
        if (n > 0) console.log(`  ${table}: ${n}`);
    }
    console.log("Storage folders that will be emptied:", STORAGE_FOLDERS.join(", "));
    console.log("Kept: admin accounts, payment_plans, server_products, regional_server_prices, restricted_emails.");

    if (dryRun) {
        console.log("\nDry run only. Nothing was removed.");
        return;
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`\nType ${CONFIRMATION} to continue: `);
    rl.close();
    if (answer.trim() !== CONFIRMATION) {
        console.log("Confirmation did not match. Nothing was removed.");
        return;
    }

    const tables = await existingTables(DATA_TABLES);
    await withTransaction(async client => {
        if (tables.length) {
            await client.query(`TRUNCATE ${tables.map(t => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
        }
        await client.query("DELETE FROM users WHERE role <> 'admin'");
    });
    console.log("Database cleared. Admin accounts were kept.");

    const removed = await clearStorage();
    console.log("Storage cleared:", removed.join("; "));
    console.log("Log in again as admin; your old session was removed.");
}

main()
    .catch(error => {
        console.error("Reset failed:", error.message);
        process.exitCode = 1;
    })
    .finally(() => pool.end().catch(() => {}));
