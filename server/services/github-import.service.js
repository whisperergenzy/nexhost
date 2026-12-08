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
        throw new Error(`GitHub archive download failed (${response.status}).`);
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
    if (/[\\u0000-\\u0020\\u007f]/.test(branch)) {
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
        throw new Error(`GitHub could not resolve the repository branch (${response.status}).`);
    }
    const commit = await response.json();
    if (!commit.sha || !/^[a-f0-9]{40,64}$/i.test(commit.sha)) {
        throw new Error("GitHub returned an invalid commit SHA.");
    }
    return {
        repoUrl: `https://github.com/${owner}/${repo}`,
        branch: cleanBranch,
        commitSha: commit.sha,
        commitMessage: String(commit.commit?.message || "").split("\\n")[0].slice(0, 180),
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

module.exports = { downloadGitHubRepository, getGitHubBranchCommit };
