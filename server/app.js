const express = require("express");
const helmet = require("helmet");
const path = require("node:path");

const { apiLimiter } = require("./middleware/rate-limit");
const { query } = require("../database/postgres");

const app = express();

const authRoutes = require("./routes/auth.routes");
const botRoutes = require("./routes/bot.routes");
const supportRoutes = require("./routes/support.routes");
const serverRoutes = require("./routes/server.routes");

app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "1mb" }));
app.use("/api", apiLimiter);
app.use(express.static(path.resolve(__dirname, "../public")));

app.get("/reset-password", (req, res) => {
    res.sendFile(path.resolve(__dirname, "../public/index.html"));
});

app.get("/console", (req, res) => {
    res.sendFile(path.resolve(__dirname, "../public/console.html"));
});

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        message: "NEXHOST API is running",
        timestamp: new Date().toISOString()
    });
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
app.use("/api/support", supportRoutes);

module.exports = app;
