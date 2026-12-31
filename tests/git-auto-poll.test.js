const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/git-deploy-harness");

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";

let env;
let gitDeploy;

test.before(async () => {
    if (!h.enabled) return;
    env = await h.setupEnvironment();
    gitDeploy = require("../server/services/git-deploy.service");
});
test.after(async () => {
    if (env) await env.teardown();
});

async function scenario({ autoDeploy = true } = {}) {
    const github = h.createFakeGitHub();
    const runtime = h.createFakeRuntime();
    const fixture = await h.createServerFixture(env.postgres);
    const restore = gitDeploy.setDependencies({ github: github.api, runtime });
    const shas = [1, 2, 3].map(n => github.addCommit("main", `v${n}`, { "index.js": `v${n}`, "version.txt": String(n) }));
    if (autoDeploy) await gitDeploy.updateSettings(fixture.botId, fixture.userId, { autoDeploy: true });
    return { github, restore, shas, ...fixture };
}

const deployments = botId => env.postgres.query(
    `SELECT d.status, d.trigger_type, gs.commit_sha
     FROM deployments d JOIN deployment_git_sources gs ON gs.deployment_id = d.id
     WHERE d.bot_id = $1 ORDER BY d.version`, [botId]);

async function waitForStatus(botId, status) {
    for (let attempt = 0; attempt < 100; attempt++) {
        const rows = (await deployments(botId)).rows;
        if (rows.some(r => r.status === status)) return rows;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`Timed out waiting for a ${status} deployment`);
}

test("a new commit on the branch is deployed without a webhook", { skip }, async () => {
    const s = await scenario();
    try {
        await gitDeploy.pollAutoDeployments();
        const rows = await waitForStatus(s.botId, "succeeded");
        assert.equal(rows.length, 1);
        assert.equal(rows[0].commit_sha, s.shas[2]);
        assert.equal(rows[0].trigger_type, "webhook");
    } finally {
        s.restore();
    }
});

test("the same commit is not deployed twice", { skip }, async () => {
    const s = await scenario();
    try {
        await gitDeploy.pollAutoDeployments();
        await waitForStatus(s.botId, "succeeded");
        await gitDeploy.pollAutoDeployments();
        await gitDeploy.pollAutoDeployments();
        assert.equal((await deployments(s.botId)).rowCount, 1);
    } finally {
        s.restore();
    }
});

test("servers with auto-deploy off are never checked for new commits", { skip }, async () => {
    const s = await scenario({ autoDeploy: false });
    try {
        await gitDeploy.pollAutoDeployments();
        assert.equal((await deployments(s.botId)).rowCount, 0);
    } finally {
        s.restore();
    }
});
