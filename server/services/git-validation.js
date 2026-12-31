"use strict";

// Pure validation helpers for Git deployments. Nothing here touches the
// network or the filesystem, so every rule can be unit tested directly.

const MAX_BRANCH_LENGTH = 120;
const MAX_FOLDER_LENGTH = 200;
const MAX_FOLDER_DEPTH = 15;

function invalid(message) {
    const error = new Error(message);
    error.code = "GIT_VALIDATION";
    return error;
}

// Mirrors the rules of `git check-ref-format` for branch names, plus a
// conservative character allow-list so values are safe in URLs and logs.
function validateBranchName(value) {
    if (typeof value !== "string") throw invalid("Enter a valid Git branch name.");
    const branch = value.trim();

    if (
        !branch ||
        branch.length > MAX_BRANCH_LENGTH ||
        !/^[A-Za-z0-9._/-]+$/.test(branch) ||
        branch.startsWith("/") ||
        branch.endsWith("/") ||
        branch.startsWith("-") ||
        branch.startsWith(".") ||
        branch.endsWith(".") ||
        branch.endsWith(".lock") ||
        branch.includes("..") ||
        branch.includes("//") ||
        branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")) ||
        branch === "@"
    ) {
        throw invalid("Enter a valid Git branch name.");
    }
    return branch;
}

// Returns the repository subfolder in canonical form:
//   "/" (or empty)  -> "/"   (repository root)
//   "src/app/"      -> "src/app"
// Rejects anything that could resolve outside the repository.
function normalizeFolder(value) {
    if (value === undefined || value === null) return "/";
    if (typeof value !== "string") throw invalid("Enter a valid repository folder.");

    const raw = value.trim();
    if (raw === "" || raw === "/" || raw === "." || raw === "./") return "/";

    if (
        raw.length > MAX_FOLDER_LENGTH ||
        raw.includes("\\") ||
        raw.includes("\0") ||
        /[\u0000-\u001f\u007f]/.test(raw) ||
        /^[a-zA-Z]:/.test(raw) ||
        raw.includes("~") ||
        raw.includes("%") ||
        raw.includes("//") ||
        raw.startsWith("//")
    ) {
        throw invalid("The repository folder contains unsafe characters.");
    }

    const segments = raw.replace(/^\/+/, "").replace(/\/+$/, "").split("/");

    if (segments.length > MAX_FOLDER_DEPTH) {
        throw invalid("The repository folder is nested too deeply.");
    }

    for (const segment of segments) {
        if (
            !segment ||
            segment === "." ||
            segment === ".." ||
            segment === ".git" ||
            !/^[A-Za-z0-9._@+ -]+$/.test(segment) ||
            segment !== segment.trim() ||
            segment.endsWith(".")
        ) {
            throw invalid("The repository folder is not a safe relative path.");
        }
    }

    return segments.join("/");
}

function folderToSubpath(folder) {
    const normalized = normalizeFolder(folder);
    return normalized === "/" ? "" : normalized;
}

function isFullCommitSha(value) {
    return typeof value === "string" && /^[a-f0-9]{40}$|^[a-f0-9]{64}$/i.test(value);
}

// Accepts a full SHA or an abbreviated one (7+ hex characters).
function validateCommitReference(value) {
    if (typeof value !== "string" || !/^[a-f0-9]{7,64}$/i.test(value.trim())) {
        throw invalid("Enter a valid commit SHA.");
    }
    return value.trim().toLowerCase();
}

function parseGitHubRepository(repoUrl) {
    let url;
    try {
        url = new URL(repoUrl);
    } catch {
        throw invalid("Invalid GitHub repository URL.");
    }
    if (url.protocol !== "https:" || url.hostname !== "github.com") {
        throw invalid("Only canonical GitHub repository URLs are supported.");
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) throw invalid("Repository URL must contain an owner and repository name.");
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/, "");
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(owner) ||
        !/^[a-zA-Z0-9._-]+$/.test(repo) || repo === "." || repo === "..") {
        throw invalid("Invalid GitHub owner or repository name.");
    }
    return { owner, repo, fullName: `${owner}/${repo}` };
}

function shortSha(sha) {
    return typeof sha === "string" ? sha.slice(0, 7) : "";
}

function validateGitHubUrl(value) {
    if (typeof value !== "string" || value.length > 500) return false;
    try {
        const url = new URL(value);
        return url.protocol === "https:" &&
            url.hostname.toLowerCase() === "github.com" &&
            !url.port && !url.search && !url.hash &&
            !url.username && !url.password &&
            /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname);
    } catch {
        return false;
    }
}

module.exports = {
    validateBranchName,
    validateGitHubUrl,
    normalizeFolder,
    folderToSubpath,
    isFullCommitSha,
    validateCommitReference,
    parseGitHubRepository,
    shortSha
};
