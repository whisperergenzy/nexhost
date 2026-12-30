const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");
const h = require("./helpers/git-deploy-harness");

process.env.NEXHOST_INGRESS_ENABLED = "true";
process.env.NEXHOST_APPS_DOMAIN = "apps.example.test";

// Loaded after the harness has pointed DATABASE_URL at its temporary schema.
let ingress;

const skip = !h.enabled && "Requires POSTGRES_INTEGRATION=true and a disposable DATABASE_URL";
let env, proxy, panel;
const upstreams = [];
const openSockets = new Set();
function track(server) {
    server.on("connection", socket => { openSockets.add(socket); socket.on("close", () => openSockets.delete(socket)); });
    return server;
}

async function makeServer({ type = "web", paid = true, botStatus = "running", name }) {
    const fx = await h.createServerFixture(env.postgres, { botStatus });
    await env.postgres.query("UPDATE servers SET application_type = $1, name = $2 WHERE id = $3", [type, name || `site-${fx.botId.slice(0, 8)}`, fx.botId]);
    if (paid) {
        await env.postgres.query(
            `INSERT INTO server_subscriptions (id, user_id, server_id, product_id, status, currency, amount_minor)
             VALUES ($1, $2, $3, 'premium-server-starter', 'active', 'XAF', 600)`,
            [crypto.randomUUID(), fx.userId, fx.botId]
        );
    }
    return fx;
}

// A tiny stand-in for the customer's application, listening where NEXHOST published its port.
async function startUpstream() {
    const server = track(http.createServer((req, res) => {
        let body = ""; req.on("data", c => body += c);
        req.on("end", () => {
            res.setHeader("X-Powered-By", "tenant");
            res.end(JSON.stringify({ path: req.url, method: req.method, body, host: req.headers.host, xff: req.headers["x-forwarded-for"], proto: req.headers["x-forwarded-proto"], fwdHost: req.headers["x-forwarded-host"] }));
        });
    }));
    server.on("upgrade", (req, socket) => {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        socket.on("data", data => socket.write("echo:" + data.toString()));
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    upstreams.push(server);
    return server.address().port;
}

async function publishAndGet(fx) {
    const publish = await ingress.preparePublish(fx.botId);
    if (publish) await env.postgres.query("UPDATE servers SET host_port = $1 WHERE id = $2", [await startUpstream(), fx.botId]);
    ingress.clearCache();
    return publish;
}

function request(host, path = "/", method = "GET", body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: panel, path, method, headers: { Host: host, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) } }, res => {
            let data = ""; res.on("data", c => data += c); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on("error", reject);
        req.end(body);
    });
}

test.before(async () => {
    if (!h.enabled) return;
    env = await h.setupEnvironment();
    ingress = require("../server/services/ingress.service");
    const proxyModule = require("../server/ingress/proxy");
    const express = require("express");
    const app = express();
    app.disable("x-powered-by");
    app.use(proxyModule.middleware);
    app.use((req, res) => res.status(200).send("panel"));
    proxy = track(http.createServer(app));
    proxy.on("upgrade", (req, socket, head) => { if (ingress.isAppHost(req.headers.host)) proxyModule.handleUpgrade(req, socket, head); else socket.destroy(); });
    await new Promise(r => proxy.listen(0, "127.0.0.1", r));
    panel = proxy.address().port;

});
test.after(async () => {
    // Keep-alive and upgraded sockets would otherwise hold the servers open.
    http.globalAgent.destroy();
    for (const socket of openSockets) socket.destroy();
    for (const server of [proxy, ...upstreams]) {
        if (!server) continue;
        server.closeAllConnections?.();
        server.close();
    }
    if (env) await env.teardown();
});

test("a paid, running web server is reachable on its own name", { skip }, async () => {
    const fx = await makeServer({ name: "Shop Front" });
    const publish = await publishAndGet(fx);
    assert.ok(publish.hostPort >= 20000 && publish.hostPort <= 29999);
    assert.equal(publish.containerPort, 8080);
    const { rows } = await env.postgres.query("SELECT public_slug FROM servers WHERE id = $1", [fx.botId]);
    assert.equal(rows[0].public_slug, "shop-front");

    const res = await request("shop-front.apps.example.test", "/hello?x=1", "POST", "ping");
    assert.equal(res.status, 200);
    const seen = JSON.parse(res.body);
    assert.deepEqual([seen.path, seen.method, seen.body], ["/hello?x=1", "POST", "ping"]);
    assert.equal(seen.fwdHost, "shop-front.apps.example.test");
    assert.ok(seen.xff);
    assert.equal(res.headers["x-powered-by"], undefined, "tenant framework headers are not passed on");
});

test("websocket upgrades pass through to the application", { skip }, async () => {
    const fx = await makeServer({ name: "Chat Room" });
    await publishAndGet(fx);
    const reply = await new Promise((resolve, reject) => {
        const socket = net.connect(panel, "127.0.0.1", () => {
            socket.write("GET /ws HTTP/1.1\r\nHost: chat-room.apps.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: abc\r\n\r\n");
            let sent = false, text = "";
            socket.on("data", chunk => {
                text += chunk.toString();
                if (!sent && text.includes("101")) { sent = true; socket.write("hi"); }
                if (text.includes("echo:hi")) { socket.destroy(); resolve(text); }
            });
        });
        socket.on("error", reject);
        setTimeout(() => reject(new Error("no websocket echo")), 4000);
    });
    assert.match(reply, /101 Switching Protocols/);
});

test("free servers, bots, stopped servers and strangers are not published", { skip }, async () => {
    const free = await makeServer({ paid: false, name: "Free Site" });
    assert.equal(await ingress.preparePublish(free.botId), null, "free servers get no address");
    const bot = await makeServer({ type: "bot", name: "Just A Bot" });
    assert.equal(await ingress.preparePublish(bot.botId), null, "bots stay private");
    ingress.clearCache();
    assert.equal((await request("free-site.apps.example.test")).status, 404);
    assert.equal((await request("nobody-here.apps.example.test")).status, 404);

    const stopped = await makeServer({ botStatus: "stopped", name: "Sleeping Site" });
    await publishAndGet(stopped);
    assert.equal((await request("sleeping-site.apps.example.test")).status, 503);

    assert.equal((await request("panel.example.test")).body.trim(), "panel", "other hosts fall through to the panel");
});

test("the owner can switch the address off and change the port", { skip }, async () => {
    const fx = await makeServer({ name: "Toggle Site" });
    await publishAndGet(fx);
    assert.equal((await request("toggle-site.apps.example.test")).status, 200);

    await ingress.update(fx.botId, fx.userId, { publicEnabled: false });
    assert.equal((await request("toggle-site.apps.example.test")).status, 404);
    assert.equal(await ingress.preparePublish(fx.botId), null);

    await ingress.update(fx.botId, fx.userId, { publicEnabled: true, appPort: 3000 });
    const again = await ingress.preparePublish(fx.botId);
    assert.equal(again.containerPort, 3000);

    await assert.rejects(ingress.update(fx.botId, fx.userId, { appPort: 80 }), /1024 and 65535/);
    assert.equal(await ingress.update(fx.botId, crypto.randomUUID(), { appPort: 4000 }), null, "other accounts cannot change it");
});

test("names and ports never collide between servers", { skip }, async () => {
    const a = await makeServer({ name: "Twin Site" });
    const b = await makeServer({ name: "Twin Site" });
    const pa = await ingress.preparePublish(a.botId);
    const pb = await ingress.preparePublish(b.botId);
    assert.notEqual(pa.slug, pb.slug);
    assert.notEqual(pa.hostPort, pb.hostPort);
    assert.deepEqual(await ingress.preparePublish(a.botId), pa, "the same server keeps its name and port");
});
