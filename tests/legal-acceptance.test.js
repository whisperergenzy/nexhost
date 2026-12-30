const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/git-deploy-harness");

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";
let env, server, baseUrl;

test.before(async () => {
    if (!h.enabled) return;
    env = await h.setupEnvironment();
    const app = require("../server/app");
    await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (env) await env.teardown();
});

const post = body => fetch(`${baseUrl}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
});

test("legal pages are public and contain the agreed rules", { skip }, async () => {
    const expectations = {
        "/terms": [/Terms of Service/, /1 day/, /7 days/, /not refunded/, /0\.25 vCPU/],
        "/privacy": [/Privacy Policy/, /do not sell/i],
        "/acceptable-use": [/24 hours/, /immediately/i, /mining/i]
    };
    for (const [route, patterns] of Object.entries(expectations)) {
        const response = await fetch(baseUrl + route);
        assert.equal(response.status, 200, route);
        assert.match(response.headers.get("content-type"), /text\/html/);
        const html = await response.text();
        for (const pattern of patterns) assert.match(html, pattern, `${route} ${pattern}`);
        assert.doesNotMatch(html, /<script>/, "inline scripts are blocked by the CSP");
    }
});

test("an account cannot be created without accepting the terms", { skip }, async () => {
    for (const extra of [{}, { acceptTerms: false }, { acceptTerms: "true" }]) {
        const response = await post({ email: "noterms@example.test", username: "noterms", password: "a-long-password-1", ...extra });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).code, "TERMS_NOT_ACCEPTED");
    }
    const rows = await env.postgres.query("SELECT 1 FROM users WHERE LOWER(email)='noterms@example.test'");
    assert.equal(rows.rowCount, 0);
});

test("accepting the terms is recorded with the version", { skip }, async () => {
    await post({ email: "agreed@example.test", username: "agreed", password: "a-long-password-1", acceptTerms: true });
    const row = (await env.postgres.query("SELECT terms_accepted_at, terms_version FROM users WHERE email='agreed@example.test'")).rows[0];
    assert.ok(row, "user created");
    assert.ok(row.terms_accepted_at);
    assert.equal(row.terms_version, "2026-12-29");
});
