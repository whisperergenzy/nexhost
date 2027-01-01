const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { findSession } = require("../services/auth.service");

// Resolves the signed-in user for the general API limiter only. It runs before
// route authentication, so it never rejects a request; it just records who is
// calling so the limiter can count per account and skip administrators.
async function resolveLimitUser(req, res, next) {
    try {
        const authorization = req.headers.authorization;
        const token = typeof authorization === "string"
            ? authorization.replace(/^Bearer\s+/i, "").trim()
            : "";
        if (/^[a-f0-9]{64}$/i.test(token)) {
            const session = await findSession(token);
            if (session && !session.banned_at && !session.deletion_pending) {
                req.limitUser = { id: session.user_id, role: session.role };
            }
        }
    } catch {
        // Fall back to the IP-based bucket; authentication reports errors later.
    }
    return next();
}

const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 3000,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    // Count per signed-in account, so users behind one shared address
    // (for example a tunnel) do not block each other. Anonymous requests fall back to IP.
    keyGenerator: req => req.limitUser
        ? "user:" + req.limitUser.id
        : ipKeyGenerator(req.ip),
    skip: req => req.limitUser?.role === "admin",
    message: {
        success: false,
        message: "Too many requests. Please try again later."
    }
});

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many authentication attempts. Please try again later."
    }
});

const terminalLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Terminal command limit reached. Wait a minute before trying again."
    }
});

const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Upload limit reached. Please try again later."
    }
});

const passwordResetLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 3,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many password reset attempts. Please try again later."
    }
});

const emailVerificationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many verification attempts. Please try again later."
    }
});

const verificationResendLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many confirmation code requests. Please try again later."
    }
});

const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many webhook requests."
    }
});

const gitDeployLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 40,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Deployment request limit reached. Please try again later."
    }
});

module.exports = {
    resolveLimitUser,
    webhookLimiter,
    gitDeployLimiter,
    apiLimiter,
    authLimiter,
    uploadLimiter,
    terminalLimiter,
    passwordResetLimiter,
    emailVerificationLimiter,
    verificationResendLimiter
};
