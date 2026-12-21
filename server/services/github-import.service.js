const MAX_ARCHIVE_SIZE = 25 * 1024 * 1024;
const GITHUB_API = "https://api.github.com";

function parseRepositoryUrl(value) {
    let url;

    try {
        url = new URL(value);
    } catch {
        throw new Error("Invalid GitHub repository URL.");
    }

    if (
        url.protocol !== "https:" ||
        url.hostname !== "github.com" ||
        url.username ||
        url.password ||
        url.port ||
        url.search ||
        url.hash
    ) {
        throw new Error("Only canonical GitHub repository URLs are supported.");
    }

    const parts = url.pathname.split("/").filter(Boolean);

    if (parts.length !== 2) {
        throw new Error("Repository URL must contain an owner and repository name.");
    }

    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/, "");

    if (
        !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(owner) ||
        !/^[a-zA-Z0-9._-]+$/.test(repo) ||
        repo === "." ||
        repo === ".."
    ) {
        throw new Error("Invalid GitHub owner or repository name.");
    }

    return { owner, repo };
}

function headers(token) {
    const result = {
        "User-Agent": "NEXHOST",
        "Accept": "application/vnd.github+json"
    };

    if (token) {
        result.Authorization = `Bearer ${token}`;
    }

    return result;
}

async function downloadArchive(url, token, onProgress) {
    const response = await fetch(url, {
        headers: headers(token),
        signal: AbortSignal.timeout(60000),
        redirect: "follow"
    });

    if (!response.ok) {
        throw githubError(response.status, `GitHub archive download failed (${response.status}).`, Boolean(token));
    }

    const finalUrl = new URL(response.url);

    if (
        finalUrl.protocol !== "https:" ||
        !["codeload.github.com", "github.com"].includes(finalUrl.hostname)
    ) {
        throw new Error("Unexpected GitHub archive download destination.");
    }

    if (!response.body) {
        throw new Error("GitHub returned an empty archive response.");
    }

    const reader = response.body.getReader();
    const chunks = [];
    const expectedBytes = Number(response.headers.get("content-length")) || 0;
    let total = 0;
    let lastReported = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            total += value.length;

            if (total > MAX_ARCHIVE_SIZE) {
                await reader.cancel();
                throw new Error("GitHub repository archive exceeds the 25 MB limit.");
            }

            chunks.push(Buffer.from(value));
            if (typeof onProgress === "function" && (total - lastReported >= 512 * 1024 || total === expectedBytes)) {
                lastReported = total;
                await onProgress(total, expectedBytes);
            }
        }
    } finally {
        reader.releaseLock();
    }

    if (!total) {
        throw new Error("GitHub returned an empty archive.");
    }

    return Buffer.concat(chunks, total);
}

async function getGitHubBranchCommit(repoUrl, branch = "main", token = "") {
    if (typeof branch !== "string" || !branch.trim() || branch.length > 255) {
        throw new Error("Invalid Git branch.");
    }
    if (/[\u0000-\u0020\u007f]/.test(branch)) {
        throw new Error("Git branch contains invalid characters.");
    }
    if (typeof token !== "string" || token.length > 500) {
        throw new Error("Invalid GitHub access token.");
    }

    const { owner, repo } = parseRepositoryUrl(repoUrl);
    const cleanBranch = branch.trim();
    const apiUrl = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(cleanBranch)}`;
    const response = await fetch(apiUrl, {
        headers: headers(token),
        signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) {
        throw githubError(response.status, `GitHub could not resolve the repository branch (${response.status}).`, Boolean(token));
    }
    const commit = await response.json();
    if (!commit.sha || !/^[a-f0-9]{40,64}$/i.test(commit.sha)) {
        throw new Error("GitHub returned an invalid commit SHA.");
    }
    return {
        repoUrl: `https://github.com/${owner}/${repo}`,
        branch: cleanBranch,
        commitSha: commit.sha,
        commitMessage: String(commit.commit?.message || "").split(/\r?\n/)[0].slice(0, 180),
        committedAt: commit.commit?.committer?.date || commit.commit?.author?.date || null,
        author: String(commit.commit?.author?.name || commit.author?.login || "Unknown").slice(0, 80)
    };
}

async function downloadGitHubRepository(repoUrl, branch = "main", token = "", onProgress) {
    const commit = await getGitHubBranchCommit(repoUrl, branch, token);
    const { owner, repo } = parseRepositoryUrl(repoUrl);
    const archiveUrl = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zipball/${encodeURIComponent(commit.commitSha)}`;
    const buffer = await downloadArchive(archiveUrl, token, onProgress);
    return {
        buffer,
        repoUrl: commit.repoUrl,
        branch: commit.branch,
        commitSha: commit.commitSha,
        commitMessage: commit.commitMessage,
        committedAt: commit.committedAt,
        author: commit.author
    };
}

// ---------------------------------------------------------------------------
// Git deployment workspace API helpers
// ---------------------------------------------------------------------------

function encodeRefPath(ref) {
    return String(ref).split("/").map(encodeURIComponent).join("/");
}

const TOKEN_HELP =
    'Create a GitHub personal access token: a classic token with the "repo" scope, or a fine-grained token ' +
    "with this repository selected and Contents set to Read-only.";

// Plain-language explanation of a GitHub access failure. GitHub answers 404 for
// a private repository it will not show to the caller, so "not found" without
// a token usually means "private".
function githubError(status, fallback, hasToken = false) {
    let message = fallback;
    let needsToken = false;
    if (status === 401) {
        needsToken = true;
        message = hasToken
            ? `GitHub rejected the access token (it is invalid, expired or revoked). ${TOKEN_HELP}`
            : `GitHub requires a personal access token for this repository. ${TOKEN_HELP}`;
    } else if (status === 403) {
        needsToken = true;
        message = hasToken
            ? "GitHub denied access with this token. It may lack permission for this repository, need SSO authorization for the organization, or the GitHub rate limit was reached. " + TOKEN_HELP
            : "GitHub denied access. The repository is private or the GitHub rate limit was reached. " + TOKEN_HELP;
    } else if (status === 404) {
        needsToken = true;
        message = hasToken
            ? "GitHub cannot find this repository with the saved token. Check the owner and repository name, and make sure the token has access to this repository. " + TOKEN_HELP
            : "Unable to deploy from this repository: it is private (or does not exist), and no GitHub access token was provided. " + TOKEN_HELP + " Add the token and try again. If the repository is public, check the owner and name.";
    } else if (status === 422) message = "GitHub could not process that request.";
    const error = new Error(message);
    error.code = "GITHUB_API_ERROR";
    error.githubStatus = status;
    error.needsToken = needsToken;
    return error;
}

async function githubRequest(repoUrl, apiPath, token, options = {}) {
    const { owner, repo } = parseRepositoryUrl(repoUrl);
    const url = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${apiPath}`;
    const init = {
        method: options.method || "GET",
        headers: headers(token),
        signal: AbortSignal.timeout(30000)
    };
    if (options.body !== undefined) {
        init.headers = { ...init.headers, "Content-Type": "application/json" };
        init.body = JSON.stringify(options.body);
    }
    let response;
    try {
        response = await fetch(url, init);
    } catch (error) {
        const wrapped = new Error("Unable to reach GitHub. Try again in a moment.");
        wrapped.code = "GITHUB_UNREACHABLE";
        throw wrapped;
    }
    if (!response.ok) throw githubError(response.status, `GitHub request failed (${response.status}).`, Boolean(token));
    if (response.status === 204) return null;
    return response.json();
}

function mapCommit(commit) {
    const sha = String(commit?.sha || "");
    return {
        sha,
        shortSha: sha.slice(0, 7),
        message: String(commit?.commit?.message || "").split(/\r?\n/)[0].slice(0, 180),
        author: String(commit?.commit?.author?.name || commit?.author?.login || "Unknown").slice(0, 80),
        authorLogin: commit?.author?.login ? String(commit.author.login).slice(0, 80) : null,
        date: commit?.commit?.committer?.date || commit?.commit?.author?.date || null
    };
}

async function getRepositoryAccess(repoUrl, token = "") {
    const repository = await githubRequest(repoUrl, "", token);
    return {
        fullName: String(repository.full_name || ""),
        private: Boolean(repository.private),
        defaultBranch: String(repository.default_branch || "main"),
        permissions: repository.permissions || null
    };
}

async function assertBranchExists(repoUrl, branch, token = "") {
    const result = await githubRequest(repoUrl, `/branches/${encodeRefPath(branch)}`, token)
        .catch(error => {
            if (error.githubStatus === 404) {
                const missing = new Error(`Branch "${branch}" does not exist in this repository.`);
                missing.code = "GIT_BRANCH_NOT_FOUND";
                throw missing;
            }
            throw error;
        });
    return { name: result?.name || branch, sha: result?.commit?.sha || null };
}

async function resolveCommit(repoUrl, reference, token = "") {
    const commit = await githubRequest(repoUrl, `/commits/${encodeRefPath(reference)}`, token)
        .catch(error => {
            if (error.githubStatus === 404 || error.githubStatus === 422) {
                const missing = new Error("That commit does not exist in this repository.");
                missing.code = "GIT_COMMIT_NOT_FOUND";
                throw missing;
            }
            throw error;
        });
    if (!/^[a-f0-9]{40,64}$/i.test(String(commit?.sha || ""))) {
        throw new Error("GitHub returned an invalid commit SHA.");
    }
    return mapCommit(commit);
}

// True when `sha` is the branch tip or one of its ancestors.
async function isCommitOnBranch(repoUrl, branch, sha, token = "") {
    const comparison = await githubRequest(
        repoUrl,
        `/compare/${encodeURIComponent(sha)}...${encodeRefPath(branch)}?per_page=1`,
        token
    );
    return comparison?.status === "ahead" || comparison?.status === "identical";
}

async function listBranchCommits(repoUrl, branch, token = "", { page = 1, perPage = 20 } = {}) {
    const safePage = Math.min(100, Math.max(1, Number(page) || 1));
    const safePerPage = Math.min(50, Math.max(1, Number(perPage) || 20));
    const commits = await githubRequest(
        repoUrl,
        `/commits?sha=${encodeURIComponent(branch)}&per_page=${safePerPage}&page=${safePage}`,
        token
    ).catch(async error => {
        if (error.githubStatus !== 404) throw error;
        // Repository reachable but branch unknown, or repository hidden from us?
        await getRepositoryAccess(repoUrl, token);
        const missing = new Error(`Branch "${branch}" does not exist in this repository.`);
        missing.code = "GIT_BRANCH_NOT_FOUND";
        throw missing;
    });
    if (!Array.isArray(commits)) throw new Error("GitHub returned an unexpected commit list.");
    return commits.map(mapCommit).filter(commit => /^[a-f0-9]{40,64}$/i.test(commit.sha));
}

async function folderExists(repoUrl, branch, subpath, token = "") {
    if (!subpath) return true;
    const contents = await githubRequest(
        repoUrl,
        `/contents/${encodeRefPath(subpath)}?ref=${encodeURIComponent(branch)}`,
        token
    ).catch(error => {
        if (error.githubStatus === 404) return null;
        throw error;
    });
    // The contents API returns an array for directories and an object for files.
    return Array.isArray(contents);
}

async function downloadGitHubCommit(repoUrl, sha, token = "", onProgress) {
    const commit = await resolveCommit(repoUrl, sha, token);
    const { owner, repo } = parseRepositoryUrl(repoUrl);
    const archiveUrl = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zipball/${encodeURIComponent(commit.sha)}`;
    const buffer = await downloadArchive(archiveUrl, token, onProgress);
    return {
        buffer,
        repoUrl: `https://github.com/${owner}/${repo}`,
        commitSha: commit.sha,
        commitMessage: commit.message,
        committedAt: commit.date,
        author: commit.author
    };
}

// Publishes a GitHub Deployment plus a commit status. GitHub documents both
// endpoints: POST /deployments, POST /deployments/{id}/statuses and
// POST /statuses/{sha}. Returns the GitHub deployment id when one exists.
async function publishDeploymentStatus(repoUrl, token, details) {
    const { sha, state, description, logUrl, githubDeploymentId = null, environment = "nexhost" } = details;
    if (!token) {
        const error = new Error("A GitHub access token is required to publish deployment status.");
        error.code = "GITHUB_TOKEN_REQUIRED";
        throw error;
    }
    const summary = String(description || "").slice(0, 140);
    const statusState = state === "in_progress" ? "pending" : state === "success" ? "success" : "failure";
    let deploymentId = githubDeploymentId;

    if (!deploymentId) {
        const created = await githubRequest(repoUrl, "/deployments", token, {
            method: "POST",
            body: {
                ref: sha,
                environment,
                description: summary,
                auto_merge: false,
                required_contexts: [],
                transient_environment: false,
                production_environment: false
            }
        });
        deploymentId = created?.id || null;
    }

    if (deploymentId) {
        const body = { state, description: summary, environment };
        if (logUrl) body.log_url = logUrl;
        await githubRequest(repoUrl, `/deployments/${encodeURIComponent(deploymentId)}/statuses`, token, {
            method: "POST",
            body
        });
    }

    const commitStatus = { state: statusState, context: "nexhost/deploy", description: summary };
    if (logUrl) commitStatus.target_url = logUrl;
    await githubRequest(repoUrl, `/statuses/${encodeURIComponent(sha)}`, token, {
        method: "POST",
        body: commitStatus
    });

    return { githubDeploymentId: deploymentId };
}

module.exports = {
    downloadGitHubRepository,
    getGitHubBranchCommit,
    getRepositoryAccess,
    assertBranchExists,
    resolveCommit,
    isCommitOnBranch,
    listBranchCommits,
    folderExists,
    downloadGitHubCommit,
    publishDeploymentStatus
};
