const test = require("node:test");
const assert = require("node:assert/strict");
const { isRuntimeExecutionUnavailable } = require("../server/controllers/process.controller");

test("disabled runtime errors are classified as unavailable, not crashes", () => {
    assert.equal(
        isRuntimeExecutionUnavailable(Object.assign(new Error("Execution disabled"), {
            code: "BOT_RUNTIME_DISABLED"
        })),
        true
    );
});

test("ordinary startup failures remain genuine failures", () => {
    assert.equal(isRuntimeExecutionUnavailable(new Error("Entry file not found")), false);
    assert.equal(isRuntimeExecutionUnavailable(Object.assign(new Error("Docker failed"), {
        code: "DOCKER_START_FAILED"
    })), false);
    assert.equal(isRuntimeExecutionUnavailable(null), false);
});
