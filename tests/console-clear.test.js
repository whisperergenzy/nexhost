const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/git-deploy-harness");

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";

let env;
let controller;
let manager;
let appOutput;

test.before(async () => {
    if (!h.enabled) return;
    env = await h.setupEnvironment();
    manager = require("../server/services/process-manager");
    // The runtime itself (docker / local files) is not under test: stand in for it.
    manager.getBotLogs = async () => appOutput;
    manager.clearBotLogs = async () => { appOutput = ""; return { cleared: true }; };
    controller = require("../server/controllers/process.controller");
});
test.after(async () => { if (env) await env.teardown(); });

function call(handler, req) {
    return new Promise(resolve => {
        const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { resolve({ status: this.statusCode, body }); } };
        handler(req, res);
    });
}

async function seedEvents(botId, userId) {
    const job = require("node:crypto").randomUUID();
    await env.postgres.query(
        "INSERT INTO server_provisioning_jobs (id, server_id, owner_id, status) VALUES ($1, $2, $3, 'completed')",
        [job, botId, userId]
    );
    const rows = [
        [job, "install", "Installing dependencies (tied to a provisioning job)"],
        [job, "ready", "Server is ready (tied to a provisioning job)"],
        [null, "lifecycle", "Server started"]
    ];
    for (const [jobId, phase, message] of rows) {
        await env.postgres.query(
            "INSERT INTO server_installation_events (server_id, job_id, phase, message) VALUES ($1, $2, $3, $4)", [botId, jobId, phase, message]
        );
    }
}

test("Clear removes every console line, including install events, and keeps them cleared", { skip }, async () => {
    const { botId, userId } = await h.createServerFixture(env.postgres);
    appOutput = "app says hello\napp says more";
    await seedEvents(botId, userId);
    const req = { params: { id: botId }, user: { id: userId } };

    const before = (await call(controller.logs, req)).body.logs;
    assert.match(before, /Installing dependencies/);
    assert.match(before, /Server started/);
    assert.match(before, /app says hello/);

    assert.equal((await call(controller.clearLogs, req)).body.success, true);
    for (let i = 0; i < 3; i++) {
        const after = (await call(controller.logs, req)).body.logs;
        assert.doesNotMatch(after, /Installing dependencies|Server is ready|Server started|app says|Console cleared/, "old lines came back: " + after);
    }

    // New activity after the clear shows up; the old lines still do not.
    await env.postgres.query("INSERT INTO server_installation_events (server_id, phase, message) VALUES ($1, 'lifecycle', 'Server restarted')", [botId]);
    appOutput = "fresh output";
    const later = (await call(controller.logs, req)).body.logs;
    assert.match(later, /Server restarted/);
    assert.match(later, /fresh output/);
    assert.doesNotMatch(later, /Installing dependencies|Server started/);

    // Clearing twice keeps working and never lists the marker.
    await call(controller.clearLogs, req);
    const again = (await call(controller.logs, req)).body.logs;
    assert.doesNotMatch(again, /Server restarted|fresh output|Console cleared/);
});

test("Clear only affects the owner's own server", { skip }, async () => {
    const a = await h.createServerFixture(env.postgres);
    const b = await h.createServerFixture(env.postgres);
    appOutput = "";
    await seedEvents(a.botId, a.userId);
    await call(controller.clearLogs, { params: { id: a.botId }, user: { id: b.userId } });
    const stillThere = (await call(controller.logs, { params: { id: a.botId }, user: { id: a.userId } })).body.logs;
    assert.match(stillThere, /Server started/);
});
