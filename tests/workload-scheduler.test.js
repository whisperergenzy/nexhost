const test = require("node:test");
const assert = require("node:assert/strict");
const scheduler = require("../server/services/workload-scheduler.service");

test("a task that waits too long for a free worker is dropped with a clear error", async () => {
    let releaseFirst;
    const first = scheduler.run("build", () => new Promise(resolve => { releaseFirst = resolve; }));
    await assert.rejects(
        scheduler.run("build", () => "never runs", { maxWaitMs: 30 }),
        error => error.code === "WORKLOAD_WAIT_TIMEOUT"
    );
    releaseFirst();
    await first;
    assert.equal(scheduler.getStats().build.waiting, 0);
});

test("a task that gets a worker in time runs normally", async () => {
    const result = await scheduler.run("build", () => "done", { maxWaitMs: 1000 });
    assert.equal(result, "done");
});
