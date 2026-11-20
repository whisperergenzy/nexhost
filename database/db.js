const { DatabaseSync } = require("node:sqlite");
const fs = require("fs");
const path = require("path");

const storageDir = path.join(__dirname, "../storage");

if (!fs.existsSync(storageDir)) {
    fs.mkdirSync(storageDir, { recursive: true });
}

const databasePath = path.join(storageDir, "nexhost.sqlite");

const db = new DatabaseSync(databasePath);

// Database configuration
db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
`);

// Initialize schema
const schemaPath = path.join(__dirname, "schema.sql");
const schema = fs.readFileSync(schemaPath, "utf8");


db.exec(schema);

// ROLLBACK_METADATA_MIGRATION
const rollbackMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 3"
).get();

if (!rollbackMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        const columns = db.prepare(
            "PRAGMA table_info(deployments)"
        ).all();

        if (!columns.some(column => column.name === "rollback_of")) {
            db.exec(
                "ALTER TABLE deployments ADD COLUMN rollback_of TEXT"
            );
        }

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (3)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 3 applied: rollback metadata.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}


// PASSWORD_RESET_MIGRATION
const passwordResetMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 4"
).get();

if (!passwordResetMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS password_reset_tokens (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                expires_at TEXT NOT NULL,
                used_at TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user
            ON password_reset_tokens(user_id);
        `);

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (4)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 4 applied: password reset tokens.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}


// SUPPORT_TICKETS_MIGRATION
const supportMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 5"
).get();

if (!supportMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS support_tickets (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                subject TEXT NOT NULL,
                category TEXT NOT NULL CHECK (
                    category IN ('technical', 'account', 'billing', 'deployment', 'other')
                ),
                priority TEXT NOT NULL DEFAULT 'normal' CHECK (
                    priority IN ('low', 'normal', 'high', 'urgent')
                ),
                status TEXT NOT NULL DEFAULT 'open' CHECK (
                    status IN ('open', 'in_progress', 'resolved', 'closed')
                ),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS support_messages (
                id TEXT PRIMARY KEY,
                ticket_id TEXT NOT NULL,
                sender_id TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE,
                FOREIGN KEY(sender_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_support_tickets_user
            ON support_tickets(user_id);

            CREATE INDEX IF NOT EXISTS idx_support_tickets_status
            ON support_tickets(status);

            CREATE INDEX IF NOT EXISTS idx_support_messages_ticket
            ON support_messages(ticket_id);
        `);

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (5)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 5 applied: support tickets.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}


// EMAIL_VERIFICATION_MIGRATION
const emailVerificationMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 6"
).get();

if (!emailVerificationMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        const userColumns = db.prepare(
            "PRAGMA table_info(users)"
        ).all();

        if (!userColumns.some(column => column.name === "email_verified")) {
            db.exec(`
                ALTER TABLE users
                ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1
                CHECK(email_verified IN (0, 1))
            `);
        }

        db.exec(`
            CREATE TABLE IF NOT EXISTS email_verification_codes (
                user_id TEXT PRIMARY KEY,
                code_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                last_sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_email_verification_expiry
            ON email_verification_codes(expires_at);
        `);

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (6)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 6 applied: email verification.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}


// BOT_CONFIGURATION_MIGRATION
const botConfigMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 7"
).get();

if (!botConfigMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        const botColumns = db.prepare(
            "PRAGMA table_info(bots)"
        ).all();

        if (!botColumns.some(column => column.name === "startup_args")) {
            db.exec(
                "ALTER TABLE bots ADD COLUMN startup_args TEXT NOT NULL DEFAULT '[]'"
            );
        }

        db.exec(`
            CREATE TABLE IF NOT EXISTS bot_environment_variables (
                bot_id TEXT NOT NULL,
                name TEXT NOT NULL,
                iv TEXT NOT NULL,
                auth_tag TEXT NOT NULL,
                ciphertext TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (bot_id, name),
                FOREIGN KEY(bot_id) REFERENCES bots(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_bot_environment_variables_bot
            ON bot_environment_variables(bot_id);
        `);

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (7)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 7 applied: bot configuration.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}


 // GIT_DEPLOYMENT_METADATA_MIGRATION
const gitMetadataMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 8"
).get();

if (!gitMetadataMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        db.exec("CREATE TABLE IF NOT EXISTS deployment_git_sources (deployment_id TEXT PRIMARY KEY, repo_url TEXT NOT NULL, branch TEXT NOT NULL, commit_sha TEXT NOT NULL, FOREIGN KEY(deployment_id) REFERENCES deployments(id) ON DELETE CASCADE)");

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (8)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 8 applied: Git deployment metadata.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}


// SUPPORT_EMAIL_MIGRATION
const supportEmailMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 9"
).get();

if (!supportEmailMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS support_email_events (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL UNIQUE,
                mailbox TEXT NOT NULL,
                uid_validity TEXT NOT NULL,
                uid INTEGER NOT NULL,
                ticket_id TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(ticket_id) REFERENCES support_tickets(id)
                    ON DELETE CASCADE,
                UNIQUE(mailbox, uid_validity, uid)
            );

            CREATE INDEX IF NOT EXISTS idx_support_email_events_ticket
            ON support_email_events(ticket_id);
        `);

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (9)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 9 applied: support email tracking.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

// BOT_RUNTIME_QUOTAS_MIGRATION
const botRuntimeQuotaMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 10"
).get();

if (!botRuntimeQuotaMigration) {
    db.exec("BEGIN IMMEDIATE");

    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS bot_runtime_reservations (
                bot_id TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('starting', 'running')),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(bot_id) REFERENCES bots(id) ON DELETE CASCADE,
                FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_bot_runtime_reservations_owner
            ON bot_runtime_reservations(owner_id);
        `);

        db.prepare(
            "INSERT OR IGNORE INTO schema_migrations(version) VALUES (10)"
        ).run();

        db.exec("COMMIT");
        console.log("[DATABASE] Migration 10 applied: runtime quotas.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}


const usernameMigration = db.prepare("SELECT version FROM schema_migrations WHERE version = 11").get();
if (!usernameMigration) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const userColumns = db.prepare("PRAGMA table_info(users)").all();
        if (!userColumns.some(column => column.name === "username")) db.exec("ALTER TABLE users ADD COLUMN username TEXT");
        const missing = db.prepare("SELECT id, email FROM users WHERE username IS NULL OR trim(username) = '' ORDER BY created_at, id").all();
        const exists = db.prepare("SELECT 1 FROM users WHERE username = ? COLLATE NOCASE");
        const update = db.prepare("UPDATE users SET username = ? WHERE id = ?");
        for (const user of missing) {
            let base = String(user.email || "").split("@")[0].toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "").slice(0, 18);
            if (base.length < 3) base = "user";
            let name = base, suffix = 1;
            while (exists.get(name)) { const tail = String(suffix++); name = base.slice(0, 24 - tail.length - 1) + "_" + tail; }
            update.run(name, user.id);
        }
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE)");
        db.prepare("INSERT OR IGNORE INTO schema_migrations(version) VALUES (11)").run();
        db.exec("COMMIT");
        console.log("[DATABASE] Migration 11 applied: usernames.");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
}

// OAUTH_ACCOUNTS_MIGRATION
const oauthAccountsMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 12"
).get();

if (!oauthAccountsMigration) {
    db.exec("BEGIN IMMEDIATE");
    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS oauth_accounts (
                provider TEXT NOT NULL CHECK(provider IN ('google', 'github')),
                provider_user_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY(provider, provider_user_id),
                UNIQUE(provider, user_id),
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user
            ON oauth_accounts(user_id);
        `);
        db.prepare("INSERT OR IGNORE INTO schema_migrations(version) VALUES (12)").run();
        db.exec("COMMIT");
        console.log("[DATABASE] Migration 12 applied: OAuth accounts.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

// ACCOUNT_DELETION_MIGRATION
const accountDeletionMigration = db.prepare(
    "SELECT version FROM schema_migrations WHERE version = 13"
).get();

if (!accountDeletionMigration) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const userColumns = db.prepare("PRAGMA table_info(users)").all();
        if (!userColumns.some(column => column.name === "deletion_pending")) {
            db.exec("ALTER TABLE users ADD COLUMN deletion_pending INTEGER NOT NULL DEFAULT 0 CHECK(deletion_pending IN (0, 1))");
        }
        db.prepare("INSERT OR IGNORE INTO schema_migrations(version) VALUES (13)").run();
        db.exec("COMMIT");
        console.log("[DATABASE] Migration 13 applied: account deletion state.");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

console.log("[DATABASE] SQLite initialized successfully.");

function closeDatabase() {
    db.close();
}

module.exports = {
    db,
    closeDatabase
};
