const test = require("node:test");
const assert = require("node:assert/strict");

process.env.NEXHOST_BUILD_CONCURRENCY = "1";
const scheduler = require("../server/services/workload-scheduler.service");

test("build workload queue never exceeds configured concurrency", async () => {
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 5 }, () => scheduler.run("build", async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active--;
    })));
    assert.equal(peak, 1);
    assert.deepEqual(scheduler.getStats().build, {
        running: 0,
        waiting: 0,
        concurrency: 1
    });
});

test("workload scheduler rejects unknown queues", async () => {
    await assert.rejects(
        scheduler.run("unknown", async () => {}),
        /Unsupported workload queue/
    );
});
