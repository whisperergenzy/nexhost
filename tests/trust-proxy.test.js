const test = require("node:test");
const assert = require("node:assert/strict");

function loadAppWith(value) {
    const previous = process.env.NEXHOST_TRUST_PROXY;
    if (value === undefined) delete process.env.NEXHOST_TRUST_PROXY; else process.env.NEXHOST_TRUST_PROXY = value;
    delete require.cache[require.resolve("../server/app")];
    try {
        return require("../server/app");
    } finally {
        if (previous === undefined) delete process.env.NEXHOST_TRUST_PROXY; else process.env.NEXHOST_TRUST_PROXY = previous;
    }
}

test("Express trusts one proxy hop only when NEXHOST_TRUST_PROXY is exactly true", () => {
    assert.equal(loadAppWith("true").get("trust proxy"), 1);
    assert.equal(loadAppWith("false").get("trust proxy"), false);
    assert.equal(loadAppWith("yes").get("trust proxy"), false);
    assert.equal(loadAppWith(undefined).get("trust proxy"), false);
});
