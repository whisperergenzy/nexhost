const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");
const crypto = require("node:crypto");
const { db } = require("../../database/db");
const {
    sendSupportReplyNotification
} = require("./email.service");

const POLL_INTERVAL = 60000;
const LOOKBACK_DAYS = 30;

let running = false;
let timer = null;
let activeClient = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getAddressList(value) {
    if (!value) return [];

    return value.value
        ? value.value.map(item => item.address?.toLowerCase()).filter(Boolean)
        : [];
}

function getTicketId(subject) {
    const match = subject.match(
        /\[NEXHOST-TICKET:([0-9a-f-]{36})\]/i
    );

    return match ? match[1] : null;
}

async function processMailbox(client, mailboxPath) {
    const lock = await client.getMailboxLock(mailboxPath);

    try {
        const uidValidity = String(client.mailbox.uidValidity);

        const since = new Date(
            Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000
        );

        const uids = await client.search({ since }, { uid: true });

        if (!uids || !uids.length) return;

        for await (const item of client.fetch(
            uids.join(","),
            { uid: true, envelope: true, source: true },
            { uid: true }
        )) {
            if (!item.source) continue;

            let parsed;

            try {
                parsed = await simpleParser(item.source);
            } catch (error) {
                console.error("[SUPPORT IMAP] Email parsing failed:", error.message);
                continue;
            }

            const ticketId = getTicketId(parsed.subject || "");

            if (!ticketId) continue;

            const ticket = db.prepare(`
                SELECT
                    t.id,
                    t.subject,
                    t.user_id,
                    t.status,
                    u.email AS user_email
                FROM support_tickets t
                JOIN users u ON u.id = t.user_id
                WHERE t.id = ?
            `).get(ticketId);

            if (!ticket) continue;

            const supportEmail = process.env.SUPPORT_EMAIL ||
                process.env.IMAP_USER;

            const from = getAddressList(parsed.from)[0];
            const to = [
                ...getAddressList(parsed.to),
                ...getAddressList(parsed.cc)
            ];

            const isInbox = mailboxPath === "INBOX";

            let senderId;
            let isCustomerReply = false;

            if (isInbox) {
                if (
                    !from ||
                    from !== ticket.user_email.toLowerCase() ||
                    !to.includes(supportEmail.toLowerCase())
                ) {
                    continue;
                }

                senderId = ticket.user_id;
                isCustomerReply = true;
            } else {
                if (
                    !from ||
                    from !== supportEmail.toLowerCase() ||
                    !to.includes(ticket.user_email.toLowerCase())
                ) {
                    continue;
                }

                const admin = db.prepare(`
                    SELECT id FROM users
                    WHERE role = 'admin'
                    ORDER BY created_at ASC
                    LIMIT 1
                `).get();

                if (!admin) {
                    console.error("[SUPPORT IMAP] No admin account found.");
                    continue;
                }

                senderId = admin.id;
            }

            const message = (parsed.text || "").trim();

            if (!message) continue;

            const messageId = parsed.messageId ||
                `${mailboxPath}:${uidValidity}:${item.uid}`;

            const eventId = crypto.randomUUID();

            try {
                db.exec("BEGIN IMMEDIATE");

                db.prepare(`
                    INSERT INTO support_email_events
                    (id, message_id, mailbox, uid_validity, uid, ticket_id)
                    VALUES (?, ?, ?, ?, ?, ?)
                `).run(
                    eventId,
                    `${messageId}:${mailboxPath}`,
                    mailboxPath,
                    uidValidity,
                    item.uid,
                    ticketId
                );

                db.prepare(`
                    INSERT INTO support_messages
                    (id, ticket_id, sender_id, message)
                    VALUES (?, ?, ?, ?)
                `).run(
                    crypto.randomUUID(),
                    ticketId,
                    senderId,
                    message
                );

                db.prepare(`
                    UPDATE support_tickets
                    SET status = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                `).run(
                    isCustomerReply ? "open" : "in_progress",
                    ticketId
                );

                db.exec("COMMIT");

                console.log(
                    `[SUPPORT IMAP] Imported ${isCustomerReply ? "customer" : "admin"} reply for ${ticketId}`
                );

                if (isCustomerReply) {
                    try {
                        await sendSupportReplyNotification(
                            ticket,
                            from,
                            message
                        );
                    } catch (error) {
                        console.error(
                            "[SUPPORT IMAP] Admin notification failed:",
                            error.message
                        );
                    }
                }
            } catch (error) {
                try {
                    db.exec("ROLLBACK");
                } catch {}

                if (
                    !String(error.message).includes("UNIQUE constraint failed")
                ) {
                    console.error("[SUPPORT IMAP] Import failed:", error.message);
                }
            }
        }
    } finally {
        lock.release();
    }
}

async function pollMailbox() {
    const client = new ImapFlow({
        host: process.env.IMAP_HOST,
        port: Number(process.env.IMAP_PORT || 993),
        secure: true,
        auth: {
            user: process.env.IMAP_USER,
            pass: process.env.IMAP_PASS
        },
        logger: false
    });

    activeClient = client;

    try {
        await client.connect();

        const folders = await client.list();

        const inbox = folders.find(folder =>
            folder.specialUse === "\\Inbox" || folder.path === "INBOX"
        );

        const sent = folders.find(folder =>
            folder.specialUse === "\\Sent"
        );

        if (inbox) {
            await processMailbox(client, inbox.path);
        }

        if (sent) {
            await processMailbox(client, sent.path);
        }
    } finally {
        activeClient = null;

        try {
            await client.logout();
        } catch {}
    }
}

async function pollLoop() {
    while (running) {
        try {
            await pollMailbox();
        } catch (error) {
            console.error("[SUPPORT IMAP] Poll failed:", error.message);
        }

        if (running) {
            await sleep(POLL_INTERVAL);
        }
    }
}

function startSupportEmailListener() {
    if (running) return;

    if (
        !process.env.IMAP_HOST ||
        !process.env.IMAP_USER ||
        !process.env.IMAP_PASS
    ) {
        console.error("[SUPPORT IMAP] Configuration missing. Listener disabled.");
        return;
    }

    running = true;
    console.log("[SUPPORT IMAP] Gmail listener started.");

    pollLoop().catch(error => {
        console.error("[SUPPORT IMAP] Listener stopped:", error.message);
    });
}

async function stopSupportEmailListener() {
    running = false;

    if (activeClient) {
        try {
            await activeClient.logout();
        } catch {}
    }

    console.log("[SUPPORT IMAP] Gmail listener stopped.");
}

module.exports = {
    startSupportEmailListener,
    stopSupportEmailListener
};
