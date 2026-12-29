const crypto = require("node:crypto");
const { query, withTransaction } = require("../../database/postgres");
const { hashPassword, createSession } = require("../services/auth.service");

const COOKIE_NAME = "nexhost_oauth_state";
const STATE_TTL_SECONDS = 10 * 60;

class OAuthError extends Error {
    constructor(message) {
        super(message);
        this.name = "OAuthError";
    }
}

function publicBaseUrl() {
    const port = process.env.PORT || 3000;
    const configured = process.env.NEXHOST_PUBLIC_URL ||
        (process.env.NODE_ENV === "production" ? "" : "http://localhost:" + port);
    if (!configured) throw new OAuthError("OAuth is not configured for this website.");
    const url = new URL(configured);
    if (
        (process.env.NODE_ENV === "production" && url.protocol !== "https:") ||
        !["http:", "https:"].includes(url.protocol) ||
        url.username || url.password || url.search || url.hash
    ) throw new OAuthError("The public website URL is not configured correctly.");
    return url.origin;
}

function callbackUrl(provider) {
    return publicBaseUrl() + "/api/auth/" + provider + "/callback";
}

function stateSecret() {
    const secret = process.env.OAUTH_STATE_SECRET || "";
    if (Buffer.byteLength(secret, "utf8") < 32) {
        throw new OAuthError("OAuth state protection is not configured.");
    }
    return secret;
}

function sign(value) {
    return crypto.createHmac("sha256", stateSecret()).update(value).digest("base64url");
}

function safeEqual(left, right) {
    const a = Buffer.from(String(left));
    const b = Buffer.from(String(right));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setStateCookie(res, payload) {
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const value = encoded + "." + sign(encoded);
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader("Set-Cookie", COOKIE_NAME + "=" + value +
        "; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=" +
        STATE_TTL_SECONDS + secure);
}

function readCookie(req, name) {
    const header = req.headers.cookie || "";
    for (const part of header.split(";")) {
        const separator = part.indexOf("=");
        if (separator >= 0 && part.slice(0, separator).trim() === name) {
            return part.slice(separator + 1).trim();
        }
    }
    return "";
}

function clearStateCookie(res) {
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader("Set-Cookie", COOKIE_NAME +
        "=; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=0" + secure);
}

function consumeState(req, provider, submittedState) {
    const value = readCookie(req, COOKIE_NAME);
    const separator = value.lastIndexOf(".");
    if (!value || separator < 1) throw new OAuthError("The sign-in request expired. Please try again.");
    const encoded = value.slice(0, separator);
    if (!safeEqual(sign(encoded), value.slice(separator + 1))) {
        throw new OAuthError("The sign-in request could not be verified. Please try again.");
    }

    let payload;
    try {
        payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch {
        throw new OAuthError("The sign-in request could not be verified. Please try again.");
    }

    if (
        payload.provider !== provider ||
        typeof payload.state !== "string" ||
        typeof payload.verifier !== "string" ||
        !Number.isFinite(payload.expiresAt) ||
        payload.expiresAt < Date.now() ||
        typeof submittedState !== "string" ||
        !safeEqual(payload.state, submittedState)
    ) throw new OAuthError("The sign-in request expired or could not be verified. Please try again.");

    return payload.verifier;
}

async function randomUsername(client, email) {
    const raw = String(email).split("@")[0].toLowerCase();
    let base = raw.replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "").slice(0, 18);
    if (base.length < 3) base = "user";

    let candidate = base;
    let suffix = 1;

    while (true) {
        const exists = await client.query(
            "SELECT 1 FROM users WHERE LOWER(username) = LOWER($1)",
            [candidate]
        );
        if (exists.rowCount === 0) return candidate;

        const tail = "_" + suffix++;
        candidate = base.slice(0, 24 - tail.length) + tail;
        if (suffix > 100000) {
            throw new OAuthError("A unique username could not be generated.");
        }
    }
}

async function fetchJson(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(12000),
        headers: { Accept: "application/json", ...(options.headers || {}) }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new OAuthError("The identity provider could not complete sign-in. Please try again.");
    }
    return data;
}

function providerConfig(provider) {
    return provider === "google"
        ? { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET }
        : { clientId: process.env.GITHUB_CLIENT_ID, clientSecret: process.env.GITHUB_CLIENT_SECRET };
}

function requireProviderConfig(provider) {
    const config = providerConfig(provider);
    if (!config.clientId || !config.clientSecret) {
        throw new OAuthError("This sign-in provider is not configured yet.");
    }
    return config;
}

function start(provider) {
    return (req, res) => {
        try {
            const config = requireProviderConfig(provider);
            const state = crypto.randomBytes(32).toString("base64url");
            const verifier = crypto.randomBytes(48).toString("base64url");
            const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
            setStateCookie(res, {
                provider, state, verifier,
                expiresAt: Date.now() + STATE_TTL_SECONDS * 1000
            });

            const url = provider === "google"
                ? new URL("https://accounts.google.com/o/oauth2/v2/auth")
                : new URL("https://github.com/login/oauth/authorize");
            url.searchParams.set("client_id", config.clientId);
            url.searchParams.set("redirect_uri", callbackUrl(provider));
            url.searchParams.set("response_type", "code");
            url.searchParams.set("state", state);
            url.searchParams.set("code_challenge", challenge);
            url.searchParams.set("code_challenge_method", "S256");
            url.searchParams.set("scope", provider === "google"
                ? "openid email profile" : "read:user user:email");
            if (provider === "google") url.searchParams.set("prompt", "select_account");
            res.setHeader("Cache-Control", "no-store");
            return res.redirect(302, url.toString());
        } catch (error) {
            console.error("[OAUTH START]", provider, error.message);
            return res.status(503).send("Sign-in is temporarily unavailable. Please try again later.");
        }
    };
}

async function googleIdentity(code, verifier) {
    const config = requireProviderConfig("google");
    const form = new URLSearchParams({
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: callbackUrl("google"),
        grant_type: "authorization_code",
        code_verifier: verifier
    });
    const tokens = await fetchJson("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form
    });
    if (typeof tokens.access_token !== "string") {
        throw new OAuthError("Google sign-in could not be completed.");
    }
    const profile = await fetchJson("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { Authorization: "Bearer " + tokens.access_token }
    });
    if (
        typeof profile.sub !== "string" ||
        typeof profile.email !== "string" ||
        profile.email_verified !== true
    ) throw new OAuthError("Google must provide a verified email address to sign in.");
    return {
        provider: "google",
        providerUserId: profile.sub,
        email: profile.email.trim().toLowerCase()
    };
}

async function githubIdentity(code, verifier) {
    const config = requireProviderConfig("github");
    const tokens = await fetchJson("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
            client_id: config.clientId,
            client_secret: config.clientSecret,
            code,
            redirect_uri: callbackUrl("github"),
            code_verifier: verifier
        })
    });
    if (typeof tokens.access_token !== "string") {
        throw new OAuthError("GitHub sign-in could not be completed.");
    }
    const headers = {
        Authorization: "Bearer " + tokens.access_token,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "NEXHOST"
    };
    const [profile, emails] = await Promise.all([
        fetchJson("https://api.github.com/user", { headers }),
        fetchJson("https://api.github.com/user/emails", { headers })
    ]);
    const primaryEmail = Array.isArray(emails)
        ? emails.find(item => item && item.primary === true && item.verified === true)
        : null;
    if (
        (typeof profile.id !== "number" && typeof profile.id !== "string") ||
        !primaryEmail || typeof primaryEmail.email !== "string"
    ) throw new OAuthError("GitHub must provide a verified primary email address to sign in.");
    return {
        provider: "github",
        providerUserId: String(profile.id),
        email: primaryEmail.email.trim().toLowerCase()
    };
}

async function findOrCreateAccount(identity) {
    const generatedPasswordHash = await hashPassword(
        crypto.randomBytes(48).toString("hex")
    );

    try {
        return await withTransaction(async client => {
            const restriction = await client.query(
                "SELECT 1 FROM restricted_emails WHERE email = LOWER($1) AND released_at IS NULL",
                [identity.email]
            );
            if (restriction.rowCount) {
                throw new OAuthError(
                    "This email address is not currently eligible to create a NEXHOST account. Contact NEXHOST Support if you believe this is an error."
                );
            }

            let result = await client.query(
                `SELECT users.id, users.username, users.email, users.role, users.email_verified, users.banned_at
                 FROM oauth_accounts
                 JOIN users ON users.id = oauth_accounts.user_id
                 WHERE oauth_accounts.provider = $1
                   AND oauth_accounts.provider_user_id = $2
                 FOR UPDATE OF users`,
                [identity.provider, identity.providerUserId]
            );
            let user = result.rows[0] || null;

            if (!user) {
                result = await client.query(
                    `SELECT id, username, email, role, email_verified, banned_at
                     FROM users
                     WHERE LOWER(email) = LOWER($1)
                     FOR UPDATE`,
                    [identity.email]
                );
                user = result.rows[0] || null;

                if (user && !user.email_verified) {
                    throw new OAuthError(
                        "Verify the email address on your existing NEXHOST account before linking this provider."
                    );
                }

                if (!user) {
                    const userId = crypto.randomUUID();
                    const username = await randomUsername(client, identity.email);
                    result = await client.query(
                        `INSERT INTO users
                         (id, username, email, password_hash, email_verified, terms_accepted_at, terms_version)
                         VALUES ($1, $2, $3, $4, 1, CURRENT_TIMESTAMP, '2026-12-29')
                         RETURNING id, username, email, role, email_verified`,
                        [userId, username, identity.email, generatedPasswordHash]
                    );
                    user = result.rows[0];
                }

                await client.query(
                    `INSERT INTO oauth_accounts
                     (provider, provider_user_id, user_id)
                     VALUES ($1, $2, $3)`,
                    [identity.provider, identity.providerUserId, user.id]
                );
            }

            if (!user || !user.email_verified) {
                throw new OAuthError(
                    "This NEXHOST account is not eligible for provider sign-in."
                );
            }

            if (user.banned_at) {
                throw new OAuthError(
                    "This account has been suspended. Contact NEXHOST Support for assistance."
                );
            }

            return user;
        }, { isolationLevel: "SERIALIZABLE" });
    } catch (error) {
        if (error.code === "23505") {
            throw new OAuthError(
                "This provider identity or email is already linked to another NEXHOST account. Sign in with the linked account."
            );
        }
        throw error;
    }
}

function callback(provider) {
    return async (req, res) => {
        clearStateCookie(res);
        res.setHeader("Cache-Control", "no-store");
        try {
            if (req.query.error) throw new OAuthError("Sign-in was cancelled or declined.");
            const code = typeof req.query.code === "string" ? req.query.code : "";
            const state = typeof req.query.state === "string" ? req.query.state : "";
            if (!code || code.length > 4096 || !state) {
                throw new OAuthError("The sign-in response was incomplete. Please try again.");
            }
            const verifier = consumeState(req, provider, state);
            const identity = provider === "google"
                ? await googleIdentity(code, verifier)
                : await githubIdentity(code, verifier);
            const user = await findOrCreateAccount(identity);
            const session = await createSession(user.id);
            return res.redirect(302,
                publicBaseUrl() + "/#oauth_token=" + encodeURIComponent(session.token));
        } catch (error) {
            console.error("[OAUTH CALLBACK]", provider, error.message);
            let destination = "/";
            try {
                destination = publicBaseUrl() + "/#oauth_error=" +
                    encodeURIComponent(error instanceof OAuthError
                        ? error.message : "Sign-in could not be completed. Please try again.");
            } catch {
                destination = "/";
            }
            return res.redirect(302, destination);
        }
    };
}

module.exports = {
    googleStart: start("google"),
    googleCallback: callback("google"),
    githubStart: start("github"),
    githubCallback: callback("github")
};
