const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const botLifecycleLock = require("../server/middleware/bot-lifecycle-lock");

const validId = "f4cdd3cf-1801-477d-8449-d1a083593872";

function makeResponse() {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.body = null;
    res.status = function (code) {
        this.statusCode = code;
        return this;
    };
    res.json = function (body) {
        this.body = body;
        return this;
    };
    return res;
}

test("rejects invalid bot IDs", () => {
    const res = makeResponse();
    let nextCalled = false;

    botLifecycleLock(
        { params: { id: "../invalid" } },
        res,
        () => { nextCalled = true; }
    );

    assert.equal(res.statusCode, 400);
    assert.equal(nextCalled, false);
});

test("blocks a second operation on the same bot", () => {
    const firstRes = makeResponse();
    const secondRes = makeResponse();
    let firstNext = false;
    let secondNext = false;

    botLifecycleLock(
        { params: { id: validId } },
        firstRes,
        () => { firstNext = true; }
    );

    botLifecycleLock(
        { params: { id: validId } },
        secondRes,
        () => { secondNext = true; }
    );

    assert.equal(firstNext, true);
    assert.equal(secondNext, false);
    assert.equal(secondRes.statusCode, 409);

    firstRes.emit("finish");
});

test("releases the lock when the response finishes", () => {
    const firstRes = makeResponse();
    const secondRes = makeResponse();

    botLifecycleLock({ params: { id: validId } }, firstRes, () => {});
    firstRes.emit("finish");

    let nextCalled = false;
    botLifecycleLock(
        { params: { id: validId } },
        secondRes,
        () => { nextCalled = true; }
    );

    assert.equal(nextCalled, true);
    secondRes.emit("finish");
});

test("releases the lock when the response closes", () => {
    const firstRes = makeResponse();
    const secondRes = makeResponse();

    botLifecycleLock({ params: { id: validId } }, firstRes, () => {});
    firstRes.emit("close");

    let nextCalled = false;
    botLifecycleLock(
        { params: { id: validId } },
        secondRes,
        () => { nextCalled = true; }
    );

    assert.equal(nextCalled, true);
    secondRes.emit("finish");
});
