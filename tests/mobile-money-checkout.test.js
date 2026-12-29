"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { setupEnvironment, createServerFixture } = require("./helpers/git-deploy-harness");

const skip = process.env.POSTGRES_INTEGRATION === "true" ? false : "set POSTGRES_INTEGRATION=true";
const KEYS = { NOTCH_PAY_PUBLIC_KEY: "pk_test_x1", NOTCH_PAY_PRIVATE_KEY: "sk_test_x1", NOTCH_PAY_HASH_KEY: "hsk_test_x1" };
const ENV = { ...KEYS, NEXHOST_MTN_MOMO_ENABLED: "true", NEXHOST_ORANGE_MONEY_ENABLED: "false" };
const STANDARD = "premium-server-starter";
let env, checkout, webhooks, originalFetch, remote;

// Fake Notch Pay: create, prompt, and status. The status can be changed per test.
function installFakeNotchPay() {
    remote = { status: "complete", created: [], prompts: [] };
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (init.method === "POST" && u.endsWith("/payments")) {
            const body = JSON.parse(init.body);
            const reference = `trx.test_${remote.created.length + 1}`;
            remote.created.push({ reference, body });
            return new Response(JSON.stringify({ transaction: { reference, status: "pending" } }), { status: 201 });
        }
        if (init.method === "POST") { remote.prompts.push(JSON.parse(init.body)); return new Response("{}", { status: 202 }); }
        const reference = decodeURIComponent(u.split("/payments/")[1]);
        const amount = remote.created.find(c => c.reference === reference)?.body.amount ?? 600;
        return new Response(JSON.stringify({ transaction: { reference, status: remote.status, amount, currency: "XAF" } }), { status: 200 });
    };
}

test.before(async () => {
    if (skip) return;
    env = await setupEnvironment();
    checkout = require("../server/services/mobile-money-checkout.service");
    installFakeNotchPay();
});
test.after(async () => {
    if (originalFetch) globalThis.fetch = originalFetch;
    if (env) await env.teardown();
});

const q = (sql, params) => env.postgres.query(sql, params);
const uid = () => crypto.randomUUID();

// A pending server-purchase order for a real product, like one createServerOrder makes.
async function pendingOrder({ method = "mtn_momo", currency = "XAF", expiresIn = "30 minutes", owner } = {}) {
    const fx = await createServerFixture(env.postgres);
    const orderId = uid();
    await q(
        `INSERT INTO payment_orders
            (id, owner_id, plan_id, plan_name, amount_minor, currency, payment_method, idempotency_key,
             expires_at, order_type, product_id, server_id, country_code, auto_renew, server_config)
         VALUES ($1,$2,NULL,'Standard',600,$3,$4,$5,CURRENT_TIMESTAMP + INTERVAL '${expiresIn}',
                 'server_purchase',$6,$7,'CM',FALSE,$8::jsonb)`,
        [orderId, owner || fx.userId, currency, method, `key-${uid()}`, STANDARD, uid(),
            JSON.stringify({ name: "Test server", applicationType: "web", runtime: "node", entryFile: "index.js", interval: "monthly" })]
    );
    return { orderId, ownerId: owner || fx.userId };
}

const sign = body => crypto.createHmac("sha256", KEYS.NOTCH_PAY_HASH_KEY).update(body).digest("hex");

test("a pending MTN order starts a checkout and saves the reference", { skip }, async () => {
    const order = await pendingOrder();
    const first = await checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV });
    assert.equal(first.reused, false);
    const row = (await q("SELECT * FROM payment_transactions WHERE order_id=$1", [order.orderId])).rows[0];
    assert.equal(row.status, "pending");
    assert.equal(row.provider, "mtn_momo");
    assert.equal(row.provider_reference, first.providerReference);
    assert.equal(remote.prompts.at(-1).channel, "cm.mtn");
});

test("a second tap reuses the open payment instead of prompting again", { skip }, async () => {
    const order = await pendingOrder();
    const a = await checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV });
    const promptsBefore = remote.prompts.length;
    const b = await checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV });
    assert.equal(b.reused, true);
    assert.equal(b.providerReference, a.providerReference);
    assert.equal(remote.prompts.length, promptsBefore);
});

test("checkout refuses wrong owner, wrong method, non-XAF, expired and disabled providers", { skip }, async () => {
    const order = await pendingOrder();
    const stranger = (await createServerFixture(env.postgres)).userId;
    await assert.rejects(checkout.startMobileMoneyCheckout({ ownerId: stranger, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV }), { statusCode: 404 });
    await assert.rejects(checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "orange_money", phone: "+237690000000", env: { ...ENV, NEXHOST_ORANGE_MONEY_ENABLED: "true" } }), { statusCode: 400 });
    const usd = await pendingOrder({ currency: "USD" });
    await assert.rejects(checkout.startMobileMoneyCheckout({ ownerId: usd.ownerId, orderId: usd.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV }), { statusCode: 400 });
    const old = await pendingOrder({ expiresIn: "-1 minute" });
    await assert.rejects(checkout.startMobileMoneyCheckout({ ownerId: old.ownerId, orderId: old.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV }), { statusCode: 409 });
    await assert.rejects(checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000000", env: { ...ENV, NEXHOST_MTN_MOMO_ENABLED: "false" } }), { statusCode: 503 });
});

test("a signed 'complete' webhook activates the order after re-checking with Notch Pay", { skip }, async () => {
    const order = await pendingOrder();
    const started = await checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV });
    remote.status = "complete";
    const body = Buffer.from(JSON.stringify({ event: "payment.complete", data: { reference: started.providerReference } }));
    const result = await checkout.handleNotchPayWebhook({ rawBody: body, headers: { "x-notch-signature": sign(body) }, env: ENV });
    assert.deepEqual(result, { success: true });
    assert.equal((await q("SELECT status FROM payment_orders WHERE id=$1", [order.orderId])).rows[0].status, "paid");
    assert.equal((await q("SELECT status FROM payment_transactions WHERE order_id=$1 AND status='succeeded'", [order.orderId])).rowCount, 1);
});

test("a webhook that Notch Pay still reports as failed settles nothing", { skip }, async () => {
    const order = await pendingOrder();
    const started = await checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000001", env: ENV });
    remote.status = "failed";
    const body = Buffer.from(JSON.stringify({ event: "payment.failed", data: { reference: started.providerReference } }));
    await assert.rejects(checkout.handleNotchPayWebhook({ rawBody: body, headers: { "x-notch-signature": sign(body) }, env: ENV }), { statusCode: 409 });
    assert.equal((await q("SELECT status FROM payment_orders WHERE id=$1", [order.orderId])).rows[0].status, "pending");
    remote.status = "complete";
});

test("forged, unsigned and unknown-reference webhooks are refused", { skip }, async () => {
    const order = await pendingOrder();
    const started = await checkout.startMobileMoneyCheckout({ ownerId: order.ownerId, orderId: order.orderId, provider: "mtn_momo", phone: "+237670000000", env: ENV });
    const body = Buffer.from(JSON.stringify({ event: "payment.complete", data: { reference: started.providerReference } }));
    await assert.rejects(checkout.handleNotchPayWebhook({ rawBody: body, headers: { "x-notch-signature": "00".repeat(32) }, env: ENV }), { statusCode: 403 });
    await assert.rejects(checkout.handleNotchPayWebhook({ rawBody: body, headers: {}, env: ENV }), { statusCode: 403 });
    const unknown = Buffer.from(JSON.stringify({ data: { reference: "trx.never-seen" } }));
    await assert.rejects(checkout.handleNotchPayWebhook({ rawBody: unknown, headers: { "x-notch-signature": sign(unknown) }, env: ENV }), { statusCode: 404 });
    assert.equal((await q("SELECT status FROM payment_orders WHERE id=$1", [order.orderId])).rows[0].status, "pending");
});
