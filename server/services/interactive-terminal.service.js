const crypto = require("node:crypto");
const { findSession } = require("./auth.service");
const manager = require("./process-manager");

const MAX_FRAME_BYTES = 64 * 1024;
const activeBots = new Set();

function frame(opcode, payload = Buffer.alloc(0)) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    let header;
    if (body.length < 126) {
        header = Buffer.from([0x80 | opcode, body.length]);
    } else if (body.length <= 0xffff) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(body.length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(body.length), 2);
    }
    return Buffer.concat([header, body]);
}

function reject(socket, status, message) {
    if (!socket.destroyed) {
        socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        socket.destroy();
    }
}

function attachInteractiveTerminal(server) {
    server.on("upgrade", (req, socket) => {
        // Public application hostnames are handled by the ingress proxy.
        if (require("./ingress.service").isAppHost(req.headers.host)) return;
        let url;
        try {
            url = new URL(req.url, "http://localhost");
        } catch {
            return reject(socket, 400, "Bad Request");
        }

        const match = url.pathname.match(/^\/api\/bots\/([0-9a-f-]{36})\/terminal\/ws$/i);
        if (!match) return reject(socket, 404, "Not Found");

        const origin = req.headers.origin;
        if (origin) {
            try {
                if (new URL(origin).host !== req.headers.host) {
                    return reject(socket, 403, "Forbidden");
                }
            } catch {
                return reject(socket, 403, "Forbidden");
            }
        }

        const key = req.headers["sec-websocket-key"];
        if (
            req.headers.upgrade?.toLowerCase() !== "websocket" ||
            req.headers["sec-websocket-version"] !== "13" ||
            typeof key !== "string"
        ) {
            return reject(socket, 400, "Bad Request");
        }

        const accept = crypto.createHash("sha1")
            .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
            .digest("base64");
        socket.write(
            "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
        );

        const botId = match[1];
        let buffer = Buffer.alloc(0);
        let child = null;
        let authenticated = false;
        let closed = false;
        let authTimer;

        function send(value) {
            if (closed || socket.destroyed) return;
            socket.write(frame(1, JSON.stringify(value)));
        }

        function cleanup() {
            if (closed) return;
            closed = true;
            clearTimeout(authTimer);
            if (authenticated) activeBots.delete(botId);
            if (child && !child.killed) child.kill("SIGHUP");
            child = null;
        }

        function close(code = 1000, reason = "") {
            if (!socket.destroyed) {
                const text = Buffer.from(String(reason).slice(0, 100));
                const payload = Buffer.alloc(2 + text.length);
                payload.writeUInt16BE(code, 0);
                text.copy(payload, 2);
                socket.write(frame(8, payload));
                socket.end();
            }
            cleanup();
        }

        async function handleMessage(message) {
            let data;
            try {
                data = JSON.parse(message.toString("utf8"));
            } catch {
                send({ type: "error", message: "Invalid terminal message." });
                return;
            }

            if (!authenticated) {
                if (data.type !== "auth" || typeof data.token !== "string" || !/^[a-f0-9]{64}$/i.test(data.token)) {
                    close(1008, "Authentication required");
                    return;
                }
                const session = await findSession(data.token);
                if (!session || session.deletion_pending || session.banned_at) {
                    close(1008, "Session expired");
                    return;
                }
                clearTimeout(authTimer);
                if (closed || socket.destroyed) return;
                if (activeBots.has(botId)) {
                    send({ type: "error", message: "A terminal session is already open for this bot." });
                    close(1013, "Terminal already in use");
                    return;
                }

                activeBots.add(botId);
                try {
                    child = await manager.openBotTerminalSession(botId, session.user_id);
                } catch (error) {
                    activeBots.delete(botId);
                    send({ type: "error", message: error.message || "Unable to open terminal." });
                    close(1011, "Unable to open terminal");
                    return;
                }

                if (closed || socket.destroyed) {
                    activeBots.delete(botId);
                    child.kill("SIGHUP");
                    child = null;
                    return;
                }
                authenticated = true;
                send({ type: "ready", botId, cwd: "/app" });

                child.stdout.on("data", chunk => send({ type: "output", data: chunk.toString("utf8") }));
                child.stderr.on("data", chunk => send({ type: "output", data: chunk.toString("utf8") }));
                child.on("error", error => {
                    send({ type: "error", message: error.message || "Terminal process failed." });
                    close(1011, "Terminal process failed");
                });
                child.on("close", (code, signal) => {
                    send({ type: "exit", code, signal });
                    close(1000, "Shell exited");
                });
                return;
            }

            if (data.type === "input" && typeof data.data === "string" && data.data.length <= 8192) {
                if (child?.stdin?.writable) child.stdin.write(data.data);
                return;
            }
            if (data.type === "close") close();
        }

        function consume(chunk) {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 2 && !closed) {
                const first = buffer[0];
                const second = buffer[1];
                const opcode = first & 0x0f;
                const masked = Boolean(second & 0x80);
                let length = second & 0x7f;
                let offset = 2;

                if (!masked) return close(1002, "Client frames must be masked");
                if (length === 126) {
                    if (buffer.length < 4) return;
                    length = buffer.readUInt16BE(2);
                    offset = 4;
                } else if (length === 127) {
                    if (buffer.length < 10) return;
                    const large = buffer.readBigUInt64BE(2);
                    if (large > BigInt(MAX_FRAME_BYTES)) return close(1009, "Frame too large");
                    length = Number(large);
                    offset = 10;
                }
                if (length > MAX_FRAME_BYTES) return close(1009, "Frame too large");
                if (buffer.length < offset + 4 + length) return;

                const mask = buffer.subarray(offset, offset + 4);
                offset += 4;
                const payload = Buffer.from(buffer.subarray(offset, offset + length));
                for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
                buffer = buffer.subarray(offset + length);

                if (opcode === 8) return close();
                if (opcode === 9) {
                    socket.write(frame(10, payload));
                    continue;
                }
                if (opcode !== 1) return close(1003, "Text messages only");
                handleMessage(payload).catch(error => {
                    send({ type: "error", message: error.message || "Terminal error." });
                    close(1011, "Terminal error");
                });
            }
        }

        authTimer = setTimeout(() => close(1008, "Authentication timeout"), 10000);
        socket.on("data", consume);
        socket.on("error", cleanup);
        socket.on("close", cleanup);
        socket.on("end", cleanup);
        if (req.head?.length) consume(req.head);
    });
}

module.exports = attachInteractiveTerminal;
