// Public addresses for web/API servers: name.<apps domain> -> the server's app port.
//
// Rules (kept in one place so the router, the runtimes and the dashboard agree):
//  - the feature exists only when NEXHOST_INGRESS_ENABLED=true and NEXHOST_APPS_DOMAIN is a valid domain;
//  - only web/api servers with a paid server subscription are eligible;
//  - the owner can switch the address off;
//  - the router only forwards to a server whose application is currently running.
const crypto = require("node:crypto");
const { query } = require("../../database/postgres");

const DOMAIN_PATTERN = /^(?=.{1,190}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$/;
const HOST_PORT_MIN = Number(process.env.NEXHOST_INGRESS_PORT_MIN || 20000);
const HOST_PORT_MAX = Number(process.env.NEXHOST_INGRESS_PORT_MAX || 29999);
const DEFAULT_APP_PORT = 8080;
const RESERVED_SLUGS = new Set(["www", "api", "app", "admin", "mail", "smtp", "imap", "ftp", "ns1", "ns2", "console", "dashboard", "status", "support", "billing", "login", "static", "assets", "cdn"]);
const PAID_STATUSES = ["active", "past_due", "grace_period"];

function appsDomain() {
    const domain = String(process.env.NEXHOST_APPS_DOMAIN || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
    return DOMAIN_PATTERN.test(domain) ? domain : "";
}

function isEnabled() {
    return process.env.NEXHOST_INGRESS_ENABLED === "true" && Boolean(appsDomain());
}

// "myapp.example.com:3000" -> "myapp" when example.com is the apps domain, else null.
function slugFromHost(hostHeader) {
    const domain = appsDomain();
    if (!domain || typeof hostHeader !== "string") return null;
    const host = hostHeader.trim().toLowerCase().replace(/:\d{1,5}$/, "");
    if (!host.endsWith("." + domain)) return null;
    const label = host.slice(0, -(domain.length + 1));
    return SLUG_PATTERN.test(label) ? label : "";
}

function isAppHost(hostHeader) {
    return slugFromHost(hostHeader) !== null;
}

function slugify(name) {
    const base = String(name || "app").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);
    return base.length >= 3 ? base : (base + "-app").replace(/^-+/, "").slice(0, 28);
}

function validatePort(value) {
    const port = Number(value);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

function publicUrl(slug) {
    const domain = appsDomain();
    if (!slug || !domain) return null;
    const scheme = process.env.NEXHOST_APPS_SCHEME === "http" ? "http" : "https";
    return `${scheme}://${slug}.${domain}`;
}

// Why a server can or cannot have an address (null = it can).
function ineligibleReason(row) {
    if (!["web", "api"].includes(row.application_type)) return "type";
    if (!row.paid) return "plan";
    return null;
}

const SERVER_INGRESS_SELECT = `
    SELECT s.id, s.owner_id, s.bot_id, s.name, s.application_type, s.public_slug, s.app_port, s.host_port,
           s.public_enabled, b.status AS bot_status,
           EXISTS (SELECT 1 FROM server_subscriptions ss
                   WHERE ss.server_id = s.id AND ss.status = ANY($2)) AS paid
    FROM servers s JOIN bots b ON b.id = s.bot_id`;

async function getForOwner(serverId, ownerId) {
    const result = await query(`${SERVER_INGRESS_SELECT} WHERE s.id = $1 AND s.owner_id = $3`, [serverId, PAID_STATUSES, ownerId]);
    return result.rows[0] || null;
}

function describe(row) {
    if (!row) return null;
    const reason = ineligibleReason(row);
    const enabled = isEnabled();
    return {
        available: enabled,
        eligible: enabled && !reason,
        reason: enabled ? reason : "unavailable",
        publicEnabled: Boolean(row.public_enabled),
        appPort: row.app_port,
        slug: row.public_slug,
        url: enabled && !reason && row.public_enabled ? publicUrl(row.public_slug) : null,
        running: row.bot_status === "running"
    };
}

async function allocateSlug(client, serverId, name) {
    const base = slugify(name);
    for (let attempt = 0; attempt < 12; attempt++) {
        const suffix = attempt === 0 ? "" : "-" + crypto.randomBytes(2).toString("hex");
        let candidate = (base.slice(0, 38 - suffix.length) + suffix).replace(/^-+|-+$/g, "");
        if (!SLUG_PATTERN.test(candidate) || RESERVED_SLUGS.has(candidate)) candidate = `${base}-${crypto.randomBytes(3).toString("hex")}`.slice(0, 40);
        const done = await client.query(
            "UPDATE servers SET public_slug = $1 WHERE id = $2 AND public_slug IS NULL AND NOT EXISTS (SELECT 1 FROM servers WHERE public_slug = $1) RETURNING public_slug",
            [candidate, serverId]
        ).catch(error => { if (error.code === "23505") return { rowCount: 0 }; throw error; });
        if (done.rowCount) return candidate;
        const existing = await client.query("SELECT public_slug FROM servers WHERE id = $1", [serverId]);
        if (existing.rows[0]?.public_slug) return existing.rows[0].public_slug;
    }
    throw new Error("Unable to reserve a public name for this server.");
}

async function allocateHostPort(client, serverId) {
    const existing = await client.query("SELECT host_port FROM servers WHERE id = $1", [serverId]);
    if (existing.rows[0]?.host_port) return existing.rows[0].host_port;
    for (let attempt = 0; attempt < 40; attempt++) {
        const port = HOST_PORT_MIN + crypto.randomInt(0, HOST_PORT_MAX - HOST_PORT_MIN + 1);
        const done = await client.query(
            "UPDATE servers SET host_port = $1 WHERE id = $2 AND host_port IS NULL AND NOT EXISTS (SELECT 1 FROM servers WHERE host_port = $1) RETURNING host_port",
            [port, serverId]
        ).catch(error => { if (error.code === "23505") return { rowCount: 0 }; throw error; });
        if (done.rowCount) return port;
    }
    throw new Error("No free public port is available.");
}

// Called when an application starts. Returns {hostPort, containerPort, slug} when the
// application should be reachable, otherwise null (it then runs unpublished, as before).
async function preparePublish(botId) {
    if (!isEnabled()) return null;
    const result = await query(`${SERVER_INGRESS_SELECT} WHERE s.bot_id = $1`, [botId, PAID_STATUSES]);
    const row = result.rows[0];
    if (!row || ineligibleReason(row) || !row.public_enabled) return null;
    const { withTransaction } = require("../../database/postgres");
    return withTransaction(async client => {
        const slug = await allocateSlug(client, row.id, row.name);
        const hostPort = await allocateHostPort(client, row.id);
        return { hostPort, containerPort: row.app_port || DEFAULT_APP_PORT, slug };
    });
}

// Docker arguments for a published port; the application listens on PORT inside the container.
function dockerPublishArgs(publish) {
    if (!publish) return [];
    return ["--publish", `127.0.0.1:${publish.hostPort}:${publish.containerPort}`, "--env", `PORT=${publish.containerPort}`];
}

const cache = new Map();
const CACHE_MS = 3000;

// Host header -> {port, serverId} for a server that may be reached right now, else {status, message}.
async function resolveHost(hostHeader) {
    const slug = slugFromHost(hostHeader);
    if (slug === null) return { status: 404, message: "Not found" };
    if (!slug) return { status: 404, message: "Unknown address" };
    const hit = cache.get(slug);
    if (hit && hit.until > Date.now()) return hit.value;
    const result = await query(`${SERVER_INGRESS_SELECT} WHERE s.public_slug = $1`, [slug, PAID_STATUSES]);
    const row = result.rows[0];
    let value;
    if (!row || !isEnabled() || ineligibleReason(row) || !row.public_enabled || !row.host_port) {
        value = { status: 404, message: "No application is published at this address." };
    } else if (row.bot_status !== "running") {
        value = { status: 503, message: "This application is not running right now." };
    } else {
        value = { port: row.host_port, serverId: row.id };
    }
    cache.set(slug, { value, until: Date.now() + CACHE_MS });
    if (cache.size > 2000) cache.clear();
    return value;
}

function clearCache() { cache.clear(); }

async function update(serverId, ownerId, changes) {
    const row = await getForOwner(serverId, ownerId);
    if (!row) return null;
    const sets = [], values = [];
    if (changes.appPort !== undefined) {
        const port = validatePort(changes.appPort);
        if (!port) { const e = new Error("Choose a port between 1024 and 65535."); e.status = 400; throw e; }
        values.push(port); sets.push(`app_port = $${values.length}`);
    }
    if (changes.publicEnabled !== undefined) {
        values.push(Boolean(changes.publicEnabled)); sets.push(`public_enabled = $${values.length}`);
    }
    if (sets.length) {
        values.push(serverId, ownerId);
        await query(`UPDATE servers SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${values.length - 1} AND owner_id = $${values.length}`, values);
        clearCache();
    }
    return getForOwner(serverId, ownerId);
}

module.exports = {
    appsDomain, isEnabled, slugFromHost, isAppHost, slugify, validatePort, publicUrl,
    ineligibleReason, describe, getForOwner, preparePublish, dockerPublishArgs, resolveHost, clearCache, update,
    DEFAULT_APP_PORT
};
