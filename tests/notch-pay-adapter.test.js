"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createNotchPayAdapters, readKeys, SIGNATURE_HEADER } = require("../server/services/payment-providers/notch-pay.adapter");
const { processProviderWebhook } = require("../server/services/payment-providers/settlement-orchestrator");
const { assertProviderAdapter } = require("../server/services/payment-providers/adapter-contract");

const TEST_ENV = {
    NOTCH_PAY_PUBLIC_KEY: "pk_test_publicexample",
    NOTCH_PAY_PRIVATE_KEY: "sk_test_privateexample",
    NOTCH_PAY_HASH_KEY: "hsk_test_hashexample"
};

// Fake Notch Pay: records every call and answers like the documented endpoints.
function fakeNotchPay({ status = "complete", amount = 600, currency = "XAF", failCreate = false } = {}) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
        if (failCreate) return new Response(JSON.stringify({ message: "nope" }), { status: 422 });
        if (init.method === "POST" && url.endsWith("/payments")) {
            return new Response(JSON.stringify({ status: "Accepted", transaction: { reference: "NP-REF-1", status: "pending" } }), { status: 201 });
        }
        if (init.method === "POST" && url.includes("/payments/")) {
            return new Response(JSON.stringify({ message: "prompt sent" }), { status: 200 });
        }
        return new Response(JSON.stringify({ transaction: { reference: "NP-REF-1", status, amount, currency, merchant_reference: "order-9" } }), { status: 200 });
    };
    return { calls, fetchImpl };
}

const signed = (body, key = TEST_ENV.NOTCH_PAY_HASH_KEY) => ({
    rawBody: Buffer.from(body),
    headers: { [SIGNATURE_HEADER]: crypto.createHmac("sha256", key).update(Buffer.from(body)).digest("hex") }
});
const webhookBody = JSON.stringify({ event: "payment.complete", data: { reference: "NP-REF-1", merchant_reference: "order-9" } });

test("both adapters satisfy the NEXHOST adapter contract", () => {
    const { mtn_momo, orange_money } = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: fakeNotchPay().fetchImpl });
    assert.equal(assertProviderAdapter(mtn_momo, "mtn_momo").paymentMethod, "mtn_momo");
    assert.equal(assertProviderAdapter(orange_money, "orange_money").paymentMethod, "orange_money");
});

test("the adapter stays unconfigured unless keys are complete and in the same mode", () => {
    const make = env => createNotchPayAdapters({ env, fetchImpl: fakeNotchPay().fetchImpl }).mtn_momo;
    assert.equal(make({}).isConfigured(), false);
    assert.equal(make({ ...TEST_ENV, NOTCH_PAY_HASH_KEY: "" }).isConfigured(), false, "webhook hash key is required");
    assert.equal(make({ ...TEST_ENV, NOTCH_PAY_PRIVATE_KEY: "sk_live_mixed" }).isConfigured(), false, "no mixing modes");
    assert.equal(make({ ...TEST_ENV, NOTCH_PAY_HASH_KEY: "hsk_live_mixed" }).isConfigured(), false, "no mixing modes");
    assert.equal(make(TEST_ENV).isConfigured(), true);
    assert.equal(readKeys(TEST_ENV).mode, "test");
});

test("checkout creates a reference, then sends the prompt on the MTN channel", async () => {
    const np = fakeNotchPay();
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: np.fetchImpl }).mtn_momo;
    const result = await adapter.createCheckout({ orderId: "order-9", amountMinor: 600, currency: "XAF", phone: "+237670000000", description: "Standard" });
    assert.deepEqual(result, { providerReference: "NP-REF-1" });
    assert.equal(np.calls.length, 2);
    assert.equal(np.calls[0].url, "https://api.notchpay.co/payments");
    assert.equal(np.calls[0].body.merchant_reference, "order-9");
    assert.equal(np.calls[0].body.phone, "+237670000000", "Notch Pay needs a phone or email on create");
    assert.equal(np.calls[1].url, "https://api.notchpay.co/payments/NP-REF-1");
    assert.equal(np.calls[1].body.channel, "cm.mtn");
    assert.equal(np.calls[1].body.data.phone, "+237670000000");
    assert.equal(np.calls[0].headers.Authorization, TEST_ENV.NOTCH_PAY_PUBLIC_KEY);
    assert.equal(np.calls[0].headers["X-Grant"], TEST_ENV.NOTCH_PAY_PRIVATE_KEY);
});

test("the Orange adapter uses the Orange channel", async () => {
    const np = fakeNotchPay();
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: np.fetchImpl }).orange_money;
    await adapter.createCheckout({ orderId: "order-9", amountMinor: 1400, currency: "XAF", phone: "+237690000000" });
    assert.equal(np.calls[1].body.channel, "cm.orange");
});

test("malformed phone numbers are refused before any call", async () => {
    const np = fakeNotchPay();
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: np.fetchImpl }).mtn_momo;
    for (const phone of ["670000000", "+23367000000", "+2376700000001", "", undefined]) {
        await assert.rejects(adapter.createCheckout({ orderId: "o", amountMinor: 600, currency: "XAF", phone }), { statusCode: 400 });
    }
    assert.equal(np.calls.length, 0);
});

test("a failed Notch Pay request surfaces as a provider error and is not settled", async () => {
    const np = fakeNotchPay({ failCreate: true });
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: np.fetchImpl }).mtn_momo;
    await assert.rejects(adapter.createCheckout({ orderId: "o", amountMinor: 600, currency: "XAF", phone: "+237670000000" }), { statusCode: 502 });
});

test("only a 'complete' status counts as settled, and the amount comes from Notch Pay", async () => {
    for (const [status, settled] of [["complete", true], ["failed", false], ["pending", false], ["processing", false]]) {
        const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: fakeNotchPay({ status }).fetchImpl }).mtn_momo;
        const tx = await adapter.fetchTransaction("NP-REF-1");
        assert.equal(tx.settled, settled, status);
        assert.equal(tx.amountMinor, 600);
        assert.equal(tx.currency, "XAF");
        assert.equal(tx.orderId, "order-9");
    }
});

test("webhooks with a valid signature are authentic and carry only references", () => {
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: fakeNotchPay().fetchImpl }).mtn_momo;
    const verified = adapter.verifyWebhook(signed(webhookBody));
    assert.equal(verified.authentic, true);
    assert.deepEqual(verified.event, { orderId: "order-9", providerEventId: "notch-NP-REF-1", providerReference: "NP-REF-1" });
});

test("tampered, wrongly signed, unsigned or malformed webhooks are rejected", () => {
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: fakeNotchPay().fetchImpl }).mtn_momo;
    const good = signed(webhookBody);
    assert.equal(adapter.verifyWebhook({ rawBody: Buffer.from(webhookBody.replace("NP-REF-1", "NP-REF-2")), headers: good.headers }).authentic, false, "edited body");
    assert.equal(adapter.verifyWebhook(signed(webhookBody, "hsk_test_someone_else")).authentic, false, "wrong key");
    assert.equal(adapter.verifyWebhook({ rawBody: Buffer.from(webhookBody), headers: {} }).authentic, false, "unsigned");
    assert.equal(adapter.verifyWebhook({ rawBody: Buffer.from(webhookBody), headers: { [SIGNATURE_HEADER]: "abc" } }).authentic, false, "short signature");
    assert.equal(adapter.verifyWebhook(signed("not json")).authentic, false, "not JSON");
    assert.equal(adapter.verifyWebhook(signed(JSON.stringify({ data: { reference: "NP-REF-1" } }))).authentic, false, "missing order id");
});

test("with no hash key configured, nothing is trusted", () => {
    const adapter = createNotchPayAdapters({ env: { ...TEST_ENV, NOTCH_PAY_HASH_KEY: "" }, fetchImpl: fakeNotchPay().fetchImpl }).mtn_momo;
    assert.equal(adapter.verifyWebhook(signed(webhookBody, "")).authentic, false);
});

test("the webhook and the re-fetched transaction agree, so settlement accepts a real payment", async () => {
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: fakeNotchPay({ status: "complete" }).fetchImpl }).mtn_momo;
    const applied = [];
    const settlementService = { applyVerifiedProviderPayment: async v => { applied.push(v); return { ok: true }; } };
    const result = await processProviderWebhook({ adapter, ...signed(webhookBody), settlementService });
    assert.deepEqual(result, { ok: true });
    assert.equal(applied[0].provider, "mtn_momo");
    assert.equal(applied[0].amountMinor, 600);
    assert.equal(applied[0].providerEventId, "notch-NP-REF-1");
});

test("a webhook for a payment Notch Pay still reports as failed is refused", async () => {
    const adapter = createNotchPayAdapters({ env: TEST_ENV, fetchImpl: fakeNotchPay({ status: "failed" }).fetchImpl }).mtn_momo;
    const settlementService = { applyVerifiedProviderPayment: async () => { throw new Error("must not settle"); } };
    await assert.rejects(processProviderWebhook({ adapter, ...signed(webhookBody), settlementService }), { statusCode: 409 });
});
