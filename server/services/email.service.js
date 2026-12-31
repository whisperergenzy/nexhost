const nodemailer = require("nodemailer");

function getEmailConfig() {
    const {
        SMTP_HOST,
        SMTP_PORT,
        SMTP_USER,
        SMTP_PASS,
        SMTP_FROM,
        NEXHOST_PUBLIC_URL
    } = process.env;

    const port = Number(SMTP_PORT);

    if (
        !SMTP_HOST ||
        !SMTP_USER ||
        !SMTP_PASS ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        !NEXHOST_PUBLIC_URL
    ) {
        throw new Error("SMTP or public URL configuration is incomplete.");
    }

    let publicUrl;

    try {
        publicUrl = new URL(NEXHOST_PUBLIC_URL);
    } catch {
        throw new Error("Invalid NEXHOST_PUBLIC_URL configuration.");
    }

    if (
        !["http:", "https:"].includes(publicUrl.protocol) ||
        publicUrl.username ||
        publicUrl.password ||
        publicUrl.search ||
        publicUrl.hash
    ) {
        throw new Error("Invalid public application URL.");
    }

    return {
        host: SMTP_HOST,
        port,
        secure: port === 465,
        auth: {
            user: SMTP_USER,
            pass: SMTP_PASS
        },
        from: SMTP_FROM || SMTP_USER,
        publicUrl: publicUrl.origin
    };
}

function createTransporter(config) {
    return nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: config.auth,
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 20000
    });
}

async function sendAccountStatusEmail(email, { action, reason }) {
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error("A valid account email address is required.");
    }
    if (!["banned", "deleted", "restored", "granted"].includes(action)) {
        throw new Error("Invalid account notification action.");
    }

    const config = getEmailConfig();
    const transporter = createTransporter(config);
    const safeReason = escapeHtml(
        typeof reason === "string" && reason.trim()
            ? reason.trim().slice(0, 500)
            : "The account was found to be inconsistent with NEXHOST Terms of Service or platform safety requirements."
    );
    const dashboardUrl = `${config.publicUrl}/`;

    const content = action === "banned"
        ? {
            subject: "Your NEXHOST account has been restricted",
            heading: "Your account has been restricted",
            summary: "Access to your NEXHOST account and hosted servers has been suspended by an administrator.",
            next: "No action is required if you understand this decision. If you believe this restriction was made in error or want it reviewed, contact NEXHOST Support by replying to this email.",
            apology: "We are sorry for the inconvenience."
        }
        : action === "deleted"
            ? {
                subject: "Your NEXHOST account has been deleted",
                heading: "Your account has been deleted",
                summary: "Your NEXHOST account and its hosted resources have been permanently deleted by an administrator.",
                next: "No action is required. The email address used by this account is restricted from creating another NEXHOST account unless an administrator explicitly grants access again.",
                apology: "We are sorry for the inconvenience."
            }
            : action === "restored"
            ? {
                subject: "Your NEXHOST account restriction has been lifted",
                heading: "Your account access has been restored",
                summary: "An administrator has lifted the restriction on your NEXHOST account. You can sign in and use the platform again.",
                next: "No further action is required. You can sign in using your existing credentials.",
                apology: "Thank you for your patience."
            }
            : {
                subject: "Your NEXHOST email address is approved again",
                heading: "You have been granted access to NEXHOST",
                summary: "An administrator has approved this email address for NEXHOST registration again.",
                next: "You can now create a new NEXHOST account using this email address.",
                apology: "Thank you for your patience."
            };

    const textBody = [
        "Hello,",
        "",
        content.summary,
        "",
        `Reason: ${typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 500) : "Possible violation of NEXHOST Terms of Service or platform safety requirements."}`,
        "",
        content.next,
        "",
        content.apology,
        "",
        "NEXHOST Support"
    ].join("\n");

    await transporter.sendMail({
        from: config.from,
        to: email,
        replyTo: process.env.SUPPORT_EMAIL || process.env.IMAP_USER || config.from,
        subject: content.subject,
        text: textBody,
        html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;color:#182033">
                <h2>${content.heading}</h2>
                <p>Hello,</p>
                <p>${escapeHtml(content.summary)}</p>
                <div style="margin:22px 0;padding:16px;background:#f3f4f6;border-radius:8px">
                    <strong>Reason</strong>
                    <p style="margin-bottom:0">${safeReason}</p>
                </div>
                <p>${escapeHtml(content.next)}</p>
                <p>${escapeHtml(content.apology)}</p>
                <p><a href="${dashboardUrl}" style="display:inline-block;padding:11px 17px;background:#6658e8;color:#fff;text-decoration:none;border-radius:8px">NEXHOST</a></p>
                <p style="color:#777;font-size:12px">NEXHOST Support</p>
            </div>
        `
    });
    return true;
}

async function sendVerificationEmail(email, code) {
    if (typeof code !== "string" || !/^\d{8}$/.test(code)) {
        throw new Error("Invalid email verification code.");
    }

    const config = getEmailConfig();
    const transporter = createTransporter(config);

    await transporter.sendMail({
        from: config.from,
        to: email,
        subject: "Verify Your NEXHOST Account",
        text: [
            "Welcome to NEXHOST!",
            "",
            "Use this confirmation code to verify your email address:",
            "",
            code,
            "",
            "This code expires in 10 minutes.",
            "If you did not create a NEXHOST account, you can ignore this email."
        ].join("\n"),
        html: `
            <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;color:#222">
                <h2>Welcome to NEXHOST!</h2>
                <p>Use the confirmation code below to verify your email address.</p>
                <div style="margin:28px 0;padding:20px;background:#f3f4f6;border-radius:8px;text-align:center">
                    <strong style="font-size:32px;letter-spacing:8px;color:#2563eb">${code}</strong>
                </div>
                <p>This code expires in <strong>10 minutes</strong>.</p>
                <p>If you did not create a NEXHOST account, you can safely ignore this email.</p>
                <hr>
                <p style="font-size:12px;color:#777">NEXHOST Account Security</p>
            </div>
        `
    });

    return true;
}

async function sendPasswordResetEmail(email, token) {
    const config = getEmailConfig();
    const transporter = createTransporter(config);

    const resetUrl = new URL("/reset-password", config.publicUrl);
    resetUrl.searchParams.set("token", token);

    await transporter.sendMail({
        from: config.from,
        to: email,
        subject: "NEXHOST Password Reset",
        text: [
            "We received a request to reset your NEXHOST password.",
            "",
            "Use the link below to choose a new password:",
            resetUrl.toString(),
            "",
            "This link expires in 30 minutes and can only be used once.",
            "",
            "If you did not request this reset, you can ignore this email."
        ].join("\n"),
        html: `
            <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;color:#222">
                <h2>NEXHOST Password Reset</h2>
                <p>We received a request to reset your NEXHOST password.</p>
                <p>Click the button below to choose a new password.</p>
                <p style="margin:30px 0">
                    <a href="${resetUrl.toString()}"
                       style="background:#2563eb;color:white;padding:13px 22px;text-decoration:none;border-radius:7px;display:inline-block">
                        Reset Password
                    </a>
                </p>
                <p>This link expires in <strong>30 minutes</strong> and can only be used once.</p>
                <p>If you did not request this reset, you can safely ignore this email.</p>
                <hr>
                <p style="font-size:12px;color:#777">NEXHOST Account Security</p>
            </div>
        `
    });

    return true;
}


function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[char]);
}

async function sendSupportTicketEmails(ticket) {
    const config = getEmailConfig();
    const transporter = createTransporter(config);

    const supportEmail = process.env.SUPPORT_EMAIL || process.env.IMAP_USER;

    if (!supportEmail) {
        throw new Error("Support email address is not configured.");
    }

    const reference = `[NEXHOST-TICKET:${ticket.id}]`;
    const subject = `${reference} ${ticket.subject}`;
    const safeMessage = escapeHtml(ticket.message).replace(/\n/g, "<br>");

    await transporter.sendMail({
        from: config.from,
        to: supportEmail,
        replyTo: supportEmail,
        subject: `New Support Ticket: ${subject}`,
        text: [
            "A new NEXHOST support ticket has been submitted.",
            "",
            `Ticket ID: ${ticket.id}`,
            `Customer: ${ticket.userEmail}`,
            `Category: ${ticket.category}`,
            `Priority: ${ticket.priority}`,
            "",
            ticket.message,
            "",
            "Reply to this customer using your support mailbox.",
            `Ticket reference: ${reference}`
        ].join("\n"),
        html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px">
                <h2>New NEXHOST Support Ticket</h2>
                <p><strong>Ticket:</strong> ${escapeHtml(ticket.id)}</p>
                <p><strong>Customer:</strong> ${escapeHtml(ticket.userEmail)}</p>
                <p><strong>Category:</strong> ${escapeHtml(ticket.category)}</p>
                <p><strong>Priority:</strong> ${escapeHtml(ticket.priority)}</p>
                <hr>
                <p>${safeMessage}</p>
                <p style="color:#777;font-size:12px">${escapeHtml(reference)}</p>
            </div>
        `
    });

    await transporter.sendMail({
        from: config.from,
        to: ticket.userEmail,
        replyTo: supportEmail,
        subject: `Support Request Received: ${subject}`,
        text: [
            "Hello,",
            "",
            "We have received your NEXHOST support request.",
            "",
            `Subject: ${ticket.subject}`,
            `Ticket reference: ${reference}`,
            "",
            "Our support team will respond by email.",
            "",
            "You can reply directly to this email to continue the conversation.",
            "",
            "NEXHOST Support"
        ].join("\n"),
        html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px">
                <h2>Support Request Received</h2>
                <p>Hello,</p>
                <p>We have received your NEXHOST support request.</p>
                <p><strong>Subject:</strong> ${escapeHtml(ticket.subject)}</p>
                <p><strong>Ticket reference:</strong> ${escapeHtml(reference)}</p>
                <p>Our support team will respond by email.</p>
                <p>You can reply directly to this email to continue the conversation.</p>
                <hr>
                <p style="color:#777">NEXHOST Support</p>
            </div>
        `
    });

    return true;
}


async function sendSupportReplyNotification(ticket, senderEmail, message) {
    const config = getEmailConfig();
    const transporter = createTransporter(config);
    const supportEmail = process.env.SUPPORT_EMAIL || process.env.IMAP_USER;

    const reference = `[NEXHOST-TICKET:${ticket.id}]`;

    await transporter.sendMail({
        from: config.from,
        to: supportEmail,
        replyTo: senderEmail,
        subject: `Customer Reply: ${reference} ${ticket.subject}`,
        text: [
            "A customer has replied to a NEXHOST support ticket.",
            "",
            `Ticket: ${ticket.id}`,
            `Customer: ${senderEmail}`,
            "",
            message,
            "",
            `Reference: ${reference}`
        ].join("\n")
    });
}


async function sendServerReadyEmail(userEmail, server) {
    if (typeof userEmail !== "string" || !userEmail.includes("@")) {
        throw new Error("A valid server owner email is required.");
    }
    if (!server || typeof server.name !== "string" || typeof server.id !== "string") {
        throw new Error("A valid server record is required.");
    }

    const config = getEmailConfig();
    const transporter = createTransporter(config);
    const safeName = escapeHtml(server.name);
    const dashboardUrl = `${config.publicUrl}/`;

    await transporter.sendMail({
        from: config.from,
        to: userEmail,
        subject: `Your server ${server.name} is ready for use`,
        text: [
            "Hello,",
            "",
            `Your server "${server.name}" has been successfully created and installed.`,
            "Your application environment is ready to use.",
            "",
            `Open your NEXHOST dashboard: ${dashboardUrl}`,
            "",
            "NEXHOST Team"
        ].join("\n"),
        html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;color:#182033">
                <h2>Your server is ready for use</h2>
                <p>Hello,</p>
                <p>Your server <strong>${safeName}</strong> has been successfully created and installed.</p>
                <p>Your application environment is ready to use.</p>
                <p><a href="${dashboardUrl}" style="display:inline-block;padding:12px 18px;background:#6658e8;color:#fff;text-decoration:none;border-radius:8px">Open Server Dashboard</a></p>
                <p style="color:#777;font-size:12px">NEXHOST Team</p>
            </div>
        `
    });
}


async function sendServerCreatedEmail(userEmail, server) {
    if (typeof userEmail !== "string" || !userEmail.includes("@")) {
        throw new Error("A valid server owner email is required.");
    }
    if (!server || typeof server.name !== "string" || typeof server.id !== "string") {
        throw new Error("A valid server record is required.");
    }
    const config = getEmailConfig();
    const transporter = createTransporter(config);
    const safeName = escapeHtml(server.name);
    const dashboardUrl = `${config.publicUrl}/`;
    await transporter.sendMail({
        from: config.from,
        to: userEmail,
        subject: `Your NEXHOST server ${server.name} is installed and ready`,
        text: [
            "Hello,",
            "",
            `Installation of your server "${server.name}" has completed successfully.`,
            "Your server workspace is ready. No application source has been cloned and no application has been started.",
            "Open the server dashboard to connect a public or private GitHub repository, or upload a ZIP when you are ready.",
            "",
            `Open your NEXHOST dashboard: ${dashboardUrl}`,
            "",
            "NEXHOST Team"
        ].join("\n"),
        html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;color:#182033">
                <h2>Your server installation is complete</h2>
                <p>Hello,</p>
                <p>Installation of your server <strong>${safeName}</strong> has completed successfully.</p>
                <p>Your empty server workspace is ready. No application source has been cloned and no application has been started.</p>
                <p>When you are ready, open its dashboard to connect a public or private GitHub repository, or upload a ZIP archive.</p>
                <p><a href="${dashboardUrl}" style="display:inline-block;padding:12px 18px;background:#6658e8;color:#fff;text-decoration:none;border-radius:8px">Open Server Dashboard</a></p>
                <p style="color:#777;font-size:12px">NEXHOST Team</p>
            </div>
        `
    });
}

async function sendPaymentReviewEmail({ method, orderId, buyerEmail, amountText, reference }) {
    const config = getEmailConfig();
    const transporter = createTransporter(config);
    const supportEmail = process.env.SUPPORT_EMAIL || process.env.IMAP_USER;
    if (!supportEmail) {
        throw new Error("Support email address is not configured.");
    }
    const label = method === "crypto" ? "Crypto transaction hash" : "Bank transfer reference";
    await transporter.sendMail({
        from: config.from,
        to: supportEmail,
        subject: `Payment to review: ${amountText} (${method})`,
        text: [
            "A buyer has submitted a payment for review.",
            "",
            `Order ID: ${orderId}`,
            `Buyer: ${buyerEmail || "unknown"}`,
            `Amount: ${amountText}`,
            `${label}: ${reference}`,
            "",
            "Check the transaction on the blockchain or bank account, then confirm it in the admin payment reconciliation panel.",
            "Do not confirm unless the amount and receiving account match exactly."
        ].join("\n")
    });
}

module.exports = {
    sendPaymentReviewEmail,
    sendVerificationEmail,
    sendPasswordResetEmail,
    sendSupportTicketEmails,
    sendSupportReplyNotification,
    sendServerReadyEmail,
    sendServerCreatedEmail,
    sendAccountStatusEmail
};
