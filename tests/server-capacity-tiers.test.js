const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/git-deploy-harness");

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";
let env;
test.before(async () => { if (h.enabled) env = await h.setupEnvironment(); });
test.after(async () => { if (env) await env.teardown(); });

test("migrated server products follow the 1/2, 2/4 and 4/8 GB shape with prices unchanged", { skip }, async () => {
    const { rows } = await env.postgres.query(
        "SELECT id, cpu_cores, memory_mb, included_storage_bytes, base_amount_minor FROM server_products WHERE id LIKE 'premium-server-%' ORDER BY sort_order"
    );
    assert.deepEqual(
        rows.map(r => [r.id, Number(r.cpu_cores), r.memory_mb, Number(r.included_storage_bytes) / 1024 ** 3, Number(r.base_amount_minor)]),
        [["premium-server-starter", 1, 2048, 10, 100], ["premium-server-level-2", 2, 4096, 20, 200], ["premium-server-level-3", 4, 8192, 40, 400]]
    );
});

test("plan catalogue and free plan carry the new capacities", { skip }, async () => {
    const free = (await env.postgres.query("SELECT running_server_limit, storage_limit_bytes FROM payment_plans WHERE id = 'free-testing'")).rows[0];
    assert.equal(free.running_server_limit, 1);
    assert.equal(Number(free.storage_limit_bytes), 1073741824);
    const plans = (await env.postgres.query("SELECT id, features FROM payment_plans WHERE id LIKE 'premium-%' ORDER BY sort_order")).rows;
    assert.deepEqual(plans.map(p => [p.id, p.features.cpu_limit, p.features.memory_limit_mb]),
        [["premium-starter", 1, 2048], ["premium-growth", 2, 4096], ["premium-professional", 4, 8192]]);
});
