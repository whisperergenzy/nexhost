const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { setupEnvironment, createServerFixture } = require("./helpers/git-deploy-harness");

const skip = process.env.POSTGRES_INTEGRATION === "true" ? false : "set POSTGRES_INTEGRATION=true";
const GB = 1073741824;
let env;
let quota;
let storage;

test.before(async () => {
    if (skip) return;
    env = await setupEnvironment();
    quota = require("../server/services/resource-quota.service");
    storage = require("../server/services/server-storage-quota.service");
});
test.after(async () => { if (env) await env.teardown(); });

async function newUser() {
    const id = crypto.randomUUID();
    await env.postgres.query(
        "INSERT INTO users (id, email, password_hash, username) VALUES ($1, $2, 'hash', $3)",
        [id, `${id.slice(0, 8)}@example.test`, `u_${id.slice(0, 8)}`]
    );
    return id;
}
const create = (ownerId, n) => quota.createBotRecord({
    id: crypto.randomUUID(), ownerId, name: `srv-${n}`, runtime: "node", entryFile: "index.js"
});

test("free plan row in the database matches the published free tier", { skip }, async () => {
    const row = (await env.postgres.query("SELECT * FROM payment_plans WHERE id='free-testing'")).rows[0];
    assert.equal(row.server_limit, 2);
    assert.equal(row.running_server_limit, 1);
    assert.equal(Number(row.storage_limit_bytes), GB);
    assert.equal(row.features.provisioning_enabled, true);
    assert.equal(Number(row.features.cpu_limit), 0.25);
    assert.equal(Number(row.features.memory_limit_mb), 256);
    // The plan row and the no-subscription fallback must agree.
    const fallback = quota.resolveEntitlementLimits(null, quota.getLimits());
    const fromRow = quota.resolveEntitlementLimits(row, quota.getLimits());
    for (const key of ["botsPerAccount", "runningPerAccount", "storageLimitBytes", "cpuLimit", "memoryLimitMb"]) {
        assert.equal(fromRow[key], fallback[key], key);
    }
});

test("a new account can create two servers and the third is refused", { skip }, async () => {
    const owner = await newUser();
    await create(owner, 1);
    await create(owner, 2);
    await assert.rejects(() => create(owner, 3), error => {
        assert.equal(error.code, "BOT_ACCOUNT_LIMIT");
        assert.match(error.message, /Free plan servers are finished/);
        return true;
    });
});

test("an account attached to the free plan row behaves the same as one with no subscription", { skip }, async () => {
    const owner = await newUser();
    await env.postgres.query(
        `INSERT INTO subscriptions (id, owner_id, plan_id, status, starts_at)
         VALUES ($1, $2, 'free-testing', 'active', CURRENT_TIMESTAMP - INTERVAL '1 minute')`,
        [crypto.randomUUID(), owner]
    );
    await create(owner, 1);
    await create(owner, 2);
    await assert.rejects(() => create(owner, 3), { code: "BOT_ACCOUNT_LIMIT" });
});

test("only one free server can run at a time", { skip }, async () => {
    const a = await createServerFixture(env.postgres);
    const b = await createServerFixture(env.postgres, { userId: a.userId });
    await quota.reserveBotStart(a.botId, a.userId);
    await assert.rejects(() => quota.reserveBotStart(b.botId, a.userId), { code: "BOT_RUNNING_ACCOUNT_LIMIT" });
    await quota.releaseBotReservation(a.botId);
    await quota.reserveBotStart(b.botId, a.userId);
    await quota.releaseBotReservation(b.botId);
});

test("another account's free server is not blocked by this account's running server", { skip }, async () => {
    const a = await createServerFixture(env.postgres);
    const b = await createServerFixture(env.postgres);
    await quota.reserveBotStart(a.botId, a.userId);
    await quota.reserveBotStart(b.botId, b.userId);
    await quota.releaseBotReservation(a.botId);
    await quota.releaseBotReservation(b.botId);
});

test("free servers run with 0.25 vCPU and 256 MB", { skip }, async () => {
    const fx = await createServerFixture(env.postgres);
    assert.deepEqual(await quota.getRuntimeResourceLimits(fx.userId, fx.botId), { cpuLimit: "0.25", memoryLimit: "256m" });
});

test("free server storage cap is 1 GB and is enforced on uploads", { skip }, async () => {
    const fx = await createServerFixture(env.postgres);
    assert.equal(await storage.getServerStorageLimitBytes(fx.botId), GB);
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "nexhost-free-"));
    try {
        fs.writeFileSync(path.join(dir, "a.bin"), Buffer.alloc(1024));
        await storage.assertProjectedStorage(fx.botId, dir, GB - 1024);
        await assert.rejects(() => storage.assertProjectedStorage(fx.botId, dir, GB - 1023), { code: "SERVER_STORAGE_LIMIT_EXCEEDED" });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a lapsed subscription does not fall back to the free allowance", { skip }, async () => {
    const owner = await newUser();
    await env.postgres.query(
        `INSERT INTO subscriptions (id, owner_id, plan_id, status, starts_at, ends_at)
         VALUES ($1, $2, 'free-testing', 'active', CURRENT_TIMESTAMP - INTERVAL '2 days', CURRENT_TIMESTAMP - INTERVAL '1 day')`,
        [crypto.randomUUID(), owner]
    );
    await assert.rejects(() => create(owner, 1), { code: "SUBSCRIPTION_INACTIVE" });
});

test("a paid server uses its product's resources instead of the free caps", { skip }, async () => {
    const fx = await createServerFixture(env.postgres);
    const product = (await env.postgres.query("SELECT id, cpu_cores, memory_mb, included_storage_bytes FROM server_products WHERE memory_mb=512 AND is_active LIMIT 1")).rows[0];
    assert.ok(product, "Standard product exists");
    await env.postgres.query(
        `INSERT INTO server_subscriptions (id, server_id, user_id, product_id, status, currency, amount_minor, current_period_end)
         VALUES ($1, $2, $3, $4, 'active', 'XAF', 600, CURRENT_TIMESTAMP + INTERVAL '30 days')`,
        [crypto.randomUUID(), fx.botId, fx.userId, product.id]
    );
    assert.deepEqual(await quota.getRuntimeResourceLimits(fx.userId, fx.botId), { cpuLimit: String(Number(product.cpu_cores)), memoryLimit: "512m" });
    assert.equal(await storage.getServerStorageLimitBytes(fx.botId), Number(product.included_storage_bytes));
});
