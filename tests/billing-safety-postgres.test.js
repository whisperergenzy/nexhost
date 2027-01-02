"use strict";
// Money that has been verified must buy what was ordered or reach the customer's balance.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { setupEnvironment, createServerFixture } = require("./helpers/git-deploy-harness");

const skip = process.env.POSTGRES_INTEGRATION === "true" ? false : "set POSTGRES_INTEGRATION=true";
const STANDARD = "premium-server-starter";
const PLUS = "premium-server-level-2";
const ENV = { NOTCH_PAY_PUBLIC_KEY: "pk_test_x1", NOTCH_PAY_PRIVATE_KEY: "sk_test_x1", NOTCH_PAY_HASH_KEY: "hsk_test_x1", NEXHOST_MTN_MOMO_ENABLED: "true" };
const base = { paymentMethod: "bank", countryCode: "US", currency: "USD" };
let env, billing, lifecycle, checkout, restore;

test.before(async () => {
    if (skip) return;
    env = await setupEnvironment();
    billing = require("../server/services/payment-billing.service");
    lifecycle = require("../server/services/server-lifecycle.service");
    checkout = require("../server/services/mobile-money-checkout.service");
    restore = require("../server/services/workload-restore.service");
});
test.after(async () => { if (env) await env.teardown(); });

const q = (sql, params) => env.postgres.query(sql, params);
const key = () => "key-" + crypto.randomUUID();
const settle = (order, { method = "bank", provider = "bank_transfer", reference = key(), event = "confirm-" + order.id } = {}) =>
    billing.applyVerifiedProviderPayment({
        verified: true, orderId: order.id, provider, providerEventId: event, providerReference: reference,
        amountMinor: Number(order.amount_minor), currency: order.currency.trim(), paymentMethod: method
    });
const balance = async (ownerId, currency = "USD") =>
    Number((await q("SELECT balance_minor FROM account_balances WHERE owner_id=$1 AND currency=$2", [ownerId, currency])).rows[0]?.balance_minor || 0);
const expire = order => q("UPDATE payment_orders SET expires_at = CURRENT_TIMESTAMP - INTERVAL '2 days' WHERE id=$1", [order.id]);
const newUser = async () => (await createServerFixture(env.postgres)).userId;

async function paidServer({ status = "active", periodEnd = "CURRENT_TIMESTAMP + INTERVAL '15 days'", extra = "purge_after=NULL" } = {}) {
    const fx = await createServerFixture(env.postgres);
    const id = crypto.randomUUID();
    await q(
        `INSERT INTO server_subscriptions
            (id, user_id, server_id, product_id, status, currency, amount_minor, auto_renew,
             current_period_start, current_period_end, billing_interval)
         VALUES ($1,$2,$3,$4,$5,'USD',100,TRUE,CURRENT_TIMESTAMP - INTERVAL '15 days',${periodEnd},'monthly')`,
        [id, fx.userId, fx.botId, STANDARD, status]
    );
    await q(`UPDATE server_subscriptions SET ${extra} WHERE id=$1`, [id]);
    return { ...fx, subscriptionId: id };
}
const purchase = async (ownerId, serverName, options = {}) => (await billing.createServerOrder({
    ownerId, productId: STANDARD, serverName, idempotencyKey: key(), ...base, ...options
})).order;
const renewal = async fx => (await billing.createServerRenewalOrder({ ownerId: fx.userId, serverId: fx.botId, idempotencyKey: key(), ...base })).order;

test("automatic renewal works with a database timestamp that has microseconds", { skip }, async () => {
    const fx = await paidServer({ periodEnd: "date_trunc('second', CURRENT_TIMESTAMP) - INTERVAL '1 minute' + INTERVAL '123456 microseconds'" });
    await q("INSERT INTO account_balances (owner_id, currency, balance_minor) VALUES ($1,'USD',1000)", [fx.userId]);
    await lifecycle.runLifecyclePass({ backups: false });
    const row = (await q("SELECT status, current_period_end > CURRENT_TIMESTAMP AS future FROM server_subscriptions WHERE id=$1", [fx.subscriptionId])).rows[0];
    assert.deepEqual(row, { status: "active", future: true });
    assert.equal(await balance(fx.userId), 900);
});

test("a bank transfer confirmed after the order expired is still honoured", { skip }, async () => {
    const owner = await newUser();
    const order = await purchase(owner, "Late payer");
    await expire(order);
    const result = await settle(order);
    assert.ok(result.serverId);
});

test("one payment reference cannot pay for two orders", { skip }, async () => {
    const owner = await newUser();
    const first = await purchase(owner, "Ref one");
    const second = await purchase(owner, "Ref two");
    await settle(first, { reference: "TRX-9001" });
    await assert.rejects(() => settle(second, { reference: "trx-9001" }), { statusCode: 409 });
});

test("a server name taken before payment does not lose the purchase", { skip }, async () => {
    const owner = await newUser();
    const first = await purchase(owner, "Same name");
    const second = await purchase(owner, "Same name");
    await settle(first);
    const result = await settle(second);
    assert.equal((await q("SELECT name FROM servers WHERE id=$1", [result.serverId])).rows[0].name, "Same name 2");
    await assert.rejects(() => purchase(owner, "Same name"), { statusCode: 409 });
});

test("an upgrade paid after a renewal goes to the balance instead of covering the new period", { skip }, async () => {
    const fx = await paidServer();
    const input = { ownerId: fx.userId, serverId: fx.botId, targetProductId: PLUS, idempotencyKey: key(), ...base };
    const upgrade = (await billing.createServerUpgradeOrder(input)).order;
    assert.equal((await billing.createServerUpgradeOrder(input)).reused, true);
    await settle(await renewal(fx));
    const result = await settle(upgrade);
    assert.equal(result.creditedToBalance, true);
    assert.equal(await balance(fx.userId), Number(upgrade.amount_minor));
    assert.equal((await q("SELECT product_id FROM server_subscriptions WHERE id=$1", [fx.subscriptionId])).rows[0].product_id, STANDARD);
});

test("a renewal paid after the server was deleted goes to the balance", { skip }, async () => {
    const fx = await paidServer({ status: "suspended", periodEnd: "CURRENT_TIMESTAMP - INTERVAL '9 days'" });
    const order = await renewal(fx);
    await q("UPDATE server_subscriptions SET purge_after = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id=$1", [fx.subscriptionId]);
    require("node:fs").mkdirSync(require("../storage/paths").bots, { recursive: true });
    await lifecycle.runLifecyclePass({ backups: false });
    const result = await settle(order);
    assert.equal(result.creditedToBalance, true);
    assert.equal(await balance(fx.userId), Number(order.amount_minor));
});

// A fake Notch Pay. `prompt` decides what happens when the phone prompt is sent.
function fakeNotchPay() {
    const state = { count: 0, prompt: "ok", amounts: new Map(), original: globalThis.fetch };
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (init.method === "POST" && u.endsWith("/payments")) {
            const reference = "trx.safe_" + (++state.count);
            state.amounts.set(reference, JSON.parse(init.body).amount);
            return new Response(JSON.stringify({ transaction: { reference } }), { status: 201 });
        }
        if (init.method === "POST") {
            if (state.prompt === "timeout") throw new Error("timed out");
            return new Response("{}", { status: 202 });
        }
        const reference = decodeURIComponent(u.split("/payments/")[1]);
        return new Response(JSON.stringify({ transaction: { reference, status: "complete", amount: state.amounts.get(reference), currency: "XAF" } }), { status: 200 });
    };
    return state;
}

test("a timed-out prompt and a missed webhook are recovered, and a double payment is credited", { skip }, async () => {
    const fake = fakeNotchPay();
    try {
        const owner = await newUser();
        const order = await purchase(owner, "Momo server", { paymentMethod: "mtn_momo", countryCode: "CM", currency: "XAF" })
            .catch(async () => {
                const id = crypto.randomUUID();
                await q(
                    `INSERT INTO payment_orders (id, owner_id, plan_id, plan_name, amount_minor, currency, payment_method, idempotency_key,
                         expires_at, order_type, product_id, server_id, country_code, auto_renew, server_config)
                     VALUES ($1,$2,NULL,'Standard',600,'XAF','mtn_momo',$3,CURRENT_TIMESTAMP + INTERVAL '30 minutes',
                         'server_purchase',$4,$5,'CM',FALSE,$6::jsonb)`,
                    [id, owner, key(), STANDARD, crypto.randomUUID(),
                        JSON.stringify({ name: "Momo server", applicationType: "web", runtime: "node", entryFile: "index.js", interval: "monthly" })]
                );
                return { id, amount_minor: 600, currency: "XAF" };
            });
        const start = () => checkout.startMobileMoneyCheckout({ ownerId: owner, orderId: order.id, provider: "mtn_momo", phone: "+237670000000", env: ENV });

        fake.prompt = "timeout";
        await assert.rejects(start, /timed out/);
        fake.prompt = "ok";
        const retry = await start();
        assert.equal(retry.reused, false);

        // Both prompts were approved and neither webhook arrived.
        const result = await checkout.reconcileMobileMoneyPayments({ env: ENV });
        assert.equal(result.settled, 2);
        assert.equal((await q("SELECT status FROM payment_orders WHERE id=$1", [order.id])).rows[0].status, "paid");
        assert.equal((await q("SELECT COUNT(*)::int AS n FROM servers WHERE owner_id=$1 AND name='Momo server'", [owner])).rows[0].n, 1);
        assert.equal(await balance(owner, "XAF"), Number(order.amount_minor));
        assert.equal((await checkout.reconcileMobileMoneyPayments({ env: ENV })).settled, 0);
    } finally {
        globalThis.fetch = fake.original;
    }
});

test("an old renewal paid after an upgrade cannot undo the upgrade, and credited money cannot be refunded", { skip }, async () => {
    const fx = await paidServer();
    const old = await renewal(fx);
    const upgrade = (await billing.createServerUpgradeOrder({ ownerId: fx.userId, serverId: fx.botId, targetProductId: PLUS, idempotencyKey: key(), ...base })).order;
    await settle(upgrade);
    assert.equal((await settle(old)).creditedToBalance, true);
    assert.equal((await q("SELECT product_id FROM server_subscriptions WHERE id=$1", [fx.subscriptionId])).rows[0].product_id, PLUS);
    await assert.rejects(() => billing.requestPaymentRefund({ ownerId: fx.userId, orderId: old.id, reason: "Please refund this payment" }), { statusCode: 404 });
});

test("restart waits for the runtime, adopts running workloads and leaves stopped ones alone", { skip }, async () => {
    const down = await createServerFixture(env.postgres);
    const alive = await createServerFixture(env.postgres);
    const stopped = await createServerFixture(env.postgres);
    await q("UPDATE bots SET keep_running = TRUE WHERE id IN ($1,$2)", [down.botId, alive.botId]);
    const started = [];
    let dockerReady = false;
    const runtime = {
        getBotStatus: async id => {
            if (!dockerReady) { dockerReady = true; throw new Error("Docker is not ready"); }
            return { status: id === alive.botId ? "running" : "stopped" };
        },
        startBot: async id => started.push(id),
        stopBot: async () => {}
    };
    const result = await restore.restoreWorkloads({ runtime, retryDelayMs: 1 });
    assert.deepEqual(started, [down.botId]);
    assert.equal(result.restarted, 1);
    assert.equal(result.failed, 0);
    assert.ok(!started.includes(stopped.botId));
});

const fund = (ownerId, amount, currency = "USD") => q(
    `INSERT INTO account_balances (owner_id, currency, balance_minor) VALUES ($1,$2,$3)
     ON CONFLICT (owner_id, currency) DO UPDATE SET balance_minor = $3`, [ownerId, currency, amount]);

test("automatic renewal applies a scheduled downgrade and charges the lower price", { skip }, async () => {
    const fx = await paidServer({ periodEnd: "CURRENT_TIMESTAMP - INTERVAL '1 minute'" });
    await q("UPDATE server_subscriptions SET product_id=$2, amount_minor=235, downgrade_product_id=$3 WHERE id=$1",
        [fx.subscriptionId, PLUS, STANDARD]);
    // Enough for the smaller plan only.
    await fund(fx.userId, 150);
    await lifecycle.runLifecyclePass({ backups: false });
    const row = (await q("SELECT status, product_id, downgrade_product_id, amount_minor FROM server_subscriptions WHERE id=$1", [fx.subscriptionId])).rows[0];
    assert.equal(row.status, "active");
    assert.equal(row.product_id, STANDARD);
    assert.equal(row.downgrade_product_id, null);
    assert.equal(Number(row.amount_minor), 100);
    assert.equal(await balance(fx.userId), 50);
});

test("the balance buys a new server once, and never without delivering it", { skip }, async () => {
    const owner = await newUser();
    const order = await purchase(owner, "From balance");
    await fund(owner, Number(order.amount_minor) - 1);
    await assert.rejects(() => billing.payOrderWithBalance({ ownerId: owner, orderId: order.id }), { statusCode: 409 });
    assert.equal(await balance(owner), Number(order.amount_minor) - 1);
    await fund(owner, Number(order.amount_minor) * 3);
    const stranger = await newUser();
    await assert.rejects(() => billing.payOrderWithBalance({ ownerId: stranger, orderId: order.id }), { statusCode: 404 });

    const attempts = await Promise.allSettled([1, 2, 3].map(() => billing.payOrderWithBalance({ ownerId: owner, orderId: order.id })));
    assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
    assert.equal(await balance(owner), Number(order.amount_minor) * 2);
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM servers WHERE owner_id=$1 AND name='From balance'", [owner])).rows[0].n, 1);

    // A bank transfer that arrives for the same order is kept as balance.
    assert.equal((await settle(order)).creditedToBalance, true);
    assert.equal(await balance(owner), Number(order.amount_minor) * 3);
});

test("a balance payment that cannot be delivered is rolled back", { skip }, async () => {
    const fx = await paidServer();
    const upgrade = (await billing.createServerUpgradeOrder({ ownerId: fx.userId, serverId: fx.botId, targetProductId: PLUS, idempotencyKey: key(), ...base })).order;
    await settle(await renewal(fx));
    await fund(fx.userId, 1000);
    await assert.rejects(() => billing.payOrderWithBalance({ ownerId: fx.userId, orderId: upgrade.id }), { statusCode: 409 });
    assert.equal(await balance(fx.userId), 1000);
    assert.equal((await q("SELECT status FROM payment_orders WHERE id=$1", [upgrade.id])).rows[0].status, "pending");
    await assert.rejects(() => billing.applyVerifiedProviderPayment({ verified: true, provider: "account_balance" }), { statusCode: 400 });
});

test("an upgrade after an early renewal is charged for all the time left", { skip }, async () => {
    const fx = await paidServer({ periodEnd: "CURRENT_TIMESTAMP + INTERVAL '15 days'" });
    const upgrade = async () => Number((await billing.createServerUpgradeOrder({
        ownerId: fx.userId, serverId: fx.botId, targetProductId: PLUS, idempotencyKey: key(), ...base })).order.amount_minor);
    const before = await upgrade();
    await settle(await renewal(fx));
    const after = await upgrade();
    // About half a month left before, a month and a half after: price difference is 135.
    assert.ok(before >= 64 && before <= 73, `before ${before}`);
    assert.ok(after >= 195 && after <= 210, `after ${after}`);
});
