const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
    validateBranchName,
    normalizeFolder,
    folderToSubpath,
    validateCommitReference,
    parseGitHubRepository,
    isFullCommitSha
} = require("../server/services/git-validation");
const { verifySignature } = require("../server/services/git-webhook.service");

test("branch names follow git ref rules", () => {
    for (const ok of ["main", "feature/new-ui", "release-1.2.3", "fix_bug"]) {
        assert.equal(validateBranchName(ok), ok);
    }
    assert.equal(validateBranchName("  main  "), "main");
    for (const bad of [
        "", " ", "-flag", "/main", "main/", "a..b", "a//b", ".hidden", "name.lock",
        "feat/.x", "has space", "semi;colon", "back\\slash", "a~1", "a^b", "a:b", "x".repeat(121), "@",
        "line\nbreak", null, undefined, 42
    ]) {
        assert.throws(() => validateBranchName(bad), /branch/i, JSON.stringify(bad));
    }
});

test("folder '/' and empty mean the repository root", () => {
    for (const root of ["/", "", " ", ".", "./", undefined, null]) {
        assert.equal(normalizeFolder(root), "/");
        assert.equal(folderToSubpath(root), "");
    }
});

test("folders are normalised to a relative path without slashes at the ends", () => {
    assert.equal(normalizeFolder("/src/app/"), "src/app");
    assert.equal(normalizeFolder("backend"), "backend");
    assert.equal(normalizeFolder("apps/web ui"), "apps/web ui");
    assert.equal(folderToSubpath("/src/app/"), "src/app");
});

test("folders reject traversal and unsafe paths", () => {
    for (const bad of [
        "..", "../etc", "a/../../etc", "a/..", "/../x", "a/./b", "a//b", "//a",
        "a\\b", "..\\x", "C:\\x", "c:/x", "a\0b", "~root", "%2e%2e/x", "a%2fb",
        ".git", "a/.git/hooks", "trailingdot.", "ok/ lead", "semi;colon", "a/$(x)",
        "x".repeat(201), Array(20).fill("d").join("/"), 7, {}
    ]) {
        assert.throws(() => normalizeFolder(bad), /folder/i, JSON.stringify(bad));
    }
});

test("commit references accept 7-64 hex characters only", () => {
    assert.equal(validateCommitReference("ABCDEF1"), "abcdef1");
    assert.equal(validateCommitReference("a".repeat(40)), "a".repeat(40));
    for (const bad of ["abc", "g".repeat(40), "main", "a".repeat(65), "", "abc def1", "../abcdef1", null]) {
        assert.throws(() => validateCommitReference(bad), /commit/i);
    }
    assert.equal(isFullCommitSha("a".repeat(40)), true);
    assert.equal(isFullCommitSha("abcdef1"), false);
});

test("only canonical github.com repositories are accepted", () => {
    assert.deepEqual(parseGitHubRepository("https://github.com/acme/widgets.git"),
        { owner: "acme", repo: "widgets", fullName: "acme/widgets" });
    for (const bad of [
        "http://github.com/a/b", "https://gitlab.com/a/b", "https://github.com/a",
        "https://github.com.evil.test/a/b", "https://github.com/a/b/c", "not a url", "https://github.com/-a/b"
    ]) {
        assert.throws(() => parseGitHubRepository(bad));
    }
});

test("webhook signatures: valid, tampered, malformed and missing", () => {
    const secret = crypto.randomBytes(32).toString("hex");
    const body = Buffer.from(JSON.stringify({ ref: "refs/heads/main" }));
    const good = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");

    assert.equal(verifySignature(body, good, secret), true);
    assert.equal(verifySignature(body, good.toUpperCase().replace("SHA256=", "sha256="), secret), true);
    assert.equal(verifySignature(Buffer.from(body.toString() + " "), good, secret), false);
    assert.equal(verifySignature(body, good, secret + "x"), false);
    assert.equal(verifySignature(body, good.slice(0, -2), secret), false);
    assert.equal(verifySignature(body, good.replace("sha256=", "sha1="), secret), false);
    assert.equal(verifySignature(body, undefined, secret), false);
    assert.equal(verifySignature(body, "", secret), false);
    assert.equal(verifySignature(body, good, ""), false);
    assert.equal(verifySignature(body, good, null), false);
    assert.equal(verifySignature(body.toString(), good, secret), false);
    assert.equal(verifySignature(body, "sha256=" + "0".repeat(64), secret), false);
});
