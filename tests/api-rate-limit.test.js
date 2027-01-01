const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

// Mirrors the API limiter's skip and key rules with a tiny limit so the behaviour is observable.
function build(limit) {
    const app = express();
    app.use((req, res, next) => {
        const role = req.headers["x-test-role"];
        const user = req.headers["x-test-user"];
        if (user) req.limitUser = { id: user, role: role || "user" };
        next();
    });
    app.use(rateLimit({
        windowMs: 60 * 1000,
        limit,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        keyGenerator: req => req.limitUser ? "user:" + req.limitUser.id : ipKeyGenerator(req.ip),
        skip: req => req.limitUser?.role === "admin",
        message: { success: false, message: "Too many requests. Please try again later." }
    }));
    app.get("/", (req, res) => res.json({ ok: true }));
    return app;
}

async function withServer(app, fn) {
    const server = app.listen(0);
    const { port } = server.address();
    try { await fn("http://127.0.0.1:" + port); } finally { server.close(); }
}

test("admins are never limited", async () => {
    await withServer(build(2), async base => {
        for (let i = 0; i < 6; i++) {
            const res = await fetch(base + "/", { headers: { "x-test-user": "a1", "x-test-role": "admin" } });
            assert.equal(res.status, 200);
        }
    });
});

test("regular users are limited per account, not per shared address", async () => {
    await withServer(build(2), async base => {
        const statuses = [];
        for (let i = 0; i < 3; i++) {
            statuses.push((await fetch(base + "/", { headers: { "x-test-user": "u1" } })).status);
        }
        assert.deepEqual(statuses, [200, 200, 429]);
        const other = await fetch(base + "/", { headers: { "x-test-user": "u2" } });
        assert.equal(other.status, 200);
    });
});
