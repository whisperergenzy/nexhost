"use strict";

// Shared fixtures for the Git deployment integration tests. Every test file
// gets its own PostgreSQL schema and its own storage directory so files can
// run in parallel against the shared CI database.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Pool } = require("pg");
const { buildRepoZip } = require("./zip");

const enabled = process.env.POSTGRES_INTEGRATION === "true" &&
    typeof process.env.DATABASE_URL === "string" &&
    process.env.DATABASE_URL.trim() !== "";

async function setupEnvironment() {
    const schema = `git_deploy_${crypto.randomBytes(6).toString("hex")}`;
    const adminPool = new Pool({ connectionString: process.env.DATABASE_URL });
    await adminPool.query(`CREATE SCHEMA ${schema}`);

    const url = new URL(process.env.DATABASE_URL);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.NEXHOST_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nexhost-git-"));
    process.env.NEXHOST_PUBLIC_URL = "https://nexhost.test";
    // Tests have no Docker daemon, so the local runtime is chosen explicitly.
    process.env.BOT_RUNTIME_DRIVER = process.env.BOT_RUNTIME_DRIVER || "local";

    const postgres = require("../../database/postgres");
    const { MIGRATIONS, runPostgresMigrations } = require("../../database/postgres-migrations");

    // Migration 23 needs the administrator accounts to exist (see the
    // PostgreSQL integration suite); create them after migration 22.
    await postgres.withTransaction(async client => {
        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            )`);
        for (const migration of MIGRATIONS.filter(item => item.version < 23)) {
            await migration.up(client);
            await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migration.version]);
        }
        for (const [email, username] of [
            ["nexhostsupport@gmail.com", "nexhostsupport_ci"],
            ["nkamngangprecious5@gmail.com", "nexhostowner_ci"]
        ]) {
            await client.query(
                "INSERT INTO users (id, email, password_hash, username) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
                [crypto.randomUUID(), email, "hash", username]
            );
        }
    });
    await runPostgresMigrations({ query: postgres.query, withTransaction: postgres.withTransaction });

    return {
        schema,
        storageDir: process.env.NEXHOST_STORAGE_DIR,
        postgres,
        async teardown() {
            await postgres.closeDatabase().catch(() => {});
            await adminPool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
            await adminPool.end();
            fs.rmSync(process.env.NEXHOST_STORAGE_DIR, { recursive: true, force: true });
        }
    };
}

async function createServerFixture(postgres, overrides = {}) {
    const userId = overrides.userId || crypto.randomUUID();
    const botId = crypto.randomUUID();
    const email = overrides.email || `${userId.slice(0, 8)}@example.test`;

    if (!overrides.userId) {
        await postgres.query(
            "INSERT INTO users (id, email, password_hash, username) VALUES ($1, $2, 'hash', $3)",
            [userId, email, `u_${userId.slice(0, 8)}`]
        );
    }
    await postgres.query(
        "INSERT INTO bots (id, owner_id, name, runtime, entry_file, status) VALUES ($1, $2, $3, 'node', $4, $5)",
        [botId, userId, `bot-${botId.slice(0, 8)}`, overrides.entryFile || "index.js", overrides.botStatus || "stopped"]
    );
    await postgres.query(`
        INSERT INTO servers
            (id, bot_id, owner_id, name, application_type, runtime, entry_file,
             source_type, source_url, source_branch, status,
             source_token_iv, source_token_auth_tag, source_token_ciphertext)
        VALUES ($1, $1, $2, $3, 'bot', 'node', $4, 'github', $5, 'main', 'stopped', $6, $7, $8)
    `, [
        botId, userId, `server-${botId.slice(0, 8)}`, overrides.entryFile || "index.js",
        overrides.repoUrl || "https://github.com/acme/widgets",
        overrides.token?.iv || null, overrides.token?.auth_tag || null, overrides.token?.ciphertext || null
    ]);
    return { userId, botId, email };
}

// In-memory stand-in for GitHub: a repository with branches and commits.
function createFakeGitHub() {
    const commits = new Map();   // sha -> { sha, message, author, date, files }
    const branches = new Map();  // name -> [sha newest first]
    const calls = [];
    const state = { failDownload: null, failPublish: null, corruptSha: null };
    let counter = 0;

    function addCommit(branch, message, files, author = "Ada Lovelace") {
        counter += 1;
        const sha = crypto.createHash("sha1").update(`${message}-${counter}`).digest("hex");
        const previous = branches.get(branch)?.[0];
        const base = previous ? commits.get(previous).files : {};
        commits.set(sha, {
            sha,
            message,
            author,
            date: new Date(Date.UTC(2026, 0, counter)).toISOString(),
            files: { ...base, ...files }
        });
        branches.set(branch, [sha, ...(branches.get(branch) || [])]);
        return sha;
    }

    function replaceFiles(branch, message, files) {
        const sha = addCommit(branch, message, {});
        commits.get(sha).files = { ...files };
        return sha;
    }

    const api = {
        async getRepositoryAccess() { calls.push(["getRepositoryAccess"]); return { fullName: "acme/widgets", private: false }; },
        async assertBranchExists(repoUrl, branch) {
            calls.push(["assertBranchExists", branch]);
            if (!branches.has(branch)) {
                const error = new Error(`Branch "${branch}" does not exist in this repository.`);
                error.code = "GIT_BRANCH_NOT_FOUND";
                throw error;
            }
            return { name: branch, sha: branches.get(branch)[0] };
        },
        async resolveCommit(repoUrl, reference) {
            calls.push(["resolveCommit", reference]);
            const sha = branches.has(reference)
                ? branches.get(reference)[0]
                : [...commits.keys()].find(key => key.startsWith(reference));
            if (!sha) {
                const error = new Error("That commit does not exist in this repository.");
                error.code = "GIT_COMMIT_NOT_FOUND";
                throw error;
            }
            const commit = commits.get(sha);
            return { sha, shortSha: sha.slice(0, 7), message: commit.message, author: commit.author, date: commit.date };
        },
        async isCommitOnBranch(repoUrl, branch, sha) {
            calls.push(["isCommitOnBranch", branch, sha]);
            return (branches.get(branch) || []).includes(sha);
        },
        async listBranchCommits(repoUrl, branch) {
            calls.push(["listBranchCommits", branch]);
            return (branches.get(branch) || []).map(sha => {
                const commit = commits.get(sha);
                return { sha, shortSha: sha.slice(0, 7), message: commit.message, author: commit.author, date: commit.date };
            });
        },
        async folderExists(repoUrl, branch, subpath) {
            calls.push(["folderExists", branch, subpath]);
            if (!subpath) return true;
            const head = commits.get(branches.get(branch)?.[0]);
            return Boolean(head) && Object.keys(head.files).some(file => file.startsWith(`${subpath}/`));
        },
        async downloadGitHubCommit(repoUrl, sha) {
            calls.push(["downloadGitHubCommit", sha]);
            if (state.failDownload) throw new Error(state.failDownload);
            const commit = commits.get(sha);
            if (!commit) throw new Error("That commit does not exist in this repository.");
            const buffer = buildRepoZip(`acme-widgets-${sha.slice(0, 7)}`, commit.files, commit.extraEntries || []);
            return { buffer, repoUrl, commitSha: state.corruptSha || sha, commitMessage: commit.message, author: commit.author };
        },
        async publishDeploymentStatus(repoUrl, token, details) {
            calls.push(["publishDeploymentStatus", details.state, details.sha, token]);
            if (state.failPublish) throw new Error(state.failPublish);
            return { githubDeploymentId: details.githubDeploymentId || 4242 };
        }
    };

    return { api, calls, state, addCommit, replaceFiles, commits, branches };
}

function createFakeRuntime({ running = false } = {}) {
    const runtime = {
        running,
        calls: [],
        failStart: null,
        async isRunning() { return runtime.running; },
        async stop() { runtime.calls.push("stop"); runtime.running = false; },
        async start() {
            runtime.calls.push("start");
            if (runtime.failStart) throw new Error(runtime.failStart);
            runtime.running = true;
        }
    };
    return runtime;
}

async function waitForSettled(started) {
    await started.completion;
}

module.exports = {
    enabled,
    setupEnvironment,
    createServerFixture,
    createFakeGitHub,
    createFakeRuntime,
    waitForSettled
};
