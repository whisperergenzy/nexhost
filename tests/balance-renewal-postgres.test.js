const test = require("node:test");
const assert = require("node:assert/strict");

const enabled = process.env.POSTGRES_INTEGRATION === "true" && !!process.env.DATABASE_URL;
const skip = !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL";

test("real PostgreSQL: balance renews a period once and refuses when short", { skip }, async () => {
    const database = require("../database/postgres");
    const billing = require("../server/services/payment-billing.service");
    const { tryBalanceRenewal } = require("../server/services/server-lifecycle.service");
    const id = "renew-" + process.pid;
    const productId = "bal-test-" + process.pid;
    const serverId = id + "-server";
    const subscriptionId = id + "-sub";

    process.env.NEXHOST_ALLOW_EMPTY_DATABASE = process.env.NEXHOST_ALLOW_EMPTY_DATABASE || "true";
    await database.initializeDatabase();
    try {
        await database.query("INSERT INTO users (id, email, password_hash, username) VALUES ($1,$2,'x',$3)", [id, id + "@example.test", id]);
        await database.query("INSERT INTO bots (id, owner_id, name) VALUES ($1,$2,$3)", [id + "-bot", id, id + "-bot-name"]);
        await database.query(
            `INSERT INTO servers (id, bot_id, owner_id, name, application_type, runtime, entry_file, source_type)
             VALUES ($1,$2,$3,'Renew test','other','node','index.js','zip')`,
            [serverId, id + "-bot", id]
        );
        await billing.createServerProduct({ id: productId, name: "Renew test", description: "", cpuCores: 1, memoryMb: 512, includedStorageBytes: 1073741824, amountMinor: 470, sortOrder: 1 });

        const periodEnd = new Date(Date.now() - 60 * 1000);
        await database.query(
            `INSERT INTO server_subscriptions (id, user_id, server_id, product_id, status, currency, amount_minor, auto_renew,
                 current_period_start, current_period_end, billing_interval)
             VALUES ($1,$2,$3,$4,'active','USD',470,TRUE,$5,$6,'monthly')`,
            [subscriptionId, id, serverId, productId, new Date(periodEnd.getTime() - 30 * 86400000), periodEnd]
        );
        await database.query("INSERT INTO account_balances (owner_id, currency, balance_minor) VALUES ($1,'USD',1000)", [id]);

        const row = { id: subscriptionId, user_id: id, currency: "USD", amount_minor: 470, billing_interval: "monthly", current_period_end: periodEnd };

        assert.equal(await tryBalanceRenewal(row), true);
        let balance = await billing.getAccountBalances(id);
        assert.equal(String(balance.balances[0].balance_minor), "530");

        const extended = await database.query("SELECT current_period_end FROM server_subscriptions WHERE id=$1", [subscriptionId]);
        assert.ok(new Date(extended.rows[0].current_period_end) > periodEnd);

        // The same period cannot be debited twice.
        assert.equal(await tryBalanceRenewal(row), false);
        balance = await billing.getAccountBalances(id);
        assert.equal(String(balance.balances[0].balance_minor), "530");

        // A short balance leaves the period alone, so the grace period can apply.
        await database.query("UPDATE account_balances SET balance_minor=100 WHERE owner_id=$1", [id]);
        const laterRow = { ...row, current_period_end: extended.rows[0].current_period_end };
        assert.equal(await tryBalanceRenewal(laterRow), false);
        balance = await billing.getAccountBalances(id);
        assert.equal(String(balance.balances[0].balance_minor), "100");
    } finally {
        await database.query("DELETE FROM account_balance_ledger WHERE owner_id=$1", [id]);
        await database.query("DELETE FROM account_balances WHERE owner_id=$1", [id]);
        await database.query("DELETE FROM server_subscriptions WHERE id=$1", [subscriptionId]);
        await database.query("DELETE FROM servers WHERE id=$1", [serverId]);
        await database.query("DELETE FROM bots WHERE id=$1", [id + "-bot"]);
        await database.query("DELETE FROM server_products WHERE id=$1", [productId]);
        await database.query("DELETE FROM users WHERE id=$1", [id]);
    }
});
