const test = require("node:test");
const assert = require("node:assert/strict");
const { getLimits, resolveEntitlementLimits } = require("../server/services/resource-quota.service");

const ENV_KEYS = [
    "NEXHOST_MAX_BOTS_PER_ACCOUNT",
    "NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT",
    "NEXHOST_MAX_RUNNING_BOTS_PLATFORM"
];

function withLimits(values, callback) {
    const previous = new Map(
        ENV_KEYS.map(key => [key, process.env[key]])
    );

    try {
        for (const key of ENV_KEYS) {
            if (Object.hasOwn(values, key)) {
                process.env[key] = String(values[key]);
            } else {
                delete process.env[key];
            }
        }

        callback();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test("quota defaults preserve the platform's configured limits", () => {
    withLimits({}, () => {
        assert.deepEqual(getLimits(), {
            botsPerAccount: 2,
            runningPerAccount: 2,
            runningPlatform: 100
        });
    });
});

test("quota limits accept valid positive integers", () => {
    withLimits({
        NEXHOST_MAX_BOTS_PER_ACCOUNT: 8,
        NEXHOST_MAX_RUNNING_BOTS_PER_ACCOUNT: 4,
        NEXHOST_MAX_RUNNING_BOTS_PLATFORM: 120
    }, () => {
        assert.deepEqual(getLimits(), {
            botsPerAccount: 8,
            runningPerAccount: 4,
            runningPlatform: 120
        });
    });
});

test("quota limits reject zero, fractional, and excessively large values", () => {
    for (const value of ["0", "1.5", "1000001", "not-a-number"]) {
        withLimits({
            NEXHOST_MAX_BOTS_PER_ACCOUNT: value
        }, () => {
            assert.throws(
                () => getLimits(),
                /NEXHOST_MAX_BOTS_PER_ACCOUNT must be a positive integer/
            );
        });
    }
});

test("accounts without a subscription get two servers, one running at a time, 1 GB storage", () => {
    const limits = resolveEntitlementLimits(null, { botsPerAccount: 5, runningPerAccount: 3, runningPlatform: 100 });
    assert.equal(limits.botsPerAccount, 2);
    assert.equal(limits.runningPerAccount, 1);
    assert.equal(limits.cpuLimit, 0.25);
    assert.equal(limits.memoryLimitMb, 256);
    assert.equal(limits.storageLimitBytes, 1073741824);
});

test("plan entitlements expose CPU and memory caps", () => {
    const limits = resolveEntitlementLimits({
        plan_id: "free-testing",
        plan_name: "Free Testing",
        server_limit: 2,
        running_server_limit: 2,
        storage_limit_bytes: "536870912",
        features: { provisioning_enabled: true, cpu_limit: 0.5, memory_limit_mb: 512 }
    }, { botsPerAccount: 5, runningPerAccount: 3, runningPlatform: 100 });
    assert.equal(limits.provisioningEnabled, true);
    assert.equal(limits.cpuLimit, 0.5);
    assert.equal(limits.memoryLimitMb, 512);
    assert.equal(limits.storageLimitBytes, 536870912);
});
