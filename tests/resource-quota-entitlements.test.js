const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveEntitlementLimits } = require("../server/services/resource-quota.service");

const fallback = {
    botsPerAccount: 5,
    runningPerAccount: 3,
    runningPlatform: 100
};

test("accounts without an active subscription retain local development quotas", () => {
    assert.deepEqual(resolveEntitlementLimits(null, fallback), {
        ...fallback,
        botsPerAccount: 2,
        runningPerAccount: 1,
        planId: null,
        planName: "Free",
        cpuLimit: 0.25,
        memoryLimitMb: 256,
        storageLimitBytes: 1073741824
    });
});

test("active subscription limits replace account defaults but preserve platform capacity", () => {
    assert.deepEqual(resolveEntitlementLimits({
        plan_id: "starter",
        plan_name: "Starter",
        server_limit: 4,
        running_server_limit: 2,
        storage_limit_bytes: 10737418240,
        features: { provisioning_enabled: true }
    }, fallback), {
        botsPerAccount: 4,
        runningPerAccount: 2,
        runningPlatform: 100,
        planId: "starter",
        planName: "Starter",
        provisioningEnabled: true,
        cpuLimit: null,
        memoryLimitMb: null,
        storageLimitBytes: 10737418240
    });
});

test("plans explicitly marked as not provisionable remain blocked", () => {
    const limits = resolveEntitlementLimits({
        plan_id: "free-testing",
        plan_name: "Free Testing",
        server_limit: 1,
        running_server_limit: 1,
        features: { testing: true, provisioning_enabled: false }
    }, fallback);

    assert.equal(limits.botsPerAccount, 1);
    assert.equal(limits.runningPerAccount, 1);
    assert.equal(limits.provisioningEnabled, false);
});

test("plans without an explicit provisioning flag remain compatible with paid plans", () => {
    const limits = resolveEntitlementLimits({
        plan_id: "paid",
        plan_name: "Paid",
        server_limit: 10,
        running_server_limit: 5,
        features: {}
    }, fallback);

    assert.equal(limits.provisioningEnabled, true);
});

test("accounts with billing history but no current subscription receive no fallback quota", () => {
    const limits = resolveEntitlementLimits({
        subscription_inactive: true,
        plan_id: "starter"
    }, fallback);

    assert.equal(limits.botsPerAccount, 0);
    assert.equal(limits.runningPerAccount, 0);
    assert.equal(limits.provisioningEnabled, false);
    assert.equal(limits.subscriptionInactive, true);
});
