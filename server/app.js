const express = require("express");
const helmet = require("helmet");
const path = require("node:path");

const { apiLimiter, resolveLimitUser } = require("./middleware/rate-limit");
const { query } = require("../database/postgres");

const app = express();
// Behind one trusted proxy (for example a Cloudflare tunnel), Express reads the client
// address from X-Forwarded-For. Only enabled when NEXHOST_TRUST_PROXY is exactly "true".
app.set("trust proxy", process.env.NEXHOST_TRUST_PROXY === "true" ? 1 : false);

const authRoutes = require("./routes/auth.routes");
const botRoutes = require("./routes/bot.routes");
const supportRoutes = require("./routes/support.routes");
const serverRoutes = require("./routes/server.routes");
const resourceHistoryRoutes = require("./routes/resource-history.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const billingRoutes = require("./routes/billing.routes");
const webhookRoutes = require("./routes/webhook.routes");

app.disable("x-powered-by");
// Requests for <name>.<apps domain> go to that server's application before any panel middleware.
app.use(require("./ingress/proxy").middleware);
app.use(helmet());
// Webhooks need the raw request body for signature verification, so they are
// mounted before the global JSON parser.
app.use("/api/webhooks", webhookRoutes);
app.use(express.json({ limit: "1mb" }));
app.use("/api", resolveLimitUser, apiLimiter);
app.use(express.static(path.resolve(__dirname, "../public")));

for (const page of ["terms", "privacy", "acceptable-use"]) {
    app.get("/" + page, (req, res) => {
        res.sendFile(path.resolve(__dirname, "../public/legal/" + page + ".html"));
    });
}

app.get("/reset-password", (req, res) => {
    res.sendFile(path.resolve(__dirname, "../public/index.html"));
});

app.get("/console", (req, res) => {
    res.sendFile(path.resolve(__dirname, "../public/console.html"));
});

app.get("/api/support/contact", (req, res) => {
    const email = process.env.SUPPORT_EMAIL || process.env.IMAP_USER || null;
    if (!email) {
        return res.status(503).json({ success: false, message: "Support email is not configured yet." });
    }
    return res.json({ success: true, email });
});

app.get("/api/health", async (req, res) => {
    try {
        await query("SELECT 1 AS connected");
        return res.json({
            success: true,
            message: "NEXHOST API and PostgreSQL are healthy",
            timestamp: new Date().toISOString()
        });
    } catch {
        return res.status(503).json({
            success: false,
            message: "NEXHOST database is unavailable",
            timestamp: new Date().toISOString()
        });
    }
});

app.use("/api/auth", authRoutes);
app.use("/api/bots", botRoutes);
app.use("/api/servers", serverRoutes);
app.use("/api/resource-history", resourceHistoryRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/support", supportRoutes);

module.exports = app;
