const { query } = require("../../database/postgres");

async function createNotification({ ownerId, serverId = null, serverName = "Server", title, message = "", severity = "info" }) {
    try {
        await query(
            `INSERT INTO dashboard_notifications
                (owner_id, server_id, server_name, title, message, severity)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
                ownerId,
                serverId || null,
                String(serverName || "Server").slice(0, 80),
                String(title || "Hosting update").slice(0, 160),
                String(message || "").slice(0, 500),
                ["success", "warning", "error"].includes(severity) ? severity : "info"
            ]
        );
    } catch (error) {
        // Notification delivery must never break a successful hosting action.
        console.error("[DASHBOARD NOTIFICATION]", error.message);
    }
}

module.exports = { createNotification };
