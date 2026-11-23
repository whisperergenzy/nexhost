#!/usr/bin/env node
"use strict";

const base = process.env.SMOKE_BASE_URL;

if (!base) {
    console.error("Set SMOKE_BASE_URL to the deployed application origin.");
    process.exit(2);
}

let origin;
try {
    origin = new URL(base);
} catch {
    console.error("SMOKE_BASE_URL must be a valid URL.");
    process.exit(2);
}

if (!["http:", "https:"].includes(origin.protocol)) {
    console.error("SMOKE_BASE_URL must use HTTP or HTTPS.");
    process.exit(2);
}

while (origin.pathname.endsWith("/")) origin.pathname = origin.pathname.slice(0, -1);
origin.pathname += "/";
origin.search = "";
origin.hash = "";

async function check(name, path, validate) {
    const url = new URL(path, origin);
    const response = await fetch(url, {
        signal: AbortSignal.timeout(10000),
        redirect: "error"
    });
    if (!response.ok) {
        throw new Error(`${name}: HTTP ${response.status}`);
    }
    await validate(response);
    console.log(`PASS ${name} (HTTP ${response.status})`);
}

async function main() {
    await check("API health endpoint", "api/health", async response => {
        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("application/json")) {
            throw new Error("Health endpoint did not return JSON.");
        }
        const body = await response.json();
        if (body.success !== true || body.message !== "NEXHOST API is running") {
            throw new Error("Health payload did not match expected status.");
        }
        if (!body.timestamp || Number.isNaN(Date.parse(body.timestamp))) {
            throw new Error("Health payload timestamp is missing or invalid.");
        }
    });

    await check("Public landing page", ".", async response => {
        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("text/html")) {
            throw new Error("Landing page did not return HTML.");
        }
        const html = await response.text();
        if (!html.toLowerCase().includes("<html")) {
            throw new Error("Landing page response is not HTML markup.");
        }
    });

    console.log("Smoke checks passed. This does not verify database readiness, authentication, or bot execution.");
}

main().catch(error => {
    console.error(`SMOKE FAILED: ${error.message}`);
    process.exitCode = 1;
});
