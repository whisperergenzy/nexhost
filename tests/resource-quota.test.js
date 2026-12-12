const test = require("node:test");
const assert = require("node:assert/strict");
const { getLimits } = require("../server/services/resource-quota.service");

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
