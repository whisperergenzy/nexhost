const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/git-deploy-harness");

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";
let env;
test.before(async () => { if (h.enabled) env = await h.setupEnvironment(); });
test.after(async () => { if (env) await env.teardown(); });

test("paid server levels are Standard, Plus and Ultra with the agreed capacities and Cameroon prices", { skip }, async () => {
    const { rows } = await env.postgres.query(`
        SELECT p.id, p.name, p.cpu_cores, p.memory_mb, p.included_storage_bytes, p.base_amount_minor,
               (SELECT r.amount_minor FROM regional_server_prices r
                 WHERE r.product_id = p.id AND r.country_code = 'CM' AND r.currency = 'XAF' AND r.payment_method = 'mtn_momo') AS mtn,
               (SELECT r.amount_minor FROM regional_server_prices r
                 WHERE r.product_id = p.id AND r.country_code = 'CM' AND r.currency = 'XAF' AND r.payment_method = 'orange_money') AS orange
        FROM server_products p WHERE p.id LIKE 'premium-server-%' ORDER BY p.sort_order`);
    assert.deepEqual(
        rows.map(r => [r.name, Number(r.cpu_cores), r.memory_mb, Number(r.included_storage_bytes) / 1024 ** 3, Number(r.base_amount_minor), Number(r.mtn), Number(r.orange)]),
        [["Standard", 0.5, 512, 2, 100, 600, 600], ["Plus", 1.25, 1280, 5, 235, 1400, 1400], ["Ultra", 2.5, 2560, 10, 470, 2750, 2750]]
    );
});

test("free plan keeps 1 GB / one running server and per-account premium plans are withdrawn from sale", { skip }, async () => {
    const free = (await env.postgres.query("SELECT running_server_limit, storage_limit_bytes FROM payment_plans WHERE id = 'free-testing'")).rows[0];
    assert.equal(free.running_server_limit, 1);
    assert.equal(Number(free.storage_limit_bytes), 1073741824);
    const legacy = (await env.postgres.query("SELECT id FROM payment_plans WHERE id LIKE 'premium-%' AND is_active")).rows;
    assert.deepEqual(legacy, []);
});
