"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
const github = require("../server/services/github-import.service");
const controller = require("../server/controllers/server.controller");

const REPO = "https://github.com/acme/private-repo";
const realFetch = global.fetch;

function mockGitHub(handler) {
    global.fetch = async url => handler(String(url));
}
function reply(status, body = {}) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function fakeResponse() {
    const res = { statusCode: 200, body: null };
    res.status = code => { res.statusCode = code; return res; };
    res.json = body => { res.body = body; return res; };
    return res;
}
test.afterEach(() => { global.fetch = realFetch; });

test("a private repository without a token is reported as private and needing a token", async () => {
    mockGitHub(() => reply(404, { message: "Not Found" }));
    await assert.rejects(github.getRepositoryAccess(REPO, ""), error => {
        assert.equal(error.githubStatus, 404);
        assert.equal(error.needsToken, true);
        assert.match(error.message, /private/i);
        assert.match(error.message, /no GitHub access token was provided/i);
        assert.match(error.message, /classic token with the "repo" scope/);
        return true;
    });
});

test("the same 404 with a token says the token cannot reach the repository", async () => {
    mockGitHub(() => reply(404));
    await assert.rejects(github.getRepositoryAccess(REPO, "ghp_example"), error => {
        assert.match(error.message, /saved token/i);
        assert.doesNotMatch(error.message, /no GitHub access token was provided/);
        assert.doesNotMatch(error.message, /ghp_example/);
        return true;
    });
});

test("401 and 403 give distinct, actionable messages", async () => {
    mockGitHub(() => reply(401));
    await assert.rejects(github.getRepositoryAccess(REPO, "bad"), /invalid, expired or revoked/);
    mockGitHub(() => reply(403));
    await assert.rejects(github.getRepositoryAccess(REPO, "tok"), /SSO|rate limit/);
});

test("a missing branch on a reachable repository is reported as a branch problem", async () => {
    mockGitHub(url => url.includes("/commits") ? reply(404) : reply(200, { full_name: "acme/private-repo", private: true, default_branch: "main" }));
    await assert.rejects(github.listBranchCommits(REPO, "nope", "tok"), error => {
        assert.equal(error.code, "GIT_BRANCH_NOT_FOUND");
        return true;
    });
});

test("a missing branch with an unreadable repository is reported as an access problem", async () => {
    mockGitHub(() => reply(404));
    await assert.rejects(github.listBranchCommits(REPO, "main", ""), error => {
        assert.equal(error.code, "GITHUB_API_ERROR");
        assert.match(error.message, /private/i);
        return true;
    });
});

test("connecting a private repository without a token is rejected on the form with a token hint", async () => {
    mockGitHub(() => reply(404));
    const res = fakeResponse();
    await controller.connectGitHubSource({
        params: { id: "00000000-0000-4000-8000-000000000000" },
        user: { id: "00000000-0000-4000-8000-000000000001" },
        body: { sourceUrl: REPO, sourceBranch: "main", sourceToken: "" }
    }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.field, "token");
    assert.equal(res.body.code, "GITHUB_ACCESS");
    assert.match(res.body.message, /private/i);
});

test("connecting with a nonexistent branch points at the branch field", async () => {
    mockGitHub(url => url.includes("/branches/") ? reply(404) : reply(200, { full_name: "acme/private-repo", private: false, default_branch: "main" }));
    const res = fakeResponse();
    await controller.connectGitHubSource({
        params: { id: "00000000-0000-4000-8000-000000000000" },
        user: { id: "00000000-0000-4000-8000-000000000001" },
        body: { sourceUrl: REPO, sourceBranch: "missing", sourceToken: "" }
    }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.field, "branch");
});
