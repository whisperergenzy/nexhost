// Host-based reverse proxy: name.<apps domain> -> 127.0.0.1:<server's published port>.
// Only the published application port is ever contacted; the Docker daemon is never exposed.
const http = require("node:http");
const net = require("node:net");
const ingress = require("../services/ingress.service");

const MAX_BODY_BYTES = Number(process.env.NEXHOST_INGRESS_MAX_BODY_MB || 100) * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = Number(process.env.NEXHOST_INGRESS_TIMEOUT_MS || 60000);
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = Number(process.env.NEXHOST_INGRESS_RATE_PER_MINUTE || 1200);
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"]);
const TRUST_PROXY = process.env.NEXHOST_TRUST_PROXY === "true";

const hits = new Map();
function limited(ip, slug) {
    const key = slug + "|" + ip, now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.reset < now) { entry = { count: 0, reset: now + RATE_WINDOW_MS }; hits.set(key, entry); }
    entry.count += 1;
    if (hits.size > 20000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    return entry.count > RATE_LIMIT;
}

function clientAddress(req) {
    const remote = req.socket.remoteAddress || "";
    const forwarded = TRUST_PROXY ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "";
    return forwarded || remote;
}

function upstreamHeaders(req, upgrade) {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP.has(lower) && !(upgrade && (lower === "connection" || lower === "upgrade"))) continue;
        if (lower.startsWith("x-forwarded-") || lower === "forwarded" || lower === "x-real-ip") continue;
        headers[name] = value;
    }
    const remote = req.socket.remoteAddress || "";
    const previous = TRUST_PROXY ? String(req.headers["x-forwarded-for"] || "") : "";
    headers["x-forwarded-for"] = previous ? `${previous}, ${remote}` : remote;
    headers["x-forwarded-host"] = req.headers.host || "";
    headers["x-forwarded-proto"] = TRUST_PROXY ? String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim() : (req.socket.encrypted ? "https" : "http");
    return headers;
}

function plain(res, status, message) {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(message + "\n");
}

async function middleware(req, res, next) {
    if (!ingress.isAppHost(req.headers.host)) return next();
    try {
        const target = await ingress.resolveHost(req.headers.host);
        if (!target.port) return plain(res, target.status, target.message);
        const slug = ingress.slugFromHost(req.headers.host);
        if (limited(clientAddress(req), slug)) return plain(res, 429, "Too many requests.");
        const length = Number(req.headers["content-length"] || 0);
        if (length > MAX_BODY_BYTES) return plain(res, 413, "Request body too large.");

        const upstream = http.request({
            host: "127.0.0.1", port: target.port, method: req.method, path: req.url,
            headers: upstreamHeaders(req, false), timeout: UPSTREAM_TIMEOUT_MS
        }, response => {
            const headers = { ...response.headers };
            delete headers["x-powered-by"];
            res.writeHead(response.statusCode || 502, headers);
            response.pipe(res);
        });
        upstream.on("timeout", () => upstream.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
        upstream.on("error", error => {
            plain(res, error.code === "ETIMEDOUT" ? 504 : 502, error.code === "ETIMEDOUT" ? "The application took too long to respond." : "The application did not respond.");
        });
        let received = 0;
        req.on("data", chunk => {
            received += chunk.length;
            if (received > MAX_BODY_BYTES) { upstream.destroy(); plain(res, 413, "Request body too large."); req.destroy(); }
        });
        res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
        req.pipe(upstream);
    } catch (error) {
        console.error("[INGRESS]", error.message);
        plain(res, 500, "Routing error.");
    }
}

function rejectUpgrade(socket, status, message) {
    if (!socket.destroyed) {
        socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        socket.destroy();
    }
}

async function handleUpgrade(req, socket, head) {
    try {
        const target = await ingress.resolveHost(req.headers.host);
        if (!target.port) return rejectUpgrade(socket, target.status, target.message.replace(/[\r\n]/g, " "));
        if (limited(clientAddress(req), ingress.slugFromHost(req.headers.host))) return rejectUpgrade(socket, 429, "Too Many Requests");
        const upstream = net.connect(target.port, "127.0.0.1");
        upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy());
        upstream.on("error", () => rejectUpgrade(socket, 502, "Bad Gateway"));
        upstream.on("connect", () => {
            upstream.setTimeout(0);
            const headers = upstreamHeaders(req, true);
            let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
            for (const [name, value] of Object.entries(headers)) {
                for (const item of [].concat(value)) raw += `${name}: ${String(item).replace(/[\r\n]/g, " ")}\r\n`;
            }
            upstream.write(raw + "\r\n");
            if (head && head.length) upstream.write(head);
            socket.pipe(upstream);
            upstream.pipe(socket);
        });
        socket.on("error", () => upstream.destroy());
        socket.on("close", () => upstream.destroy());
        upstream.on("close", () => socket.destroy());
    } catch (error) {
        console.error("[INGRESS]", error.message);
        rejectUpgrade(socket, 500, "Internal Server Error");
    }
}

module.exports = { middleware, handleUpgrade };
