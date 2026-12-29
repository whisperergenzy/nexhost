const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setupEnvironment, createServerFixture } = require("./helpers/git-deploy-harness");

const skip = process.env.POSTGRES_INTEGRATION === "true" ? false : "set POSTGRES_INTEGRATION=true";
const STANDARD = "premium-server-starter";
const PLUS = "premium-server-level-2";
let env, billing, lifecycle, backups, quota;

test.before(async () => {
    if (skip) return;
    env = await setupEnvironment();
    billing = require("../server/services/payment-billing.service");
    lifecycle = require("../server/services/server-lifecycle.service");
    backups = require("../server/services/server-backup.service");
    quota = require("../server/services/resource-quota.service");
});
test.after(async () => { if (env) await env.teardown(); });

const q = (sql, params) => env.postgres.query(sql, params);

async function paidServer({ product = STANDARD, periodEnd = "CURRENT_TIMESTAMP + INTERVAL '10 days'", periodStart = "CURRENT_TIMESTAMP - INTERVAL '20 days'", status = "active", extra = "" } = {}) {
    const fx = await createServerFixture(env.postgres);
    const amount = product === STANDARD ? 100 : 235;
    await q(
        `INSERT INTO server_subscriptions (id, user_id, server_id, product_id, status, currency, amount_minor,
            current_period_start, current_period_end ${extra ? "," + extra.split("=")[0] : ""})
         VALUES ($1,$2,$3,$4,$5,'USD',$6,${periodStart},${periodEnd} ${extra ? "," + extra.split("=")[1] : ""})`,
        [crypto.randomUUID(), fx.userId, fx.botId, product, status, amount]
    );
    return fx;
}
const sub = async fx => (await q("SELECT * FROM server_subscriptions WHERE server_id=$1", [fx.botId])).rows[0];
const settle = (order, n = 1) => billing.applyVerifiedProviderPayment({
    verified: true, orderId: order.id, provider: "test", providerEventId: `evt-${order.id}-${n}`,
    providerReference: `ref-${order.id}`, amountMinor: Number(order.amount_minor), currency: String(order.currency).trim(),
    paymentMethod: "bank"
});
const base = { paymentMethod: "bank", countryCode: "US", currency: "USD" };
const key = () => `key-${crypto.randomUUID()}`;

test("yearly price is twelve months with 10% off", { skip }, () => {
    assert.equal(billing.periodAmount(100, "monthly"), 100);
    assert.equal(billing.periodAmount(100, "yearly"), 1080);
    assert.equal(billing.periodAmount(600, "yearly"), 6480);
});

test("monthly renewal adds a month to the end of a still-active period", { skip }, async () => {
    const fx = await paidServer();
    const before = await sub(fx);
    const { order } = await billing.createServerRenewalOrder({ ownerId: fx.userId, serverId: fx.botId, interval: "monthly", ...base, idempotencyKey: key() });
    assert.equal(Number(order.amount_minor), 100);
    await settle(order);
    const after = await sub(fx);
    const diffDays = (new Date(after.current_period_end) - new Date(before.current_period_end)) / 864e5;
    assert.ok(diffDays > 27 && diffDays < 32, `extended by ${diffDays} days`);
    assert.equal(after.status, "active");
});

test("yearly renewal charges 10% less and adds a year", { skip }, async () => {
    const fx = await paidServer();
    const { order } = await billing.createServerRenewalOrder({ ownerId: fx.userId, serverId: fx.botId, interval: "yearly", ...base, idempotencyKey: key() });
    assert.equal(Number(order.amount_minor), 1080);
    await settle(order);
    const after = await sub(fx);
    assert.equal(after.billing_interval, "yearly");
    const days = (new Date(after.current_period_end) - Date.now()) / 864e5;
    assert.ok(days > 370 && days < 380, `period ends in ${days} days`);
});

test("renewing a stopped server restores it and clears the deletion date", { skip }, async () => {
    const fx = await paidServer({ status: "suspended", periodEnd: "CURRENT_TIMESTAMP - INTERVAL '3 days'", extra: "purge_after=CURRENT_TIMESTAMP + INTERVAL '4 days'" });
    const { order } = await billing.createServerRenewalOrder({ ownerId: fx.userId, serverId: fx.botId, interval: "monthly", ...base, idempotencyKey: key() });
    await settle(order);
    const after = await sub(fx);
    assert.equal(after.status, "active");
    assert.equal(after.purge_after, null);
    assert.ok(new Date(after.current_period_end) > new Date());
    await quota.reserveBotStart(fx.botId, fx.userId);
    await quota.releaseBotReservation(fx.botId);
});

test("renewal orders are idempotent and cannot target someone else's server", { skip }, async () => {
    const fx = await paidServer();
    const k = key();
    const a = await billing.createServerRenewalOrder({ ownerId: fx.userId, serverId: fx.botId, interval: "monthly", ...base, idempotencyKey: k });
    const b = await billing.createServerRenewalOrder({ ownerId: fx.userId, serverId: fx.botId, interval: "monthly", ...base, idempotencyKey: k });
    assert.equal(a.order.id, b.order.id);
    assert.equal(b.reused, true);
    const stranger = await createServerFixture(env.postgres);
    await assert.rejects(() => billing.createServerRenewalOrder({ ownerId: stranger.userId, serverId: fx.botId, interval: "monthly", ...base, idempotencyKey: key() }), { statusCode: 404 });
});

test("upgrade charges only the remaining part of the period and keeps the period", { skip }, async () => {
    // 30-day period, 15 days left: half of (235 - 100).
    const fx = await paidServer({ periodStart: "CURRENT_TIMESTAMP - INTERVAL '15 days'", periodEnd: "CURRENT_TIMESTAMP + INTERVAL '15 days'" });
    const before = await sub(fx);
    const { order } = await billing.createServerUpgradeOrder({ ownerId: fx.userId, serverId: fx.botId, targetProductId: PLUS, ...base, idempotencyKey: key() });
    const amount = Number(order.amount_minor);
    assert.ok(amount >= 66 && amount <= 69, `prorated amount ${amount}`);
    await settle(order);
    const after = await sub(fx);
    assert.equal(after.product_id, PLUS);
    assert.equal(Number(after.amount_minor), 235);
    assert.equal(new Date(after.current_period_end).getTime(), new Date(before.current_period_end).getTime());
    assert.deepEqual(await quota.getRuntimeResourceLimits(fx.userId, fx.botId), { cpuLimit: "1.25", memoryLimit: "1280m" });
});

test("upgrade rejects non-upgrades and servers that are not currently paid", { skip }, async () => {
    const plus = await paidServer({ product: PLUS });
    await assert.rejects(() => billing.createServerUpgradeOrder({ ownerId: plus.userId, serverId: plus.botId, targetProductId: STANDARD, ...base, idempotencyKey: key() }), { statusCode: 400 });
    const lapsed = await paidServer({ status: "suspended", periodEnd: "CURRENT_TIMESTAMP - INTERVAL '1 day'" });
    await assert.rejects(() => billing.createServerUpgradeOrder({ ownerId: lapsed.userId, serverId: lapsed.botId, targetProductId: PLUS, ...base, idempotencyKey: key() }), { statusCode: 409 });
});

test("an ended period gets 1 day of grace and the server keeps working", { skip }, async () => {
    const fx = await paidServer({ periodEnd: "CURRENT_TIMESTAMP - INTERVAL '2 hours'" });
    const summary = await lifecycle.runLifecyclePass({ backups: false });
    assert.ok(summary.graced >= 1);
    const s = await sub(fx);
    assert.equal(s.status, "grace_period");
    const hours = (new Date(s.grace_period_end) - new Date(s.current_period_end)) / 36e5;
    assert.equal(Math.round(hours), 24);
    await quota.reserveBotStart(fx.botId, fx.userId);
    await quota.releaseBotReservation(fx.botId);
});

test("after grace the server stops, cannot start, and is kept 7 days", { skip }, async () => {
    const fx = await paidServer({ status: "grace_period", periodEnd: "CURRENT_TIMESTAMP - INTERVAL '30 hours'", extra: "grace_period_end=CURRENT_TIMESTAMP - INTERVAL '6 hours'" });
    await lifecycle.runLifecyclePass({ backups: false });
    const s = await sub(fx);
    assert.equal(s.status, "suspended");
    const days = (new Date(s.purge_after) - new Date(s.grace_period_end)) / 864e5;
    assert.equal(Math.round(days), 7);
    await assert.rejects(() => quota.reserveBotStart(fx.botId, fx.userId), { code: "SERVER_SUBSCRIPTION_INACTIVE" });
    assert.equal((await q("SELECT 1 FROM bots WHERE id=$1", [fx.botId])).rowCount, 1);
});

test("a server is deleted once its 7 days are over", { skip }, async () => {
    const fx = await paidServer({ status: "suspended", periodEnd: "CURRENT_TIMESTAMP - INTERVAL '9 days'", extra: "purge_after=CURRENT_TIMESTAMP - INTERVAL '1 minute'" });
    fs.mkdirSync(require("../storage/paths").bots, { recursive: true });
    const summary = await lifecycle.runLifecyclePass({ backups: false });
    assert.ok(summary.purged >= 1);
    assert.equal((await q("SELECT 1 FROM bots WHERE id=$1", [fx.botId])).rowCount, 0);
    assert.equal((await sub(fx)).status, "expired");
});

test("a cancelled server stops at period end without grace", { skip }, async () => {
    const fx = await paidServer({ periodEnd: "CURRENT_TIMESTAMP - INTERVAL '1 hour'", extra: "cancel_at_period_end=TRUE" });
    await lifecycle.runLifecyclePass({ backups: false });
    const s = await sub(fx);
    assert.equal(s.status, "cancelled");
    assert.ok(s.purge_after);
    await assert.rejects(() => quota.reserveBotStart(fx.botId, fx.userId), { code: "SERVER_SUBSCRIPTION_INACTIVE" });
});

test("renewal reminders go out at 3 days and 1 day, once each", { skip }, async () => {
    const fx = await paidServer({ periodEnd: "CURRENT_TIMESTAMP + INTERVAL '2 days'" });
    await lifecycle.runLifecyclePass({ backups: false });
    await lifecycle.runLifecyclePass({ backups: false });
    let rows = (await q("SELECT title FROM dashboard_notifications WHERE owner_id=$1", [fx.userId])).rows;
    assert.equal(rows.length, 1);
    assert.match(rows[0].title, /3 days/);
    await q("UPDATE server_subscriptions SET current_period_end = CURRENT_TIMESTAMP + INTERVAL '10 hours' WHERE server_id=$1", [fx.botId]);
    await lifecycle.runLifecyclePass({ backups: false });
    rows = (await q("SELECT title FROM dashboard_notifications WHERE owner_id=$1", [fx.userId])).rows;
    assert.equal(rows.length, 2);
    assert.ok(rows.some(r => /tomorrow/.test(r.title)));
});

async function withBotFiles(fx, files) {
    const dir = path.join(require("../storage/paths").bots, fx.botId);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    return dir;
}

test("free servers cannot be backed up; paid servers can, newest 3 are kept", { skip }, async () => {
    const free = await createServerFixture(env.postgres);
    await withBotFiles(free, { "index.js": "1" });
    await assert.rejects(() => backups.createBackup(free.botId, free.userId), { code: "BACKUPS_PAID_ONLY" });

    const fx = await paidServer();
    await withBotFiles(fx, { "index.js": "console.log(1)" });
    for (let i = 0; i < 4; i += 1) {
        await backups.createBackup(fx.botId, fx.userId, "manual");
        await new Promise(r => setTimeout(r, 15));
    }
    const list = await backups.listBackups(fx.botId, fx.userId);
    assert.equal(list.backups.length, 3);
    assert.equal(fs.readdirSync(backups.store.dir(fx.botId)).length, 3);
});

test("restore needs a stopped server, brings back old files and removes nothing else", { skip }, async () => {
    const fx = await paidServer();
    const dir = await withBotFiles(fx, { "index.js": "original" });
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.writeFileSync(path.join(dir, "node_modules", "dep.js"), "dep");
    const backup = await backups.createBackup(fx.botId, fx.userId);
    fs.writeFileSync(path.join(dir, "index.js"), "changed");

    await q("UPDATE bots SET status='running' WHERE id=$1", [fx.botId]);
    await assert.rejects(() => backups.restoreBackup(fx.botId, fx.userId, backup.id), { code: "SERVER_RUNNING" });
    await q("UPDATE bots SET status='stopped' WHERE id=$1", [fx.botId]);

    await backups.restoreBackup(fx.botId, fx.userId, backup.id);
    assert.equal(fs.readFileSync(path.join(dir, "index.js"), "utf8"), "original");
    assert.equal(fs.readFileSync(path.join(dir, "node_modules", "dep.js"), "utf8"), "dep", "dependencies stay");
    assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter(n => n.startsWith(fx.botId) && n !== fx.botId), []);
});

test("backups are private to their owner and can be deleted", { skip }, async () => {
    const fx = await paidServer();
    await withBotFiles(fx, { "index.js": "x" });
    const backup = await backups.createBackup(fx.botId, fx.userId);
    const stranger = await createServerFixture(env.postgres);
    await assert.rejects(() => backups.getBackupFile(fx.botId, stranger.userId, backup.id), { statusCode: 404 });
    await backups.deleteBackup(fx.botId, fx.userId, backup.id);
    assert.equal((await backups.listBackups(fx.botId, fx.userId)).backups.length, 0);
});

test("automatic backups run once a day for paid servers only", { skip }, async () => {
    const fx = await paidServer();
    await withBotFiles(fx, { "index.js": "x" });
    const free = await createServerFixture(env.postgres);
    await withBotFiles(free, { "index.js": "x" });
    await backups.runAutomaticBackups({ limit: 100 });
    await backups.runAutomaticBackups({ limit: 100 });
    const rows = (await q("SELECT kind FROM server_backups WHERE server_id=$1", [fx.botId])).rows;
    assert.deepEqual(rows.map(r => r.kind), ["automatic"]);
    assert.equal((await q("SELECT 1 FROM server_backups WHERE server_id=$1", [free.botId])).rowCount, 0);
});

test("a backup with paths that escape the folder is refused", { skip }, async () => {
    const fx = await paidServer();
    await withBotFiles(fx, { "index.js": "x" });
    const backup = await backups.createBackup(fx.botId, fx.userId);
    const { filePath } = await backups.getBackupFile(fx.botId, fx.userId, backup.id);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evil-"));
    fs.writeFileSync(path.join(tmp, "evil.txt"), "x");
    require("node:child_process").execFileSync("tar", ["-czf", filePath, "-C", tmp, "--transform", "s,evil.txt,../evil.txt,", "evil.txt"]);
    await q("UPDATE bots SET status='stopped' WHERE id=$1", [fx.botId]);
    await assert.rejects(() => backups.restoreBackup(fx.botId, fx.userId, backup.id), { code: "UNSAFE_BACKUP" });
    fs.rmSync(tmp, { recursive: true, force: true });
});
