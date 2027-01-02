const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);

const SCRYPT_OPTIONS = {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
};

const DUMMY_PASSWORD_HASH =
    "00000000000000000000000000000000:f5281f75d853f2f48e5a2f933b5791f8b7f8145ac4d3cb992bef2770bd42c1aaf46cffc1a1d7567a7ddd293f1f5e8a1028928b2d882a7871bbc9a154cc597d2f";
const { query, withTransaction } = require("../../database/postgres");
const { sendPasswordResetEmail, sendVerificationEmail } = require("../services/email.service");
const accountDeletionService = require("../services/account-deletion.service");

const {
    hashPassword,
    verifyPassword,
    createSession,
    revokeSession,
    createPasswordResetToken,
    findPasswordResetToken,
    completePasswordReset,
} = require("../services/auth.service");

async function generateVerificationCode() {
    const code = String(crypto.randomInt(0, 100000000)).padStart(8, "0");
    const salt = crypto.randomBytes(16).toString("hex");

    const codeHash = (await scrypt(code, salt, 64, SCRYPT_OPTIONS)).toString("hex");

    return {
        code,
        salt,
        codeHash,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    };
}

async function issueVerificationCode(userId, email) {
    const verification = await generateVerificationCode();

    await query(`
        INSERT INTO email_verification_codes
            (user_id, code_hash, salt, expires_at, attempts, last_sent_at)
        VALUES ($1, $2, $3, $4, 0, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id) DO UPDATE SET
            code_hash = EXCLUDED.code_hash,
            salt = EXCLUDED.salt,
            expires_at = EXCLUDED.expires_at,
            attempts = 0,
            last_sent_at = CURRENT_TIMESTAMP,
            created_at = CURRENT_TIMESTAMP
    `, [userId, verification.codeHash, verification.salt, verification.expiresAt]);

    try {
        await sendVerificationEmail(email, verification.code);
    } catch (error) {
        await query(
            "DELETE FROM email_verification_codes WHERE user_id = $1",
            [userId]
        );

        throw error;
    }
}

function validEmail(email) {
    return (
        typeof email === "string" &&
        email.length <= 254 &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    );
}

async function register(req, res) {
    try {
        const body = req.body || {};
        const { email, username, password } = body;
        if (body.acceptTerms !== true) {
            return res.status(400).json({ success: false, code: "TERMS_NOT_ACCEPTED", message: "Please accept the Terms of Service, Privacy Policy and Acceptable Use Policy to create an account." });
        }
        if (!email || !username || !password) {
            return res.status(400).json({ success: false, message: "Username, email and password are required." });
        }
        const normalizedEmail = String(email).trim().toLowerCase();
        const normalizedUsername = String(username).trim().toLowerCase();
        if (!/^[a-z0-9_]{3,24}$/.test(normalizedUsername)) {
            return res.status(400).json({ success: false, message: "Username must be 3–24 characters using letters, numbers or underscores." });
        }

        if (!validEmail(normalizedEmail)) {
            return res.status(400).json({
                success: false,
                message: "Please provide a valid email address."
            });
        }

        if (
            typeof password !== "string" ||
            password.length < 10 ||
            password.length > 128
        ) {
            return res.status(400).json({
                success: false,
                message: "Password must contain 10–128 characters."
            });
        }

        const restricted = await query(
            "SELECT 1 FROM restricted_emails WHERE email = $1 AND released_at IS NULL",
            [normalizedEmail]
        );
        if (restricted.rowCount) {
            return res.status(403).json({
                success: false,
                code: "EMAIL_ACCESS_RESTRICTED",
                message: "This email address is not currently eligible to create a NEXHOST account. Contact NEXHOST Support if you believe this is an error."
            });
        }

        const existingResult = await query(`
            SELECT id, email_verified FROM users
            WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($2)
        `, [normalizedEmail, normalizedUsername]);
        const existingUser = existingResult.rows[0] || null;

        if (existingUser) {
            return res.status(409).json({
                success: false,
                message: "Unable to create an account with these details. If you already have an account, log in or use password recovery."
            });
        }

        const userId = crypto.randomUUID();
        const passwordHash = await hashPassword(password);

        await query(`
            INSERT INTO users (id, username, email, password_hash, email_verified, terms_accepted_at, terms_version)
            VALUES ($1, $2, $3, $4, 0, CURRENT_TIMESTAMP, '2026-12-29')
        `, [userId, normalizedUsername, normalizedEmail, passwordHash]);

        try {
            await issueVerificationCode(userId, normalizedEmail);
        } catch (emailError) {
            console.error("[REGISTRATION VERIFICATION EMAIL]", emailError.message);

            return res.status(503).json({
                success: false,
                message: "Your account was created, but the confirmation email could not be sent. Please request a new code."
            });
        }

        return res.status(201).json({
            success: true,
            message: "Account created. A confirmation code has been sent to your email.",
            email: normalizedEmail,
            requiresVerification: true
        });

    } catch (error) {
        console.error("[AUTH REGISTER]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to create account."
        });
    }
}

async function login(req, res) {
    try {
        const body = req.body || {};
        const identifier = typeof body.identifier === "string" ? body.identifier.trim()
            : typeof body.email === "string" ? body.email.trim() : "";
        const { password } = body;
        if (!identifier || typeof password !== "string" || !password) {
            return res.status(400).json({ success: false, message: "Username or email and password are required." });
        }
        const normalizedIdentifier = identifier.toLowerCase();
        if (identifier.length > 254 || password.length > 128) {
            return res.status(401).json({ success: false, message: "Invalid username/email or password." });
        }
        const userResult = await query(`
            SELECT id, username, email, password_hash, role, email_verified, banned_at
            FROM users
            WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($2)
        `, [normalizedIdentifier, normalizedIdentifier]);
        const user = userResult.rows[0] || null;

        // Perform the same password-hash work for unknown accounts to reduce
        // response-time differences that could reveal registered email addresses.
        const passwordMatches = await verifyPassword(
            password,
            user ? user.password_hash : DUMMY_PASSWORD_HASH
        );

        if (!user || !passwordMatches) {
            return res.status(401).json({
                success: false,
                message: "Invalid username/email or password."
            });
        }

        if (user.banned_at) {
            return res.status(403).json({
                success: false,
                code: "ACCOUNT_BANNED",
                message: "This account has been suspended. Contact NEXHOST Support for assistance."
            });
        }

        if (!user.email_verified) {
            return res.status(403).json({
                success: false,
                requiresVerification: true,
                email: user.email,
                message: "Please verify your email address before logging in."
            });
        }

        const session = await createSession(user.id);

        return res.json({
            success: true,
            message: "Login successful.",
            user: {
                id: user.id,
                username: user.username,
                email: user.email,
                role: user.role
            },
            token: session.token,
            expiresAt: session.expiresAt
        });

    } catch (error) {
        console.error("[AUTH LOGIN]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to log in."
        });
    }
}

async function verifyEmail(req, res) {
    try {
        const { email, code } = req.body || {};

        if (
            typeof email !== "string" ||
            !validEmail(email.trim()) ||
            typeof code !== "string" ||
            !/^\d{8}$/.test(code)
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid email address and 8-digit confirmation code."
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        const userResult = await query(`
            SELECT id, email, email_verified
            FROM users
            WHERE LOWER(email) = LOWER($1)
        `, [normalizedEmail]);
        const user = userResult.rows[0] || null;

        if (!user) {
            return res.status(400).json({
                success: false,
                message: "Invalid or expired confirmation code."
            });
        }

        if (user.email_verified) {
            return res.json({
                success: true,
                message: "Your email address is already verified. You can log in."
            });
        }

        const recordResult = await query(`
            SELECT code_hash, salt, expires_at, attempts
            FROM email_verification_codes
            WHERE user_id = $1
        `, [user.id]);
        const record = recordResult.rows[0] || null;

        if (!record || Date.now() > Date.parse(record.expires_at)) {
            return res.status(400).json({
                success: false,
                message: "Your confirmation code has expired. Please request a new one."
            });
        }

        if (record.attempts >= 5) {
            return res.status(429).json({
                success: false,
                message: "Too many incorrect attempts. Please request a new confirmation code."
            });
        }

        const submittedHash = await scrypt(
            code,
            record.salt,
            64,
            SCRYPT_OPTIONS
        );

        const storedHash = Buffer.from(record.code_hash, "hex");

        const matches =
            storedHash.length === submittedHash.length &&
            crypto.timingSafeEqual(submittedHash, storedHash);

        if (!matches) {
            const result = await query(`
                UPDATE email_verification_codes
                SET attempts = attempts + 1
                WHERE user_id = $1
                  AND attempts < 5
                  AND code_hash = $2
                  AND salt = $3
                RETURNING user_id
            `, [user.id, record.code_hash, record.salt]);

            if (result.rowCount !== 1) {
                return res.status(429).json({
                    success: false,
                    message: "Too many attempts or confirmation code expired. Please request a new code."
                });
            }

            const updatedResult = await query(`
                SELECT attempts
                FROM email_verification_codes
                WHERE user_id = $1
                  AND code_hash = $2
                  AND salt = $3
            `, [user.id, record.code_hash, record.salt]);
            const updated = updatedResult.rows[0] || null;

            return res.status(400).json({
                success: false,
                message: !updated || updated.attempts >= 5
                    ? "Too many incorrect attempts. Please request a new confirmation code."
                    : "Incorrect confirmation code."
            });
        }

        const verificationCompleted = await withTransaction(async client => {
            const consumed = await client.query(`
                DELETE FROM email_verification_codes
                WHERE user_id = $1
                  AND code_hash = $2
                  AND salt = $3
                  AND attempts < 5
                  AND expires_at > CURRENT_TIMESTAMP
                RETURNING user_id
            `, [user.id, record.code_hash, record.salt]);

            if (consumed.rowCount !== 1) return false;

            const verified = await client.query(`
                UPDATE users
                SET email_verified = 1,
                    role = CASE
                        WHEN LOWER(email) = 'nexhostsupport@gmail.com' THEN 'admin'
                        ELSE role
                    END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $1
                  AND email_verified = 0
                RETURNING id
            `, [user.id]);

            return verified.rowCount === 1;
        });

        if (!verificationCompleted) {
            return res.status(400).json({
                success: false,
                message: "Invalid or expired confirmation code. Please request a new code."
            });
        }

        return res.json({
            success: true,
            message: "Email verified successfully. You can now log in."
        });
    } catch (error) {
        console.error("[AUTH VERIFY EMAIL]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to verify your email address."
        });
    }
}

async function resendVerificationCode(req, res) {
    const genericMessage =
        "If the account exists and needs verification, a confirmation code may be sent. If you recently requested one, please wait before trying again.";

    try {
        const { email } = req.body || {};

        if (typeof email !== "string" || !validEmail(email.trim())) {
            return res.status(400).json({
                success: false,
                message: "Please provide a valid email address."
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        const userResult = await query(`
            SELECT id, email, email_verified
            FROM users
            WHERE LOWER(email) = LOWER($1)
        `, [normalizedEmail]);
        const user = userResult.rows[0] || null;

        if (!user || user.email_verified) {
            return res.json({ success: true, message: genericMessage });
        }

        const existingCodeResult = await query(`
            SELECT last_sent_at
            FROM email_verification_codes
            WHERE user_id = $1
        `, [user.id]);
        const existingCode = existingCodeResult.rows[0] || null;

        if (existingCode) {
            const lastSent = Date.parse(existingCode.last_sent_at);

            if (
                Number.isFinite(lastSent) &&
                Date.now() - lastSent < 60 * 1000
            ) {
                return res.json({ success: true, message: genericMessage });
            }
        }

        await issueVerificationCode(user.id, user.email);
        return res.json({ success: true, message: genericMessage });
    } catch (error) {
        console.error("[AUTH RESEND VERIFICATION]", error.message);
        return res.json({ success: true, message: genericMessage });
    }
}

async function me(req, res) {
    try {
        const userResult = await query(`
            SELECT id, username, email, role, created_at, updated_at
            FROM users
            WHERE id = $1
        `, [req.user.id]);
        const user = userResult.rows[0] || null;

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "Account not found."
            });
        }

        return res.json({
            success: true,
            user
        });
    } catch (error) {
        console.error("[AUTH ME]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to retrieve account details."
        });
    }
}

async function logout(req, res) {
    try {
        await revokeSession(req.token);

        return res.json({
            success: true,
            message: "Logged out successfully."
        });

    } catch (error) {
        console.error("[AUTH LOGOUT]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to log out."
        });
    }
}


async function changePassword(req, res) {
    try {
        const { currentPassword, newPassword } = req.body || {};

        if (
            typeof currentPassword !== "string" ||
            typeof newPassword !== "string"
        ) {
            return res.status(400).json({
                success: false,
                message: "Current password and new password are required."
            });
        }

        if (newPassword.length < 10 || newPassword.length > 128) {
            return res.status(400).json({
                success: false,
                message: "New password must contain 10–128 characters."
            });
        }

        if (currentPassword === newPassword) {
            return res.status(400).json({
                success: false,
                message: "Your new password must be different from your current password."
            });
        }

        const userResult = await query(
            "SELECT id, password_hash FROM users WHERE id = $1",
            [req.user.id]
        );
        const user = userResult.rows[0] || null;

        const passwordVerified = user
            ? await verifyPassword(currentPassword, user.password_hash)
            : false;

        if (!user || !passwordVerified) {
            return res.status(401).json({
                success: false,
                message: "Your current password is incorrect."
            });
        }

        const passwordHash = await hashPassword(newPassword);

        const session = await withTransaction(async client => {
            await client.query(`
                UPDATE users
                SET password_hash = $1,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
            `, [passwordHash, user.id]);

            await client.query(
                "UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND revoked_at IS NULL",
                [user.id]
            );

            await client.query(`
                UPDATE password_reset_tokens
                SET used_at = CURRENT_TIMESTAMP
                WHERE user_id = $1
                  AND used_at IS NULL
            `, [user.id]);

            return createSession(user.id, client);
        });

        return res.json({
            success: true,
            message: "Password changed successfully. Other sessions have been signed out.",
            token: session.token,
            expiresAt: session.expiresAt
        });
    } catch (error) {
        console.error("[AUTH CHANGE PASSWORD]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to change password."
        });
    }
}

async function deleteAccount(req, res) {
    try {
        const result = await accountDeletionService.deleteAccount({
            userId: req.user.id,
            currentPassword: req.body?.currentPassword,
            confirmation: req.body?.confirmation
        });

        return res.json({
            success: true,
            message: "Your NEXHOST account and hosted resources have been permanently deleted.",
            cleanupPending: result.cleanupPending
        });
    } catch (error) {
        const status = error.code === "ACCOUNT_DELETE_CONFIRMATION" ||
              error.code === "ACCOUNT_DELETE_PASSWORD" ? 400
            : error.code === "ACCOUNT_DELETE_NOT_FOUND" ? 404
            : error.code === "ACCOUNT_DELETE_LAST_ADMIN" ||
              error.code === "ACCOUNT_DELETE_PENDING" ||
              error.code === "ACCOUNT_DELETE_BOT_BUSY" ||
              error.code === "ACCOUNT_DELETE_BILLING_RECORDS" ||
              error.code === "ACCOUNT_DELETE_PAYMENT_PENDING" ||
              error.code === "ACCOUNT_DELETE_CLEANUP_FAILED" ? 409
            : 500;

        if (status === 500) {
            console.error("[AUTH DELETE ACCOUNT]", error.message);
        }

        return res.status(status).json({
            success: false,
            message: error.message || "Unable to delete account."
        });
    }
}

async function forgotPassword(req, res) {
    const genericMessage =
        "If an account exists with that email, password reset instructions will be sent.";

    try {
        const { email } = req.body || {};

        if (typeof email !== "string" || !validEmail(email.trim())) {
            return res.json({
                success: true,
                message: genericMessage
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        const userResult = await query(
            "SELECT id, email FROM users WHERE LOWER(email) = LOWER($1)",
            [normalizedEmail]
        );
        const user = userResult.rows[0] || null;

        if (user) {
            const reset = await createPasswordResetToken(user.id);

            try {
                await sendPasswordResetEmail(user.email, reset.token);
            } catch (emailError) {
                console.error(
                    "[PASSWORD RESET EMAIL]",
                    emailError.message
                );
            }
        }

        return res.json({
            success: true,
            message: genericMessage
        });
    } catch (error) {
        console.error("[AUTH FORGOT PASSWORD]", error.message);

        return res.json({
            success: true,
            message: genericMessage
        });
    }
}

async function resetPassword(req, res) {
    try {
        const { token, newPassword } = req.body || {};

        if (
            typeof token !== "string" ||
            !/^[a-f0-9]{64}$/i.test(token)
        ) {
            return res.status(400).json({
                success: false,
                message: "This password reset link is invalid or expired."
            });
        }

        if (
            typeof newPassword !== "string" ||
            newPassword.length < 10 ||
            newPassword.length > 128
        ) {
            return res.status(400).json({
                success: false,
                message: "Password must contain 10–128 characters."
            });
        }

        const reset = await findPasswordResetToken(token);

        if (!reset) {
            return res.status(400).json({
                success: false,
                message: "This password reset link is invalid or expired."
            });
        }

        const passwordHash = await hashPassword(newPassword);

        try {
            await completePasswordReset(
                reset.id,
                reset.user_id,
                passwordHash
            );
        } catch {
            return res.status(400).json({
                success: false,
                message: "This password reset link is invalid or expired."
            });
        }

        return res.json({
            success: true,
            message: "Password reset successfully. Please log in with your new password."
        });
    } catch (error) {
        console.error("[AUTH RESET PASSWORD]", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to reset your password."
        });
    }
}

module.exports = {
    register,
    login,
    verifyEmail,
    resendVerificationCode,
    me,
    logout,
    changePassword,
    deleteAccount,
    forgotPassword,
    resetPassword
};
