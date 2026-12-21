const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const h = require("./helpers/git-deploy-harness");

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";

let env;
let gitDeploy;
let server;
let baseUrl;

test.before(async () => {
    if (!h.enabled) return;
    env = await h.setupEnvironment();
    gitDeploy = require("../server/services/git-deploy.service");
    const app = require("../server/app");
    await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (env) await env.teardown();
});

async function scenario(options = {}) {
    const github = h.createFakeGitHub();
    const runtime = h.createFakeRuntime();
    const fixture = await h.createServerFixture(env.postgres);
    const restore = gitDeploy.setDependencies({ github: github.api, runtime });
    const shas = [1, 2, 3].map(n => github.addCommit("main", `v${n}`, { "index.js": `v${n}`, "version.txt": String(n) }));
    let secret = null;
    if (options.autoDeploy !== false) {
        const saved = await gitDeploy.updateSettings(fixture.botId, fixture.userId, { autoDeploy: true });
        secret = saved.webhookSecret;
    }
    return { github, runtime, restore, shas, secret, ...fixture };
}

function pushPayload(s, overrides = {}) {
    return {
        ref: "refs/heads/main",
        after: s.shas[1],
        deleted: false,
        repository: { full_name: "Acme/Widgets" },
        ...overrides
    };
}

async function post(s, payload, { secret = s.secret, event = "push", delivery = crypto.randomUUID(), sign = true, raw, contentType = "application/json", botId = s.botId } = {}) {
    const body = raw ?? JSON.stringify(payload);
    const headers = { "content-type": contentType, "x-github-event": event, "x-github-delivery": delivery };
    if (sign) headers["x-hub-signature-256"] = "sha256=" + crypto.createHmac("sha256", secret || "none").update(body).digest("hex");
    const response = await fetch(`${baseUrl}/api/webhooks/git/${botId}`, { method: "POST", headers, body });
    return { status: response.status, body: await response.json().catch(() => ({})), delivery };
}

async function waitFor(predicate, label) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`Timed out waiting for ${label}`);
}

const deployments = botId => env.postgres.query(
    `SELECT d.status, d.trigger_type, d.initiated_by_label, gs.commit_sha
     FROM deployments d JOIN deployment_git_sources gs ON gs.deployment_id = d.id
     WHERE d.bot_id = $1 ORDER BY d.version`, [botId]);

test("a correctly signed push to the configured branch deploys that exact commit", { skip }, async () => {
    const s = await scenario();
    try {
        const response = await post(s, pushPayload(s));
        assert.equal(response.status, 202);
        await waitFor(async () => (await deployments(s.botId)).rows[0]?.status === "succeeded", "webhook deployment");
        const rows = (await deployments(s.botId)).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].commit_sha, s.shas[1], "deploys the pushed commit, not the branch tip");
        assert.equal(rows[0].trigger_type, "webhook");
        assert.equal(rows[0].initiated_by_label, "GitHub push");
        assert.equal(fs.readFileSync(path.join(env.storageDir, "bots", s.botId, "version.txt"), "utf8"), "2");
    } finally { s.restore(); }
});

test("unverified webhook requests are rejected and deploy nothing", { skip }, async () => {
    const s = await scenario();
    try {
        const payload = pushPayload(s);
        assert.equal((await post(s, payload, { sign: false })).status, 401);
        assert.equal((await post(s, payload, { secret: "wrong-secret" })).status, 401);
        assert.equal((await post(s, payload, { secret: crypto.randomBytes(32).toString("hex") })).status, 401);

        // Signed for one body, delivered with another.
        const original = JSON.stringify(payload);
        const tampered = JSON.stringify({ ...payload, after: s.shas[2] });
        const headers = {
            "content-type": "application/json", "x-github-event": "push", "x-github-delivery": crypto.randomUUID(),
            "x-hub-signature-256": "sha256=" + crypto.createHmac("sha256", s.secret).update(original).digest("hex")
        };
        const tamperedResponse = await fetch(`${baseUrl}/api/webhooks/git/${s.botId}`, { method: "POST", headers, body: tampered });
        assert.equal(tamperedResponse.status, 401);

        const noJson = await post(s, payload, { contentType: "text/plain" });
        assert.equal(noJson.status, 415);

        assert.equal((await deployments(s.botId)).rowCount, 0);
        const logged = await env.postgres.query("SELECT 1 FROM git_webhook_deliveries WHERE bot_id = $1", [s.botId]);
        assert.equal(logged.rowCount, 0, "unverified requests are not even recorded");
    } finally { s.restore(); }
});

test("webhooks for unknown or unconfigured servers look identical (404)", { skip }, async () => {
    const s = await scenario({ autoDeploy: false });
    try {
        assert.equal((await post(s, pushPayload(s), { secret: "x" })).status, 404);
        assert.equal((await post(s, pushPayload(s), { botId: crypto.randomUUID() })).status, 404);
        assert.equal((await post(s, pushPayload(s), { botId: "not-a-uuid" })).status, 404);
    } finally { s.restore(); }
});

test("pushes that should not deploy are acknowledged but ignored", { skip }, async () => {
    const s = await scenario();
    try {
        const cases = [
            ["other branch", pushPayload(s, { ref: "refs/heads/dev" })],
            ["tag", pushPayload(s, { ref: "refs/tags/v1" })],
            ["other repository", pushPayload(s, { repository: { full_name: "evil/widgets" } })],
            ["deleted branch", pushPayload(s, { deleted: true })],
            ["null commit", pushPayload(s, { after: "0".repeat(40) })],
            ["malformed commit", pushPayload(s, { after: "not-a-sha" })]
        ];
        for (const [label, payload] of cases) {
            const response = await post(s, payload);
            assert.equal(response.status, 202, label);
        }
        assert.equal((await post(s, {}, { event: "issues" })).status, 202);
        assert.equal((await deployments(s.botId)).rowCount, 0);
    } finally { s.restore(); }
});

test("ping is answered after verification", { skip }, async () => {
    const s = await scenario();
    try {
        const ok = await post(s, { zen: "Keep it logically awesome." }, { event: "ping" });
        assert.equal(ok.status, 200);
        assert.equal(ok.body.message, "pong");
        assert.equal((await post(s, { zen: "x" }, { event: "ping", sign: false })).status, 401);
    } finally { s.restore(); }
});

test("disabling deploy-on-push stops webhook deployments", { skip }, async () => {
    const s = await scenario();
    try {
        await gitDeploy.updateSettings(s.botId, s.userId, { autoDeploy: false });
        const response = await post(s, pushPayload(s));
        assert.equal(response.status, 202);
        assert.match(response.body.message, /disabled/);
        assert.equal((await deployments(s.botId)).rowCount, 0);

        const reEnabled = await gitDeploy.updateSettings(s.botId, s.userId, { autoDeploy: true });
        assert.equal(reEnabled.webhookSecret, null, "the existing secret keeps working; none is re-issued");
        assert.equal((await post(s, pushPayload(s))).status, 202);
    } finally { s.restore(); }
});

test("duplicate deliveries and already-deployed commits never deploy twice", { skip }, async () => {
    const s = await scenario();
    try {
        const first = await post(s, pushPayload(s));
        assert.equal(first.status, 202);
        const redelivery = await post(s, pushPayload(s), { delivery: first.delivery });
        assert.equal(redelivery.status, 200);
        assert.equal(redelivery.body.duplicate, true);

        await waitFor(async () => (await deployments(s.botId)).rows[0]?.status === "succeeded", "first deployment");
        const sameCommitNewDelivery = await post(s, pushPayload(s));
        assert.equal(sameCommitNewDelivery.status, 200);
        assert.match(sameCommitNewDelivery.body.message, /already deployed/);
        assert.equal((await deployments(s.botId)).rowCount, 1);
    } finally { s.restore(); }
});

test("a push during a running deployment is queued and deployed afterwards", { skip }, async () => {
    const s = await scenario();
    try {
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const original = s.github.api.downloadGitHubCommit;
        let first = true;
        s.github.api.downloadGitHubCommit = async (...args) => {
            if (first) { first = false; await gate; }
            return original(...args);
        };

        assert.equal((await post(s, pushPayload(s, { after: s.shas[0] }))).status, 202);
        await waitFor(async () => (await deployments(s.botId)).rowCount === 1, "first deployment record");

        const sameCommit = await post(s, pushPayload(s, { after: s.shas[0] }));
        assert.match(sameCommit.body.message, /already being deployed/);

        const queued = await post(s, pushPayload(s, { after: s.shas[2] }));
        assert.equal(queued.status, 202);
        assert.match(queued.body.message, /next/);

        release();
        await waitFor(async () => {
            const rows = (await deployments(s.botId)).rows;
            return rows.length === 2 && rows.every(row => row.status === "succeeded");
        }, "queued deployment");
        assert.deepEqual((await deployments(s.botId)).rows.map(row => row.commit_sha), [s.shas[0], s.shas[2]]);
    } finally { s.restore(); }
});

test("the webhook secret is encrypted at rest and can be regenerated", { skip }, async () => {
    const s = await scenario();
    try {
        const stored = await env.postgres.query("SELECT webhook_secret_ciphertext FROM server_git_settings WHERE bot_id = $1", [s.botId]);
        assert.ok(!stored.rows[0].webhook_secret_ciphertext.includes(s.secret));

        const regenerated = await gitDeploy.regenerateWebhookSecret(s.botId, s.userId);
        assert.notEqual(regenerated.webhookSecret, s.secret);
        assert.equal((await post(s, pushPayload(s))).status, 401, "the old secret stops working");
        assert.equal((await post(s, pushPayload(s), { secret: regenerated.webhookSecret })).status, 202);
    } finally { s.restore(); }
});

// ---- HTTP authentication and authorization --------------------------------

async function session(userId) {
    const token = crypto.randomBytes(32).toString("hex");
    await env.postgres.query(
        "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)",
        [crypto.randomUUID(), userId, crypto.createHash("sha256").update(token).digest("hex"), new Date(Date.now() + 3600e3).toISOString()]
    );
    return token;
}

function call(method, url, token, body) {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetch(`${baseUrl}${url}`, { method, headers, body: body && method !== "GET" ? JSON.stringify(body) : undefined })
        .then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }));
}

test("every Git deployment endpoint requires authentication", { skip }, async () => {
    const s = await scenario();
    try {
        const id = s.botId;
        const routes = [
            ["GET", `/api/bots/${id}/git`], ["PUT", `/api/bots/${id}/git/settings`],
            ["POST", `/api/bots/${id}/git/webhook-secret`], ["GET", `/api/bots/${id}/git/commits`],
            ["GET", `/api/bots/${id}/git/deployments`], ["GET", `/api/bots/${id}/git/deployments/${crypto.randomUUID()}`],
            ["POST", `/api/bots/${id}/git/deploy`], ["POST", `/api/bots/${id}/git/rollback`]
        ];
        for (const [method, url] of routes) {
            assert.equal((await call(method, url, null, {})).status, 401, `${method} ${url}`);
            assert.equal((await call(method, url, "invalid-token", {})).status, 401, `${method} ${url} bad token`);
        }
    } finally { s.restore(); }
});

test("users cannot access another user's Git deployments over HTTP", { skip }, async () => {
    const owner = await scenario();
    const intruder = await h.createServerFixture(env.postgres);
    try {
        const ownerToken = await session(owner.userId);
        const intruderToken = await session(intruder.userId);
        const id = owner.botId;

        const own = await call("GET", `/api/bots/${id}/git`, ownerToken);
        assert.equal(own.status, 200);
        assert.equal(own.body.git.repository.fullName, "acme/widgets");
        assert.equal(own.body.git.provider, "github");

        const attempts = [
            ["GET", `/api/bots/${id}/git`], ["PUT", `/api/bots/${id}/git/settings`, { autoDeploy: true }],
            ["POST", `/api/bots/${id}/git/webhook-secret`], ["GET", `/api/bots/${id}/git/commits`],
            ["GET", `/api/bots/${id}/git/deployments`],
            ["POST", `/api/bots/${id}/git/deploy`, { commitSha: owner.shas[0] }], ["POST", `/api/bots/${id}/git/rollback`]
        ];
        for (const [method, url, body] of attempts) {
            const response = await call(method, url, intruderToken, body || {});
            assert.equal(response.status, 404, `${method} ${url}`);
        }
        assert.equal((await deployments(id)).rowCount, 0);
    } finally { owner.restore(); }
});

test("the HTTP API deploys a chosen commit, lists history and rolls back", { skip }, async () => {
    const s = await scenario({ autoDeploy: false });
    try {
        const token = await session(s.userId);
        const id = s.botId;

        const commits = await call("GET", `/api/bots/${id}/git/commits`, token);
        assert.equal(commits.status, 200);
        assert.equal(commits.body.commits.length, 3);
        assert.deepEqual(Object.keys(commits.body.commits[0]).sort(),
            ["author", "authorLogin", "date", "isDeployed", "message", "sha", "shortSha"].sort().filter(k => k in commits.body.commits[0]));

        const bad = await call("POST", `/api/bots/${id}/git/deploy`, token, { commitSha: "nothex!" });
        assert.equal(bad.status, 400);
        const notNumber = await call("POST", `/api/bots/${id}/git/deploy`, token, { commitSha: 12345 });
        assert.equal(notNumber.status, 400);

        for (const sha of [s.shas[0], s.shas[1]]) {
            const started = await call("POST", `/api/bots/${id}/git/deploy`, token, { commitSha: sha });
            assert.equal(started.status, 202);
            assert.equal(started.body.deployment.commitSha, sha);
            await waitFor(async () => {
                const status = await call("GET", `/api/bots/${id}/git/deployments/${started.body.deployment.id}`, token);
                return status.body.deployment.status === "succeeded";
            }, "HTTP deployment");
        }

        const rolled = await call("POST", `/api/bots/${id}/git/rollback`, token);
        assert.equal(rolled.status, 202);
        assert.equal(rolled.body.deployment.commitSha, s.shas[0]);
        await waitFor(async () => (await call("GET", `/api/bots/${id}/git/deployments`, token))
            .body.deployments[0].status === "succeeded", "rollback");

        const history = await call("GET", `/api/bots/${id}/git/deployments`, token);
        assert.equal(history.body.deployments.length, 3);
        assert.equal(history.body.deployments[0].trigger, "rollback");
        assert.equal(history.body.deployments[0].isCurrent, true);

        const settings = await call("PUT", `/api/bots/${id}/git/settings`, token, { folder: "../x" });
        assert.equal(settings.status, 400);
        assert.equal(settings.body.code, "GIT_VALIDATION");
    } finally { s.restore(); }
});
