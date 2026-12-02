const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { query, withTransaction } = require("../../database/postgres");

const scrypt = promisify(crypto.scrypt);

const SCRYPT_OPTIONS = {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
};

async function hashPassword(password) {
    if (
        typeof password !== "string" ||
        password.length < 10 ||
        password.length > 128
    ) {
        throw new Error("Invalid password length.");
    }

    const salt = crypto.randomBytes(16).toString("hex");

    const hash = await scrypt(
        password,
        salt,
        64,
        SCRYPT_OPTIONS
    );

    return `${salt}:${hash.toString("hex")}`;
}

async function verifyPassword(password, storedHash) {
    try {
        if (
            typeof password !== "string" ||
            password.length === 0 ||
            password.length > 128 ||
            typeof storedHash !== "string"
        ) {
            return false;
        }

        const parts = storedHash.split(":");

        if (parts.length !== 2) return false;

        const [salt, originalHash] = parts;

        if (
            !/^[a-f0-9]{32}$/i.test(salt) ||
            !/^[a-f0-9]{128}$/i.test(originalHash)
        ) {
            return false;
        }

        const hash = await scrypt(
            password,
            salt,
            64,
            SCRYPT_OPTIONS
        );

        const originalBuffer = Buffer.from(originalHash, "hex");

        return crypto.timingSafeEqual(hash, originalBuffer);
    } catch (error) {
        console.error("[PASSWORD VERIFY]", error.message);
        return false;
    }
}

function hashToken(token) {
    return crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");
}

async function createSession(userId, client = null) {
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashToken(token);
    const id = crypto.randomUUID();

    const expiresAt = new Date(
        Date.now() + 7 * 24 * 60 * 60 * 1000
    ).toISOString();

    const executor = client || { query };
    await executor.query(
        `INSERT INTO sessions (
            id,
            user_id,
            token_hash,
            expires_at
        )
        VALUES ($1, $2, $3, $4)`,
        [id, userId, tokenHash, expiresAt]
    );

    return { token, expiresAt };
}

async function findSession(token) {
    const tokenHash = hashToken(token);

    const result = await query(
        `SELECT
            sessions.id AS session_id,
            sessions.user_id,
            users.email,
            users.role,
            users.deletion_pending,
            users.banned_at
        FROM sessions
        JOIN users ON users.id = sessions.user_id
        WHERE sessions.token_hash = $1
          AND sessions.revoked_at IS NULL
          AND sessions.expires_at > CURRENT_TIMESTAMP`,
        [tokenHash]
    );

    return result.rows[0] || null;
}

async function revokeSession(token) {
    const tokenHash = hashToken(token);

    return query(
        `UPDATE sessions
         SET revoked_at = CURRENT_TIMESTAMP
         WHERE token_hash = $1
           AND revoked_at IS NULL`,
        [tokenHash]
    );
}

async function cleanupExpiredSessions() {
    return query(
        `DELETE FROM sessions
         WHERE revoked_at IS NOT NULL
            OR expires_at <= CURRENT_TIMESTAMP`
    );
}

async function createPasswordResetToken(userId) {
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashToken(token);
    const id = crypto.randomUUID();

    const expiresAt = new Date(
        Date.now() + 30 * 60 * 1000
    ).toISOString();

    await withTransaction(async client => {
        const account = await client.query(
            "SELECT id FROM users WHERE id = $1 FOR UPDATE",
            [userId]
        );
        if (account.rowCount !== 1) {
            throw new Error("User account was not found.");
        }

        await client.query(
            `DELETE FROM password_reset_tokens
             WHERE user_id = $1
               AND used_at IS NULL`,
            [userId]
        );

        await client.query(
            `INSERT INTO password_reset_tokens (
                id,
                user_id,
                token_hash,
                expires_at
            )
            VALUES ($1, $2, $3, $4)`,
            [id, userId, tokenHash, expiresAt]
        );
    });

    return {
        token,
        expiresAt
    };
}

async function findPasswordResetToken(token) {
    const result = await query(
        `SELECT
            id,
            user_id,
            token_hash,
            expires_at
         FROM password_reset_tokens
         WHERE token_hash = $1
           AND used_at IS NULL
           AND expires_at > CURRENT_TIMESTAMP`,
        [hashToken(token)]
    );

    return result.rows[0] || null;
}

async function completePasswordReset(
    resetTokenId,
    userId,
    passwordHash
) {
    return withTransaction(async client => {
        const tokenResult = await client.query(
            `UPDATE password_reset_tokens
             SET used_at = CURRENT_TIMESTAMP
             WHERE id = $1
               AND user_id = $2
               AND used_at IS NULL
               AND expires_at > CURRENT_TIMESTAMP
             RETURNING id`,
            [resetTokenId, userId]
        );

        if (tokenResult.rowCount !== 1) {
            throw new Error("Reset token is invalid or expired.");
        }

        const userResult = await client.query(
            `UPDATE users
             SET password_hash = $1,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING id`,
            [passwordHash, userId]
        );

        if (userResult.rowCount !== 1) {
            throw new Error("User account was not found.");
        }

        await client.query(
            `UPDATE sessions
             SET revoked_at = CURRENT_TIMESTAMP
             WHERE user_id = $1
               AND revoked_at IS NULL`,
            [userId]
        );

        await client.query(
            `UPDATE password_reset_tokens
             SET used_at = CURRENT_TIMESTAMP
             WHERE user_id = $1
               AND used_at IS NULL`,
            [userId]
        );

        return true;
    });
}

async function revokeAllUserSessions(userId) {
    return query(
        `UPDATE sessions
         SET revoked_at = CURRENT_TIMESTAMP
         WHERE user_id = $1
           AND revoked_at IS NULL`,
        [userId]
    );
}

module.exports = {
    hashPassword,
    verifyPassword,
    createSession,
    findSession,
    revokeSession,
    cleanupExpiredSessions,
    createPasswordResetToken,
    findPasswordResetToken,
    completePasswordReset,
    revokeAllUserSessions
};
