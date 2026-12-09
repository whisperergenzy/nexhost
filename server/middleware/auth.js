const { findSession } = require("../services/auth.service");

async function authenticate(req, res, next) {
    const authorization = req.headers.authorization;

    if (
        typeof authorization !== "string" ||
        !/^Bearer\s+/i.test(authorization)
    ) {
        return res.status(401).json({
            success: false,
            message: "Authentication required."
        });
    }

    const token = authorization.replace(/^Bearer\s+/i, "").trim();

    if (!/^[a-f0-9]{64}$/i.test(token)) {
        return res.status(401).json({
            success: false,
            message: "Invalid authentication token."
        });
    }

    try {
        const session = await findSession(token);

        if (!session) {
            return res.status(401).json({
                success: false,
                message: "Session expired or invalid."
            });
        }

        if (session.deletion_pending) {
            return res.status(403).json({
                success: false,
                message: "Account deletion is in progress."
            });
        }

        if (session.banned_at) {
            return res.status(403).json({
                success: false,
                code: "ACCOUNT_BANNED",
                message: "This account has been suspended. Contact NEXHOST Support for assistance."
            });
        }

        req.token = token;

        req.user = {
            id: session.user_id,
            email: session.email,
            role: session.role
        };

        return next();
    } catch (error) {
        console.error("[AUTH MIDDLEWARE]", error.message);

        return res.status(500).json({
            success: false,
            message: "Authentication error."
        });
    }
}

module.exports = authenticate;
