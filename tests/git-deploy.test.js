const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const h = require("./helpers/git-deploy-harness");

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";
const TOKEN = "ghp_SuperSecretToken1234567890abcdef";

let env;
let gitDeploy;
let botConfig;
let filesService;

test.before(async () => {
    if (!h.enabled) return;
    env = await h.setupEnvironment();
    gitDeploy = require("../server/services/git-deploy.service");
    botConfig = require("../server/services/bot-config.service");
    filesService = require("../server/services/git-deploy-files.service");
});
test.after(async () => { if (env) await env.teardown(); });

function serverDir(botId) { return path.join(env.storageDir, "bots", botId); }
function read(botId, file) { return fs.readFileSync(path.join(serverDir(botId), file), "utf8"); }
function exists(botId, file) { return fs.existsSync(path.join(serverDir(botId), file)); }

async function scenario({ running = false, entryFile = "index.js", withToken = false, settings } = {}) {
    const github = h.createFakeGitHub();
    const runtime = h.createFakeRuntime({ running });
    const token = withToken ? botConfig.encryptSecret(TOKEN) : undefined;
    const fixture = await h.createServerFixture(env.postgres, { entryFile, token });
    const restore = gitDeploy.setDependencies({ github: github.api, runtime });
    if (settings) {
        await env.postgres.query(`
            INSERT INTO server_git_settings (bot_id, folder, show_on_github, restart_after_deploy, start_if_offline)
            VALUES ($1, $2, $3, $4, $5)`,
            [fixture.botId, settings.folder || "/", Boolean(settings.showOnGitHub),
                Boolean(settings.restart), Boolean(settings.startIfOffline)]);
    }
    const deploy = async (commitSha = null) => {
        const started = await gitDeploy.deployCommit({
            botId: fixture.botId, ownerId: fixture.userId, commitSha,
            initiatedByUserId: fixture.userId, initiatedByLabel: fixture.email
        });
        await started.completion;
        return gitDeploy.getDeployment(fixture.botId, fixture.userId, started.deployment.id);
    };
    const rollback = async () => {
        const started = await gitDeploy.rollback({
            botId: fixture.botId, ownerId: fixture.userId,
            initiatedByUserId: fixture.userId, initiatedByLabel: fixture.email
        });
        await started.completion;
        return gitDeploy.getDeployment(fixture.botId, fixture.userId, started.deployment.id);
    };
    return { github, runtime, restore, deploy, rollback, ...fixture };
}

function threeVersions(github) {
    return [1, 2, 3].map(n => github.addCommit("main", `version ${n}`, { "index.js": `v${n}`, "version.txt": String(n) }));
}

test("settings are saved independently per server", { skip }, async () => {
    const a = await scenario();
    const b = await scenario();
    try {
        for (const s of [a, b]) {
            s.github.addCommit("main", "init", { "src/index.js": "x" });
            s.github.addCommit("dev", "dev init", { "src/index.js": "y" });
        }
        const saved = await gitDeploy.updateSettings(a.botId, a.userId, {
            branch: "dev", folder: "/src/", autoDeploy: true, restartAfterDeploy: true
        });
        await gitDeploy.updateSettings(b.botId, b.userId, { startIfOffline: true });

        const viewA = await gitDeploy.getOverview(a.botId, a.userId);
        const viewB = await gitDeploy.getOverview(b.botId, b.userId);
        assert.deepEqual(viewA.settings, {
            branch: "dev", folder: "src", autoDeploy: true, showOnGitHub: false,
            restartAfterDeploy: true, startIfOffline: false
        });
        assert.deepEqual(viewB.settings, {
            branch: "main", folder: "/", autoDeploy: false, showOnGitHub: false,
            restartAfterDeploy: false, startIfOffline: true
        });
        assert.match(saved.webhookSecret, /^[a-f0-9]{64}$/);
        assert.equal(viewA.webhook.secretConfigured, true);
        assert.equal(viewB.webhook.secretConfigured, false);
        assert.ok(!JSON.stringify(viewA).includes(saved.webhookSecret), "secret must not be re-exposed");

        const rows = await env.postgres.query("SELECT bot_id, folder, auto_deploy FROM server_git_settings ORDER BY bot_id");
        assert.equal(rows.rowCount >= 2, true);
    } finally { a.restore(); b.restore(); }
});

test("branch and folder are validated before anything is saved", { skip }, async () => {
    const s = await scenario();
    try {
        s.github.addCommit("main", "init", { "src/index.js": "x" });
        const reject = (input, code) => assert.rejects(
            gitDeploy.updateSettings(s.botId, s.userId, input), error => error.code === code, JSON.stringify(input));

        await reject({ branch: "does-not-exist" }, "GIT_BRANCH_NOT_FOUND");
        await reject({ branch: "bad..name" }, "GIT_VALIDATION");
        await reject({ folder: "../etc" }, "GIT_VALIDATION");
        await reject({ folder: "a/../../b" }, "GIT_VALIDATION");
        await reject({ folder: "missing" }, "GIT_FOLDER_NOT_FOUND");
        await reject({ autoDeploy: "yes" }, "GIT_VALIDATION");
        await reject({ showOnGitHub: true }, "GIT_TOKEN_REQUIRED");

        const unchanged = await gitDeploy.getOverview(s.botId, s.userId);
        assert.equal(unchanged.settings.branch, "main");
        assert.equal(unchanged.settings.folder, "/");

        await gitDeploy.updateSettings(s.botId, s.userId, { folder: "src" });
        assert.equal((await gitDeploy.getOverview(s.botId, s.userId)).settings.folder, "src");
        await gitDeploy.updateSettings(s.botId, s.userId, { folder: "/" });
        assert.equal((await gitDeploy.getOverview(s.botId, s.userId)).settings.folder, "/");
    } finally { s.restore(); }
});

test("deploys the exact selected commit, not the latest", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1, c2, c3] = threeVersions(s.github);
        const result = await s.deploy(c2);

        assert.equal(result.status, "succeeded");
        assert.equal(result.commitSha, c2);
        assert.equal(result.shortSha, c2.slice(0, 7));
        assert.equal(result.commitMessage, "version 2");
        assert.equal(read(s.botId, "version.txt"), "2");
        const downloads = s.github.calls.filter(call => call[0] === "downloadGitHubCommit").map(call => call[1]);
        assert.deepEqual(downloads, [c2]);

        const overview = await gitDeploy.getOverview(s.botId, s.userId);
        assert.equal(overview.current.commitSha, c2);

        const listing = await gitDeploy.listCommits(s.botId, s.userId);
        assert.equal(listing.currentCommitSha, c2);
        assert.deepEqual(listing.commits.filter(c => c.isDeployed).map(c => c.sha), [c2]);
        assert.ok(c1 && c3);

        const latest = await s.deploy();
        assert.equal(latest.commitSha, c3);
        assert.equal(read(s.botId, "version.txt"), "3");
    } finally { s.restore(); }
});

test("older commits can be redeployed and abbreviated SHAs resolve to the full SHA", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1, , c3] = threeVersions(s.github);
        await s.deploy(c3);
        const older = await s.deploy(c1.slice(0, 8));

        assert.equal(older.status, "succeeded");
        assert.equal(older.commitSha, c1);
        assert.equal(read(s.botId, "version.txt"), "1");
        const history = await gitDeploy.listHistory(s.botId, s.userId);
        assert.equal(history.length, 2);
        assert.deepEqual(history.map(item => item.isCurrent), [true, false]);
        assert.equal(history[0].commitSha, c1);
    } finally { s.restore(); }
});

test("a commit outside the configured branch is refused", { skip }, async () => {
    const s = await scenario();
    try {
        threeVersions(s.github);
        const foreign = s.github.addCommit("dev", "dev only", { "index.js": "dev" });
        await assert.rejects(s.deploy(foreign), error => error.code === "GIT_COMMIT_NOT_ON_BRANCH");
        await assert.rejects(s.deploy("zzzzzzz"), error => error.code === "GIT_VALIDATION");
        await assert.rejects(s.deploy("1234567"), error => error.code === "GIT_COMMIT_NOT_FOUND");
        assert.equal(exists(s.botId, "index.js"), false);
        assert.equal((await gitDeploy.listHistory(s.botId, s.userId)).length, 0);
    } finally { s.restore(); }
});

test("rollback restores the previous successful deployment from its snapshot", { skip }, async () => {
    const s = await scenario({ running: true, settings: { restart: true } });
    try {
        const [c1, c2, c3] = threeVersions(s.github);
        await s.deploy(c1);
        await s.deploy(c2);
        s.github.state.failDownload = "network down";
        const failed = await s.deploy(c3);
        assert.equal(failed.status, "failed");
        s.github.state.failDownload = null;
        await s.deploy(c3);
        assert.equal(read(s.botId, "version.txt"), "3");

        s.runtime.calls.length = 0;
        const downloadsBefore = s.github.calls.filter(call => call[0] === "downloadGitHubCommit").length;
        const rolled = await s.rollback();

        assert.equal(rolled.status, "succeeded");
        assert.equal(rolled.trigger, "rollback");
        assert.equal(rolled.commitSha, c2, "skips the failed attempt and returns to the previous success");
        assert.ok(rolled.rollbackOf);
        assert.equal(read(s.botId, "version.txt"), "2");
        assert.equal(s.github.calls.filter(call => call[0] === "downloadGitHubCommit").length, downloadsBefore,
            "rollback must use the stored snapshot, not the network");
        assert.deepEqual(s.runtime.calls, ["stop", "start"], "rollback respects restart-after-deploy");
        assert.equal((await gitDeploy.getOverview(s.botId, s.userId)).current.commitSha, c2);
    } finally { s.restore(); }
});

test("rollback needs an earlier successful deployment and a verified snapshot", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1, c2] = threeVersions(s.github);
        await assert.rejects(s.rollback(), error => error.code === "GIT_NO_ROLLBACK_TARGET");
        const first = await s.deploy(c1);
        await assert.rejects(s.rollback(), error => error.code === "GIT_NO_ROLLBACK_TARGET");
        await s.deploy(c2);

        const snapshot = path.join(env.storageDir, "snapshots", s.botId, `${first.id}.zip`);
        fs.appendFileSync(snapshot, "tamper");
        await assert.rejects(s.rollback(), error => error.code === "GIT_SNAPSHOT_CORRUPT");
        assert.equal(read(s.botId, "version.txt"), "2", "a rejected rollback must not touch files");
    } finally { s.restore(); }
});

for (const [name, running, restart, startIfOffline, action, calls] of [
    ["running + restart enabled restarts", true, true, false, "restarted", ["stop", "start"]],
    ["running + restart disabled is left alone", true, false, false, "none", []],
    ["running + only start-if-offline is left alone", true, false, true, "none", []],
    ["offline + start-if-offline starts", false, false, true, "started", ["start"]],
    ["offline + start-if-offline disabled stays offline", false, false, false, "none", []],
    ["offline + only restart enabled stays offline", false, true, false, "none", []]
]) {
    test(`runtime behaviour: ${name}`, { skip }, async () => {
        const s = await scenario({ running, settings: { restart, startIfOffline } });
        try {
            const [c1] = threeVersions(s.github);
            const result = await s.deploy(c1);
            assert.equal(result.status, "succeeded");
            assert.equal(result.restartAction, action);
            assert.deepEqual(s.runtime.calls, calls);
            assert.equal(result.warning, null);
        } finally { s.restore(); }
    });
}

test("a missing startup file is reported exactly and Startup settings are untouched", { skip }, async () => {
    const s = await scenario({ entryFile: "src/main.js", settings: { startIfOffline: true } });
    try {
        const [c1] = threeVersions(s.github);
        const result = await s.deploy(c1);

        assert.equal(result.status, "succeeded");
        assert.equal(result.warning, "Cannot find src/main.js as the selected startup file. Upload it or choose an existing file.");
        assert.equal(result.restartAction, "skipped_missing_entry");
        assert.deepEqual(s.runtime.calls, [], "must not start without the startup file");
        const bot = await env.postgres.query("SELECT entry_file, runtime FROM bots WHERE id = $1", [s.botId]);
        const server = await env.postgres.query("SELECT entry_file, runtime FROM servers WHERE id = $1", [s.botId]);
        assert.deepEqual([bot.rows[0].entry_file, bot.rows[0].runtime], ["src/main.js", "node"]);
        assert.deepEqual([server.rows[0].entry_file, server.rows[0].runtime], ["src/main.js", "node"]);
    } finally { s.restore(); }
});

test("a failing restart is a warning, not a failed deployment, and is not hidden", { skip }, async () => {
    const s = await scenario({ settings: { startIfOffline: true }, withToken: true });
    try {
        const [c1] = threeVersions(s.github);
        s.runtime.failStart = `boom ${TOKEN}`;
        const result = await s.deploy(c1);
        assert.equal(result.status, "succeeded");
        assert.equal(result.restartAction, "failed");
        assert.match(result.warning, /could not be started: boom/);
        assert.ok(!result.warning.includes(TOKEN));
        assert.equal(read(s.botId, "version.txt"), "1");
    } finally { s.restore(); }
});

test("a failed deployment keeps the last working deployment and all user files", { skip }, async () => {
    const s = await scenario({ withToken: true });
    try {
        const [c1, c2] = threeVersions(s.github);
        await s.deploy(c1);
        fs.mkdirSync(path.join(serverDir(s.botId), "data"), { recursive: true });
        fs.writeFileSync(path.join(serverDir(s.botId), "data", "app.db"), "precious");
        fs.writeFileSync(path.join(serverDir(s.botId), ".env"), "KEEP=1");

        s.github.state.failDownload = `GitHub exploded using ${TOKEN}`;
        const failed = await s.deploy(c2);

        assert.equal(failed.status, "failed");
        assert.match(failed.error, /GitHub exploded/);
        assert.ok(!failed.error.includes(TOKEN), "tokens are redacted from recorded errors");
        assert.equal(read(s.botId, "version.txt"), "1");
        assert.equal(read(s.botId, "data/app.db"), "precious");
        assert.equal(read(s.botId, ".env"), "KEEP=1");
        assert.equal((await gitDeploy.getOverview(s.botId, s.userId)).current.commitSha, c1);
        assert.equal(fs.existsSync(path.join(env.storageDir, "snapshots", s.botId, `${failed.id}.zip`)), false);

        const events = await env.postgres.query(
            "SELECT message FROM server_installation_events WHERE server_id = $1 AND phase = 'deployment' AND level = 'error'", [s.botId]);
        assert.equal(events.rowCount, 1, "errors are recorded for administrators");
        assert.ok(!events.rows[0].message.includes(TOKEN));
    } finally { s.restore(); }
});

test("archives that try to escape the server directory fail safely", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1] = threeVersions(s.github);
        await s.deploy(c1);
        const evil = s.github.addCommit("main", "evil", { "index.js": "evil" });
        s.github.commits.get(evil).extraEntries = [{ name: "../escape.txt", data: "pwned" }];

        const failed = await s.deploy(evil);
        assert.equal(failed.status, "failed");
        assert.match(failed.error, /unsafe|invalid relative path/i);
        assert.equal(read(s.botId, "index.js"), "v1");
        assert.equal(fs.existsSync(path.join(env.storageDir, "bots", "escape.txt")), false);
        assert.equal(fs.existsSync(path.join(env.storageDir, "escape.txt")), false);
    } finally { s.restore(); }
});

test("symbolic links planted in the server directory are never followed", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1] = threeVersions(s.github);
        await s.deploy(c1);
        const outside = fs.mkdtempSync(path.join(env.storageDir, "outside-"));
        fs.symlinkSync(outside, path.join(serverDir(s.botId), "lib"));
        const next = s.github.addCommit("main", "adds lib", { "lib/x.js": "x", "index.js": "v-new" });

        const failed = await s.deploy(next);
        assert.equal(failed.status, "failed");
        assert.match(failed.error, /symbolic link/);
        assert.equal(fs.readdirSync(outside).length, 0, "nothing written outside the server directory");
        assert.equal(read(s.botId, "index.js"), "v1", "validation happens before any file is replaced");
    } finally { s.restore(); }
});

test("a failure part-way through applying files is fully undone", { skip }, async () => {
    const s = await scenario();
    const realRename = fs.promises.rename;
    try {
        const dir = serverDir(s.botId);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "a.js"), "old-a");
        fs.writeFileSync(path.join(dir, "b.js"), "old-b");
        fs.writeFileSync(path.join(dir, "gone.js"), "old-gone");
        fs.writeFileSync(path.join(dir, "user.txt"), "user");

        const zip = require("./helpers/zip").buildRepoZip("repo-abc", { "a.js": "new-a", "b.js": "new-b", "c.js": "new-c" });
        const bot = { id: s.botId };
        const staged = await filesService.stageArchive(bot, zip);
        fs.promises.rename = async (from, to) => {
            if (String(to).endsWith(`${path.sep}c.js`)) throw new Error("disk full");
            return realRename(from, to);
        };
        await assert.rejects(
            filesService.applyStagedFiles(bot, staged, { previousManifest: ["gone.js", "a.js"] }), /disk full/);
        fs.promises.rename = realRename;
        await filesService.discardStaging(staged.staging);

        assert.equal(read(s.botId, "a.js"), "old-a");
        assert.equal(read(s.botId, "b.js"), "old-b");
        assert.equal(read(s.botId, "gone.js"), "old-gone");
        assert.equal(read(s.botId, "user.txt"), "user");
        assert.equal(exists(s.botId, "c.js"), false);
        assert.deepEqual(fs.readdirSync(env.storageDir + "/bots").filter(n => n.startsWith(".deploy-")), []);
    } finally { fs.promises.rename = realRename; s.restore(); }
});

test("unrelated files survive, files removed upstream are removed, and only owned files change", { skip }, async () => {
    const s = await scenario();
    try {
        const c1 = s.github.addCommit("main", "one", { "index.js": "1", "old.js": "old", "lib/a.js": "a" });
        const c2 = s.github.replaceFiles("main", "two", { "index.js": "2", "lib/a.js": "a2" });
        await s.deploy(c1);
        const dir = serverDir(s.botId);
        fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
        fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
        fs.writeFileSync(path.join(dir, "node_modules", "dep", "i.js"), "dep");
        fs.mkdirSync(path.join(dir, "uploads"));
        fs.writeFileSync(path.join(dir, "uploads", "u.png"), "png");

        await s.deploy(c2);
        assert.equal(read(s.botId, "index.js"), "2");
        assert.equal(read(s.botId, "lib/a.js"), "a2");
        assert.equal(exists(s.botId, "old.js"), false);
        assert.equal(read(s.botId, ".env"), "SECRET=1");
        assert.equal(read(s.botId, "node_modules/dep/i.js"), "dep");
        assert.equal(read(s.botId, "uploads/u.png"), "png");
    } finally { s.restore(); }
});

test("only the selected folder is deployed", { skip }, async () => {
    const s = await scenario({ settings: { folder: "src" } });
    try {
        const c1 = s.github.addCommit("main", "layout", {
            "README.md": "readme", "docs/x.md": "docs", "src/index.js": "app", "src/lib/a.js": "a"
        });
        s.github.commits.get(c1).extraEntries = [{ name: "docs-link", data: "../../x", mode: 0o120777 }];
        const result = await s.deploy(c1);

        assert.equal(result.status, "succeeded", result.error);
        assert.equal(result.folder, "src");
        assert.equal(read(s.botId, "index.js"), "app");
        assert.equal(read(s.botId, "lib/a.js"), "a");
        assert.equal(exists(s.botId, "README.md"), false);
        assert.equal(exists(s.botId, "docs"), false);
        assert.equal(exists(s.botId, "src"), false);

        await env.postgres.query("UPDATE server_git_settings SET folder = '/' WHERE bot_id = $1", [s.botId]);
        const root = await s.deploy(c1);
        assert.equal(root.status, "failed", "a symlink in the deployed tree is still rejected");
        assert.match(root.error, /Special files/);
    } finally { s.restore(); }
});

test("a folder that does not exist at the commit fails without changing files", { skip }, async () => {
    const s = await scenario({ settings: { folder: "src" } });
    try {
        const c1 = s.github.addCommit("main", "no src", { "index.js": "root" });
        const c2 = s.github.addCommit("main", "with src", { "src/index.js": "src" });
        await s.deploy(c2);
        const failed = await s.deploy(c1);
        assert.equal(failed.status, "failed");
        assert.equal(failed.error, 'The folder "src" does not exist at this commit.');
        assert.equal(read(s.botId, "index.js"), "src");
    } finally { s.restore(); }
});

test("only one deployment can run per server at a time", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1, c2] = threeVersions(s.github);
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const originalDownload = s.github.api.downloadGitHubCommit;
        s.github.api.downloadGitHubCommit = async (...args) => { await gate; return originalDownload(...args); };

        const first = await gitDeploy.deployCommit({ botId: s.botId, ownerId: s.userId, commitSha: c1, initiatedByLabel: "a" });
        await assert.rejects(
            gitDeploy.deployCommit({ botId: s.botId, ownerId: s.userId, commitSha: c2, initiatedByLabel: "b" }),
            error => error.code === "GIT_DEPLOY_BUSY" && error.status === 409);
        await assert.rejects(
            gitDeploy.rollback({ botId: s.botId, ownerId: s.userId, initiatedByLabel: "b" }),
            error => error.code === "GIT_DEPLOY_BUSY");
        assert.equal((await gitDeploy.getOverview(s.botId, s.userId)).busy, true);

        release();
        await first.completion;
        assert.equal((await gitDeploy.getOverview(s.botId, s.userId)).busy, false);
        const after = await s.deploy(c2);
        assert.equal(after.status, "succeeded");
        assert.equal((await gitDeploy.listHistory(s.botId, s.userId)).length, 2);
    } finally { s.restore(); }
});

test("the database refuses a second active deployment even without the in-process lock", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1] = threeVersions(s.github);
        await env.postgres.query(`
            INSERT INTO deployments (id, bot_id, version, status, source_type)
            VALUES ($1, $2, 1, 'installing', 'git')`, [crypto.randomUUID(), s.botId]);
        await assert.rejects(s.deploy(c1), error => error.code === "GIT_DEPLOY_BUSY");
        await env.postgres.query("UPDATE deployments SET status = 'failed' WHERE bot_id = $1", [s.botId]);
        assert.equal((await s.deploy(c1)).status, "succeeded");
    } finally { s.restore(); }
});

test("GitHub deployment status is published only when enabled and never fails a deployment", { skip }, async () => {
    const off = await scenario({ withToken: true });
    const on = await scenario({ withToken: true, settings: { showOnGitHub: true } });
    try {
        for (const s of [off, on]) threeVersions(s.github);

        const [o1] = [...off.github.commits.keys()];
        await off.deploy(o1);
        assert.equal(off.github.calls.filter(call => call[0] === "publishDeploymentStatus").length, 0);

        const [n1, n2] = [...on.github.commits.keys()];
        await on.deploy(n1);
        const published = on.github.calls.filter(call => call[0] === "publishDeploymentStatus");
        assert.deepEqual(published.map(call => call[1]), ["in_progress", "success"]);
        assert.ok(published.every(call => call[2] === n1));

        on.github.state.failDownload = "nope";
        await on.deploy(n2);
        const states = on.github.calls.filter(call => call[0] === "publishDeploymentStatus").map(call => call[1]);
        assert.equal(states.at(-1), "failure");

        on.github.state.failDownload = null;
        on.github.state.failPublish = `GitHub said no to ${TOKEN}`;
        const result = await on.deploy(n2);
        assert.equal(result.status, "succeeded");
        assert.match(result.githubStatusError, /GitHub said no/);
        assert.ok(!result.githubStatusError.includes(TOKEN));
    } finally { off.restore(); on.restore(); }
});

test("access tokens are never present in any API-facing data", { skip }, async () => {
    const s = await scenario({ withToken: true });
    try {
        const [c1, c2] = threeVersions(s.github);
        await s.deploy(c1);
        s.github.state.failDownload = `leak ${TOKEN}`;
        await s.deploy(c2);
        const payloads = [
            await gitDeploy.getOverview(s.botId, s.userId),
            await gitDeploy.listHistory(s.botId, s.userId),
            await gitDeploy.listCommits(s.botId, s.userId)
        ];
        for (const payload of payloads) assert.ok(!JSON.stringify(payload).includes(TOKEN));
        assert.equal(payloads[0].tokenConfigured, true);
        const events = await env.postgres.query("SELECT description FROM server_activity_events WHERE server_id = $1", [s.botId]);
        assert.ok(events.rows.every(row => !row.description.includes(TOKEN)));
    } finally { s.restore(); }
});

test("history records status, commit, author, branch, initiator, duration and snapshot hash", { skip }, async () => {
    const s = await scenario();
    try {
        const [c1] = threeVersions(s.github);
        const result = await s.deploy(c1);
        assert.equal(result.status, "succeeded");
        assert.equal(result.author, "Ada Lovelace");
        assert.equal(result.branch, "main");
        assert.equal(result.initiatedBy, s.email);
        assert.equal(result.trigger, "manual");
        assert.equal(typeof result.durationMs, "number");
        assert.ok(result.createdAt);
        const row = await env.postgres.query("SELECT source_ref FROM deployments WHERE id = $1", [result.id]);
        assert.match(row.rows[0].source_ref, /^sha256:[a-f0-9]{64}$/);
    } finally { s.restore(); }
});

test("only the owner can read or change a server's Git deployments", { skip }, async () => {
    const owner = await scenario();
    const other = await scenario();
    try {
        const [c1] = threeVersions(owner.github);
        await assert.rejects(gitDeploy.getOverview(owner.botId, other.userId), error => error.status === 404);
        await assert.rejects(gitDeploy.updateSettings(owner.botId, other.userId, { folder: "/" }), error => error.status === 404);
        await assert.rejects(gitDeploy.listCommits(owner.botId, other.userId), error => error.status === 404);
        await assert.rejects(gitDeploy.deployCommit({ botId: owner.botId, ownerId: other.userId, commitSha: c1 }),
            error => error.status === 404);
        assert.equal(exists(owner.botId, "index.js"), false);
    } finally { owner.restore(); other.restore(); }
});

function stubGitHubAccess(overrides = {}) {
    const githubImport = require("../server/services/github-import.service");
    const originals = { getRepositoryAccess: githubImport.getRepositoryAccess, assertBranchExists: githubImport.assertBranchExists };
    githubImport.getRepositoryAccess = overrides.getRepositoryAccess || (async () => ({ fullName: "acme/new-widgets", private: false }));
    githubImport.assertBranchExists = overrides.assertBranchExists || (async () => {});
    return () => Object.assign(githubImport, originals);
}

test("changing the repository deploys the new repository's latest commit and removes the old files", { skip }, async () => {
    const s = await scenario();
    const restoreAccess = stubGitHubAccess();
    let restoreRepo = () => {};
    try {
        const oldCommit = s.github.addCommit("main", "old repo", { "index.js": "old", "old.js": "old", "lib/keep.js": "k" });
        await s.deploy(oldCommit);
        assert.equal(exists(s.botId, "old.js"), true);
        // A commit waiting from the old repository must not survive the change.
        await gitDeploy.setPendingCommit(s.botId, oldCommit);

        const newRepo = h.createFakeGitHub();
        const newCommit = newRepo.addCommit("main", "new repo", { "index.js": "new", "lib/new.js": "n" });
        restoreRepo = gitDeploy.setDependencies({ github: newRepo.api });

        const started = await gitDeploy.changeRepository({
            botId: s.botId, ownerId: s.userId,
            sourceUrl: "https://github.com/acme/new-widgets", sourceBranch: "main", sourceToken: "",
            initiatedByUserId: s.userId, initiatedByLabel: s.email
        });
        await started.completion;
        const result = await gitDeploy.getDeployment(s.botId, s.userId, started.deployment.id);

        assert.equal(result.status, "succeeded");
        assert.equal(result.commitSha, newCommit);
        assert.equal(read(s.botId, "index.js"), "new");
        assert.equal(read(s.botId, "lib/new.js"), "n");
        assert.equal(exists(s.botId, "old.js"), false, "files from the old repository are replaced");
        assert.equal(exists(s.botId, "lib/keep.js"), false);

        const row = (await env.postgres.query("SELECT source_url FROM servers WHERE bot_id = $1", [s.botId])).rows[0];
        assert.equal(row.source_url, "https://github.com/acme/new-widgets");
        const settings = (await env.postgres.query("SELECT pending_commit_sha FROM server_git_settings WHERE bot_id = $1", [s.botId])).rows[0];
        assert.equal(settings?.pending_commit_sha ?? null, null);
    } finally { restoreAccess(); restoreRepo(); s.restore(); }
});

test("a repository that fails the GitHub check leaves the current connection untouched", { skip }, async () => {
    const s = await scenario();
    const before = (await env.postgres.query("SELECT source_url, source_branch FROM servers WHERE bot_id = $1", [s.botId])).rows[0];
    const restoreAccess = stubGitHubAccess({
        assertBranchExists: async () => {
            const error = new Error("Branch not found");
            error.code = "GIT_BRANCH_NOT_FOUND";
            throw error;
        }
    });
    try {
        await assert.rejects(
            gitDeploy.changeRepository({
                botId: s.botId, ownerId: s.userId,
                sourceUrl: "https://github.com/acme/new-widgets", sourceBranch: "missing", sourceToken: ""
            }),
            error => error.code === "GIT_BRANCH_NOT_FOUND" && error.field === "branch"
        );
        const after = (await env.postgres.query("SELECT source_url, source_branch FROM servers WHERE bot_id = $1", [s.botId])).rows[0];
        assert.deepEqual(after, before);
    } finally { restoreAccess(); s.restore(); }
});

test("the new repository URL and branch are validated before anything is checked", { skip }, async () => {
    const s = await scenario();
    try {
        await assert.rejects(
            gitDeploy.changeRepository({ botId: s.botId, ownerId: s.userId, sourceUrl: "https://example.com/acme/x", sourceBranch: "main" }),
            error => error.code === "GIT_VALIDATION" && error.status === 400
        );
        await assert.rejects(
            gitDeploy.changeRepository({ botId: s.botId, ownerId: s.userId, sourceUrl: "https://github.com/acme/x", sourceBranch: "../etc" }),
            error => error.code === "GIT_VALIDATION" && error.status === 400
        );
    } finally { s.restore(); }
});
