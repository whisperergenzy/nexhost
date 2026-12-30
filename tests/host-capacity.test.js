const test = require("node:test");
const assert = require("node:assert/strict");
const { getSnapshot } = require("../server/services/host-capacity.service");

test("host capacity snapshot reports bounded CPU, memory and disk metrics", async () => {
    const snapshot = await getSnapshot();
    assert.equal(typeof snapshot.acceptingNewStarts, "boolean");
    assert.ok(snapshot.cpu.effectiveCores > 0);
    assert.ok(snapshot.cpu.estimatedLoadPercent >= 0);
    assert.ok(snapshot.cpu.estimatedLoadPercent <= 100);
    assert.ok(snapshot.memory.totalMb > 0);
    assert.ok(snapshot.memory.availableMb >= 0);
    assert.ok(snapshot.memory.usedPercent >= 0);
    assert.ok(snapshot.memory.usedPercent <= 100);
    if (snapshot.disk) {
        assert.ok(snapshot.disk.totalBytes >= 0);
        assert.ok(snapshot.disk.availableBytes >= 0);
        assert.ok(snapshot.disk.usedPercent >= 0);
        assert.ok(snapshot.disk.usedPercent <= 100);
    }
});
