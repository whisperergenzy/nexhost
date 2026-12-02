const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const { sendSupportTicketEmails, sendAccountStatusEmail } = require("../services/email.service");
const runtimeManager = require("../runtimes");
const botLifecycleLock = require("../middleware/bot-lifecycle-lock");

const categories = [
    "technical",
    "account",
    "billing",
    "deployment",
    "other"
];

const priorities = ["low", "normal", "high", "urgent"];

async function createTicket(req, res) {
    try {
        const { subject, message, category, priority } = req.body || {};

        if (
            typeof subject !== "string" ||
            typeof message !== "string" ||
            subject.trim().length < 5 ||
            subject.trim().length > 120 ||
            message.trim().length < 10 ||
            message.trim().length > 5000 ||
            !categories.includes(category) ||
            !priorities.includes(priority)
        ) {
            return res.status(400).json({
                success: false,
                message: "Please provide valid ticket details."
            });
        }

        const id = crypto.randomUUID();
        const userMessageId = crypto.randomUUID();

        const user = await withTransaction(async client => {
            await client.query(
                `INSERT INTO support_tickets
                    (id, user_id, subject, category, priority)
                 VALUES ($1, $2, $3, $4, $5)`,
                [id, req.user.id, subject.trim(), category, priority]
            );

            await client.query(
                `INSERT INTO support_messages
                    (id, ticket_id, sender_id, message)
                 VALUES ($1, $2, $3, $4)`,
                [userMessageId, id, req.user.id, message.trim()]
            );

            const result = await client.query(
                "SELECT email FROM users WHERE id = $1",
                [req.user.id]
            );
            return result.rows[0] || null;
        });

        if (user?.email) {
            try {
                await sendSupportTicketEmails({
                    id,
                    subject: subject.trim(),
                    message: message.trim(),
                    category,
                    priority,
                    userEmail: user.email
                });
                console.log(`[SUPPORT] Ticket emails sent: ${id}`);
            } catch (emailError) {
                console.error(`[SUPPORT EMAIL] Ticket ${id}:`, emailError.message);
            }
        }

        return res.status(201).json({
            success: true,
            message: "Support ticket submitted successfully.",
            ticket: { id }
        });
    } catch (error) {
        console.error("[SUPPORT CREATE]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to submit support ticket."
        });
    }
}

async function listTickets(req, res) {
    try {
        const isAdmin = req.user.role === "admin";
        const result = isAdmin
            ? await query(`
                SELECT t.*, u.email AS user_email,
                    (SELECT COUNT(*)::int FROM support_messages m
                     WHERE m.ticket_id = t.id) AS message_count
                FROM support_tickets t
                JOIN users u ON u.id = t.user_id
                ORDER BY t.updated_at DESC
            `)
            : await query(`
                SELECT t.*,
                    (SELECT COUNT(*)::int FROM support_messages m
                     WHERE m.ticket_id = t.id) AS message_count
                FROM support_tickets t
                WHERE t.user_id = $1
                ORDER BY t.updated_at DESC
            `, [req.user.id]);

        return res.json({ success: true, tickets: result.rows });
    } catch (error) {
        console.error("[SUPPORT LIST]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to load support tickets."
        });
    }
}

async function getTicket(req, res) {
    try {
        const isAdmin = req.user.role === "admin";
        const result = isAdmin
            ? await query(`
                SELECT t.*, u.email AS user_email
                FROM support_tickets t
                JOIN users u ON u.id = t.user_id
                WHERE t.id = $1
            `, [req.params.id])
            : await query(`
                SELECT *
                FROM support_tickets
                WHERE id = $1 AND user_id = $2
            `, [req.params.id, req.user.id]);

        const ticket = result.rows[0];
        if (!ticket) {
            return res.status(404).json({
                success: false,
                message: "Support ticket not found."
            });
        }

        const messagesResult = await query(`
            SELECT m.id, m.message, m.created_at,
                   u.email AS sender_email, u.role AS sender_role
            FROM support_messages m
            JOIN users u ON u.id = m.sender_id
            WHERE m.ticket_id = $1
            ORDER BY m.created_at ASC
        `, [ticket.id]);

        return res.json({
            success: true,
            ticket,
            messages: messagesResult.rows
        });
    } catch (error) {
        console.error("[SUPPORT DETAIL]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to load ticket."
        });
    }
}

async function replyTicket(req, res) {
    try {
        const { message } = req.body || {};

        if (
            typeof message !== "string" ||
            message.trim().length < 1 ||
            message.trim().length > 5000
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a message of up to 5000 characters."
            });
        }

        const result = await withTransaction(async client => {
            const ticketResult = req.user.role === "admin"
                ? await client.query(
                    "SELECT * FROM support_tickets WHERE id = $1 FOR UPDATE",
                    [req.params.id]
                )
                : await client.query(
                    "SELECT * FROM support_tickets WHERE id = $1 AND user_id = $2 FOR UPDATE",
                    [req.params.id, req.user.id]
                );

            const ticket = ticketResult.rows[0];
            if (!ticket) return { kind: "missing" };
            if (ticket.status === "closed") return { kind: "closed" };

            await client.query(`
                INSERT INTO support_messages
                    (id, ticket_id, sender_id, message)
                VALUES ($1, $2, $3, $4)
            `, [crypto.randomUUID(), ticket.id, req.user.id, message.trim()]);

            const nextStatus = req.user.role === "admin" ? "in_progress" : "open";
            await client.query(`
                UPDATE support_tickets
                SET status = $1, updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
            `, [nextStatus, ticket.id]);

            return { kind: "success" };
        });

        if (result.kind === "missing") {
            return res.status(404).json({
                success: false,
                message: "Support ticket not found."
            });
        }
        if (result.kind === "closed") {
            return res.status(400).json({
                success: false,
                message: "This ticket is closed."
            });
        }

        return res.status(201).json({
            success: true,
            message: "Reply submitted successfully."
        });
    } catch (error) {
        console.error("[SUPPORT REPLY]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to send reply."
        });
    }
}

async function updateTicketStatus(req, res) {
    try {
        if (req.user.role !== "admin") {
            return res.status(403).json({
                success: false,
                message: "Administrator access required."
            });
        }

        const { status } = req.body || {};
        if (!["open", "in_progress", "resolved", "closed"].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Invalid ticket status."
            });
        }

        const result = await query(`
            UPDATE support_tickets
            SET status = $1, updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
        `, [status, req.params.id]);

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                message: "Support ticket not found."
            });
        }

        return res.json({
            success: true,
            message: "Ticket status updated."
        });
    } catch (error) {
        console.error("[SUPPORT STATUS]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to update ticket status."
        });
    }
}


async function banCustomer(req, res) {
    try {
        if (req.user.role !== "admin") {
            return res.status(403).json({ success: false, message: "Administrator access required." });
        }
        const targetId = req.params.id;
        if (!targetId || targetId === req.user.id) {
            return res.status(400).json({ success: false, message: "You cannot ban your own administrator account." });
        }
        const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
        const result = await withTransaction(async client => {
            const target = await client.query("SELECT id, role FROM users WHERE id = $1 FOR UPDATE", [targetId]);
            if (!target.rows[0]) return { kind: "missing" };
            if (target.rows[0].role === "admin") return { kind: "admin" };
            await client.query(
                "UPDATE users SET banned_at = CURRENT_TIMESTAMP, banned_reason = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                [targetId, reason || null]
            );
            await client.query(
                "UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND revoked_at IS NULL",
                [targetId]
            );
            await client.query(`
                UPDATE server_provisioning_jobs
                SET status = 'failed', last_error = 'Account suspended by an administrator',
                    locked_at = NULL, locked_by = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE owner_id = $1 AND status = 'queued'
            `, [targetId]);
            await client.query(`
                UPDATE servers
                SET status = 'failed', progress = 0,
                    status_message = 'Account suspended by an administrator',
                    failure_message = 'Account suspended by an administrator',
                    updated_at = CURRENT_TIMESTAMP
                WHERE owner_id = $1 AND status IN ('queued', 'provisioning', 'installing')
            `, [targetId]);
            await client.query(`
                UPDATE server_notification_attempts
                SET status = 'failed', last_error = 'Account suspended by an administrator',
                    updated_at = CURRENT_TIMESTAMP
                WHERE server_id IN (SELECT id FROM servers WHERE owner_id = $1)
                  AND status IN ('queued', 'failed')
            `, [targetId]);
            const bots = await client.query(
                "SELECT id FROM bots WHERE owner_id = $1 ORDER BY created_at, id",
                [targetId]
            );
            return { kind: "success", bots: bots.rows };
        });
        if (result.kind === "missing") return res.status(404).json({ success: false, message: "User not found." });
        if (result.kind === "admin") return res.status(409).json({ success: false, message: "Administrator accounts cannot be banned here." });

        let serversPendingStop = 0;
        for (const bot of result.bots || []) {
            const release = botLifecycleLock.acquire(bot.id);
            if (!release) {
                serversPendingStop++;
                continue;
            }
            try {
                await runtimeManager.stopBot(bot.id, targetId);
                await query(
                    "UPDATE servers SET status = 'stopped', status_message = 'Account suspended by an administrator', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND owner_id = $2",
                    [bot.id, targetId]
                );
            } catch (stopError) {
                serversPendingStop++;
                console.error("[OWNER BAN SERVER STOP]", bot.id, stopError.message);
            } finally {
                try { release(); } catch {}
            }
        }

        return res.json({
            success: true,
            serversPendingStop,
            message: serversPendingStop
                ? `User banned and sessions revoked. ${serversPendingStop} server(s) could not be stopped immediately.`
                : "User banned, all active sessions revoked, and hosted servers stopped."
        });
    } catch (error) {
        console.error("[OWNER BAN USER]", error.message);
        return res.status(500).json({ success: false, message: "Unable to ban this user." });
    }
}

async function unbanCustomer(req, res) {
    try {
        if (req.user.role !== "admin") {
            return res.status(403).json({ success: false, message: "Administrator access required." });
        }
        const result = await query(
            "UPDATE users SET banned_at = NULL, banned_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND banned_at IS NOT NULL",
            [req.params.id]
        );
        if (!result.rowCount) return res.status(404).json({ success: false, message: "Banned user not found." });
        return res.json({ success: true, message: "User unbanned. They can sign in again." });
    } catch (error) {
        console.error("[OWNER UNBAN USER]", error.message);
        return res.status(500).json({ success: false, message: "Unable to unban this user." });
    }
}

async function deleteCustomer(req, res) {
    try {
        if (req.user.role !== "admin") {
            return res.status(403).json({ success: false, message: "Administrator access required." });
        }
        if (!req.params.id || req.params.id === req.user.id) {
            return res.status(400).json({ success: false, message: "You cannot delete your own administrator account here." });
        }
        if (req.body?.confirmation !== "DELETE") {
            return res.status(400).json({ success: false, message: "Type DELETE in the confirmation field to permanently remove this account." });
        }
        const target = await query("SELECT role FROM users WHERE id = $1", [req.params.id]);
        if (!target.rowCount) return res.status(404).json({ success: false, message: "User not found." });
        if (target.rows[0].role === "admin") {
            return res.status(409).json({ success: false, message: "Administrator accounts are protected from deletion here." });
        }
        const result = await require("../services/account-deletion.service").deleteAccount({
            userId: req.params.id,
            confirmation: "DELETE",
            skipPasswordVerification: true
        });
        return res.json({
            success: true,
            message: result.cleanupPending
                ? "User account deleted. Some temporary storage cleanup remains pending."
                : "User account and hosted resources deleted.",
            cleanupPending: result.cleanupPending,
            deletedServers: result.deletedBots
        });
    } catch (error) {
        const status = error.code === "ACCOUNT_DELETE_NOT_FOUND" ? 404
            : error.code === "ACCOUNT_DELETE_LAST_ADMIN" || error.code === "ACCOUNT_DELETE_PENDING" ? 409
            : error.code === "ACCOUNT_DELETE_BOT_BUSY" || error.code === "ACCOUNT_DELETE_CLEANUP_FAILED" ? 409
            : 500;
        console.error("[OWNER DELETE USER]", error.message);
        return res.status(status).json({
            success: false,
            message: error.message || "Unable to safely delete this user account."
        });
    }
}

async function getOwnerDashboard(req, res) {
    try {
        if (req.user.role !== "admin") {
            return res.status(403).json({
                success: false,
                message: "Administrator access required."
            });
        }

        const [statisticsResult, customerStatsResult, customersResult, ticketsResult] =
            await Promise.all([
                query(`
                    SELECT
                        COUNT(*)::int AS total_tickets,
                        COUNT(*) FILTER (WHERE status = 'open')::int AS open_tickets,
                        COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress_tickets,
                        COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved_tickets,
                        COUNT(*) FILTER (WHERE status = 'closed')::int AS closed_tickets
                    FROM support_tickets
                `),
                query("SELECT COUNT(*)::int AS total_customers FROM users"),
                query(`
                    SELECT
                        u.id,
                        u.username,
                        u.email,
                        u.role,
                        u.banned_at,
                        u.banned_reason,
                        u.created_at,
                        COUNT(t.id)::int AS ticket_count
                    FROM users u
                    LEFT JOIN support_tickets t ON t.user_id = u.id
                    GROUP BY u.id
                    ORDER BY u.created_at DESC, u.id
                `),
                query(`
                    SELECT
                        t.*,
                        u.email AS user_email,
                        (SELECT COUNT(*)::int FROM support_messages m
                         WHERE m.ticket_id = t.id) AS message_count
                    FROM support_tickets t
                    JOIN users u ON u.id = t.user_id
                    ORDER BY t.updated_at DESC
                    LIMIT 20
                `)
            ]);

        return res.json({
            success: true,
            statistics: {
                ...statisticsResult.rows[0],
                total_customers: customerStatsResult.rows[0].total_customers
            },
            customers: customersResult.rows,
            recentTickets: ticketsResult.rows
        });
    } catch (error) {
        console.error("[OWNER DASHBOARD]", error.message);
        return res.status(500).json({
            success: false,
            message: "Unable to load Owner Dashboard."
        });
    }
}

module.exports = {
    createTicket,
    listTickets,
    getTicket,
    replyTicket,
    updateTicketStatus,
    getOwnerDashboard,
    banCustomer,
    unbanCustomer,
    deleteCustomer
};
