const MIGRATIONS = [
    {
        version: 1,
        name: "base users, bots, and deployments",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    email TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'user'
                        CHECK (role IN ('user', 'admin')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_ci
                    ON users (LOWER(email));

                CREATE TABLE IF NOT EXISTS bots (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    runtime TEXT NOT NULL DEFAULT 'node',
                    entry_file TEXT NOT NULL DEFAULT 'index.js',
                    status TEXT NOT NULL DEFAULT 'stopped'
                        CHECK (status IN ('stopped', 'running', 'crashed')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (owner_id, name)
                );

                CREATE INDEX IF NOT EXISTS idx_bots_owner ON bots(owner_id);

                CREATE TABLE IF NOT EXISTS deployments (
                    id TEXT PRIMARY KEY,
                    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
                    version INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'installing', 'starting', 'running', 'failed', 'stopped')),
                    source_type TEXT NOT NULL DEFAULT 'upload'
                        CHECK (source_type IN ('upload', 'git')),
                    source_ref TEXT,
                    started_at TIMESTAMPTZ,
                    finished_at TIMESTAMPTZ,
                    error_message TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (bot_id, version)
                );

                CREATE INDEX IF NOT EXISTS idx_deployments_bot ON deployments(bot_id);
                CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments(status);
            `);
        }
    },
    {
        version: 2,
        name: "user sessions",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    token_hash TEXT NOT NULL UNIQUE,
                    expires_at TIMESTAMPTZ NOT NULL,
                    revoked_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
                CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
            `);
        }
    },
    {
        version: 3,
        name: "deployment rollback metadata",
        async up(client) {
            await client.query(
                "ALTER TABLE deployments ADD COLUMN IF NOT EXISTS rollback_of TEXT"
            );
        }
    },
    {
        version: 4,
        name: "password reset tokens",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS password_reset_tokens (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    token_hash TEXT NOT NULL UNIQUE,
                    expires_at TIMESTAMPTZ NOT NULL,
                    used_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user
                    ON password_reset_tokens(user_id);
            `);
        }
    },
    {
        version: 5,
        name: "support tickets and messages",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS support_tickets (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    subject TEXT NOT NULL,
                    category TEXT NOT NULL
                        CHECK (category IN ('technical', 'account', 'billing', 'deployment', 'other')),
                    priority TEXT NOT NULL DEFAULT 'normal'
                        CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
                    status TEXT NOT NULL DEFAULT 'open'
                        CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE TABLE IF NOT EXISTS support_messages (
                    id TEXT PRIMARY KEY,
                    ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
                    sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    message TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON support_tickets(user_id);
                CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status);
                CREATE INDEX IF NOT EXISTS idx_support_messages_ticket ON support_messages(ticket_id);
            `);
        }
    },
    {
        version: 6,
        name: "email verification",
        async up(client) {
            await client.query(`
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS email_verified SMALLINT NOT NULL DEFAULT 1
                    CHECK (email_verified IN (0, 1));

                CREATE TABLE IF NOT EXISTS email_verification_codes (
                    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                    code_hash TEXT NOT NULL,
                    salt TEXT NOT NULL,
                    expires_at TIMESTAMPTZ NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    last_sent_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE INDEX IF NOT EXISTS idx_email_verification_expiry
                    ON email_verification_codes(expires_at);
            `);
        }
    },
    {
        version: 7,
        name: "bot startup and encrypted environment configuration",
        async up(client) {
            await client.query(`
                ALTER TABLE bots
                    ADD COLUMN IF NOT EXISTS startup_args TEXT NOT NULL DEFAULT '[]';

                CREATE TABLE IF NOT EXISTS bot_environment_variables (
                    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    iv TEXT NOT NULL,
                    auth_tag TEXT NOT NULL,
                    ciphertext TEXT NOT NULL,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (bot_id, name)
                );

                CREATE INDEX IF NOT EXISTS idx_bot_environment_variables_bot
                    ON bot_environment_variables(bot_id);
            `);
        }
    },
    {
        version: 8,
        name: "Git deployment metadata",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS deployment_git_sources (
                    deployment_id TEXT PRIMARY KEY
                        REFERENCES deployments(id) ON DELETE CASCADE,
                    repo_url TEXT NOT NULL,
                    branch TEXT NOT NULL,
                    commit_sha TEXT NOT NULL
                );
            `);
        }
    },
    {
        version: 9,
        name: "support email ingestion idempotency",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS support_email_events (
                    id TEXT PRIMARY KEY,
                    message_id TEXT NOT NULL UNIQUE,
                    mailbox TEXT NOT NULL,
                    uid_validity TEXT NOT NULL,
                    uid BIGINT NOT NULL,
                    ticket_id TEXT NOT NULL
                        REFERENCES support_tickets(id) ON DELETE CASCADE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (mailbox, uid_validity, uid)
                );

                CREATE INDEX IF NOT EXISTS idx_support_email_events_ticket
                    ON support_email_events(ticket_id);
            `);
        }
    },
    {
        version: 10,
        name: "bot runtime reservations",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS bot_runtime_reservations (
                    bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    state TEXT NOT NULL CHECK (state IN ('starting', 'running')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE INDEX IF NOT EXISTS idx_bot_runtime_reservations_owner
                    ON bot_runtime_reservations(owner_id);
            `);
        }
    },
    {
        version: 11,
        name: "case-insensitive unique usernames and legacy username backfill",
        async up(client) {
            await client.query(
                "ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT"
            );

            const missing = await client.query(`
                SELECT id, email
                FROM users
                WHERE username IS NULL OR BTRIM(username) = ''
                ORDER BY created_at, id
                FOR UPDATE
            `);

            for (const user of missing.rows) {
                let base = String(user.email || "")
                    .split("@")[0]
                    .toLowerCase()
                    .replace(/[^a-z0-9_]/g, "_")
                    .replace(/^_+|_+$/g, "")
                    .slice(0, 18);

                if (base.length < 3) base = "user";

                let username = base;
                let suffix = 1;

                while (true) {
                    const exists = await client.query(
                        "SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) AND id <> $2 LIMIT 1",
                        [username, user.id]
                    );

                    if (!exists.rowCount) break;

                    const tail = String(suffix++);
                    username = base.slice(0, 24 - tail.length - 1) + "_" + tail;
                }

                await client.query(
                    "UPDATE users SET username = $1 WHERE id = $2",
                    [username, user.id]
                );
            }

            await client.query(`
                CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_ci
                    ON users (LOWER(username))
                    WHERE username IS NOT NULL
            `);
        }
    },
    {
        version: 12,
        name: "OAuth account links",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS oauth_accounts (
                    provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
                    provider_user_id TEXT NOT NULL,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (provider, provider_user_id),
                    UNIQUE (provider, user_id)
                );

                CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user
                    ON oauth_accounts(user_id);
            `);
        }
    },
    {
        version: 13,
        name: "account deletion state",
        async up(client) {
            await client.query(`
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS deletion_pending SMALLINT NOT NULL DEFAULT 0
                    CHECK (deletion_pending IN (0, 1))
            `);
        }
    },
    {
        version: 14,
        name: "application servers and durable provisioning jobs",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS servers (
                    id TEXT PRIMARY KEY,
                    bot_id TEXT NOT NULL UNIQUE REFERENCES bots(id) ON DELETE CASCADE,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    application_type TEXT NOT NULL
                        CHECK (application_type IN ('bot', 'web', 'api', 'other')),
                    runtime TEXT NOT NULL
                        CHECK (runtime IN ('node', 'python')),
                    entry_file TEXT NOT NULL,
                    source_type TEXT NOT NULL
                        CHECK (source_type IN ('github', 'zip')),
                    source_url TEXT,
                    source_branch TEXT,
                    source_archive_path TEXT,
                    status TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN (
                            'awaiting_source', 'queued', 'provisioning',
                            'installing', 'starting', 'ready', 'running',
                            'stopped', 'failed', 'deleting'
                        )),
                    progress SMALLINT NOT NULL DEFAULT 0
                        CHECK (progress BETWEEN 0 AND 100),
                    status_message TEXT NOT NULL DEFAULT 'Waiting for provisioning worker',
                    failure_message TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    ready_at TIMESTAMPTZ,
                    UNIQUE (owner_id, name)
                );

                CREATE INDEX IF NOT EXISTS idx_servers_owner_created
                    ON servers(owner_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_servers_status
                    ON servers(status, updated_at);

                CREATE TABLE IF NOT EXISTS server_provisioning_jobs (
                    id TEXT PRIMARY KEY,
                    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    status TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
                    attempts INTEGER NOT NULL DEFAULT 0,
                    max_attempts INTEGER NOT NULL DEFAULT 3,
                    available_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    locked_at TIMESTAMPTZ,
                    locked_by TEXT,
                    last_error TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE INDEX IF NOT EXISTS idx_server_jobs_claim
                    ON server_provisioning_jobs(status, available_at, created_at);

                CREATE TABLE IF NOT EXISTS server_installation_events (
                    id BIGSERIAL PRIMARY KEY,
                    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
                    job_id TEXT REFERENCES server_provisioning_jobs(id) ON DELETE SET NULL,
                    level TEXT NOT NULL DEFAULT 'info'
                        CHECK (level IN ('info', 'success', 'warning', 'error')),
                    phase TEXT NOT NULL,
                    message TEXT NOT NULL,
                    progress SMALLINT CHECK (progress BETWEEN 0 AND 100),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE INDEX IF NOT EXISTS idx_server_install_events
                    ON server_installation_events(server_id, created_at);

                CREATE TABLE IF NOT EXISTS server_notification_attempts (
                    id BIGSERIAL PRIMARY KEY,
                    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
                    notification_type TEXT NOT NULL
                        CHECK (notification_type IN ('ready')),
                    recipient TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
                    attempts INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    sent_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (server_id, notification_type)
                );

                CREATE INDEX IF NOT EXISTS idx_server_notifications_retry
                    ON server_notification_attempts(status, updated_at);
            `);
        }
    },
    {
        version: 15,
        name: "separate server creation from application deployment",
        async up(client) {
            await client.query(`
                ALTER TABLE servers
                    DROP CONSTRAINT IF EXISTS servers_source_type_check;
                ALTER TABLE servers
                    ADD CONSTRAINT servers_source_type_check
                    CHECK (source_type IN ('none', 'github', 'zip'));
                ALTER TABLE servers
                    ADD COLUMN IF NOT EXISTS source_token_iv TEXT,
                    ADD COLUMN IF NOT EXISTS source_token_auth_tag TEXT,
                    ADD COLUMN IF NOT EXISTS source_token_ciphertext TEXT;
                ALTER TABLE server_notification_attempts
                    DROP CONSTRAINT IF EXISTS server_notification_attempts_notification_type_check;
                ALTER TABLE server_notification_attempts
                    ADD CONSTRAINT server_notification_attempts_notification_type_check
                    CHECK (notification_type IN ('created', 'ready'));
            `);
        }
    },

    {
        version: 16,
        name: "separate server workspace installation from source import",
        async up(client) {
            await client.query(`
                ALTER TABLE server_provisioning_jobs
                    ADD COLUMN IF NOT EXISTS job_type TEXT NOT NULL DEFAULT 'source_import';
                ALTER TABLE server_provisioning_jobs
                    DROP CONSTRAINT IF EXISTS server_provisioning_jobs_job_type_check;
                ALTER TABLE server_provisioning_jobs
                    ADD CONSTRAINT server_provisioning_jobs_job_type_check
                    CHECK (job_type IN ('server_install', 'source_import'));
                CREATE INDEX IF NOT EXISTS idx_server_jobs_type_claim
                    ON server_provisioning_jobs(job_type, status, available_at, created_at);
            `);

            // Existing queued jobs are application source imports. New server
            // creation jobs are explicitly tagged server_install.
        }
    },

    {
        version: 17,
        name: "administrator account bans",
        async up(client) {
            await client.query(`
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ,
                    ADD COLUMN IF NOT EXISTS banned_reason TEXT
            `);
        }
    },
    {
        version: 18,
        name: "restricted email access registry",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS restricted_emails (
                    email TEXT PRIMARY KEY,
                    action TEXT NOT NULL CHECK (action IN ('ban', 'delete')),
                    reason TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    released_at TIMESTAMPTZ,
                    released_by TEXT REFERENCES users(id) ON DELETE SET NULL
                );
                CREATE INDEX IF NOT EXISTS idx_restricted_emails_active
                    ON restricted_emails(created_at DESC)
                    WHERE released_at IS NULL;
            `);
        }
    },
    {
        version: 19,
        name: "staged application configuration and audit history",
        async up(client) {
            await client.query(`
                ALTER TABLE bots
                    ADD COLUMN IF NOT EXISTS node_version TEXT NOT NULL DEFAULT '22',
                    ADD COLUMN IF NOT EXISTS python_version TEXT NOT NULL DEFAULT '3.12',
                    ADD COLUMN IF NOT EXISTS config_revision INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS applied_config_revision INTEGER NOT NULL DEFAULT 0;

                CREATE TABLE IF NOT EXISTS bot_configuration_history (
                    id BIGSERIAL PRIMARY KEY,
                    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
                    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
                    change_type TEXT NOT NULL,
                    summary JSONB NOT NULL DEFAULT '{}'::jsonb,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE INDEX IF NOT EXISTS idx_bot_config_history_bot
                    ON bot_configuration_history(bot_id, created_at DESC);
            `);
        }
    },

    {
        version: 20,
        name: "persistent server activity center",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS server_activity_events (
                    id BIGSERIAL PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    server_id TEXT,
                    server_name TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    severity TEXT NOT NULL DEFAULT 'info'
                        CHECK (severity IN ('info', 'success', 'warning', 'error')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_server_activity_owner_created
                    ON server_activity_events(owner_id, created_at DESC);
            `);
        }
    },
    {
        version: 21,
        name: "persistent resource usage history",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS resource_usage_history (
                    id BIGSERIAL PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    sampled_at TIMESTAMPTZ NOT NULL,
                    average_cpu_percent DOUBLE PRECISION,
                    total_memory_mb DOUBLE PRECISION,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (owner_id, sampled_at),
                    CHECK (average_cpu_percent IS NULL OR average_cpu_percent >= 0),
                    CHECK (total_memory_mb IS NULL OR total_memory_mb >= 0)
                );
                CREATE INDEX IF NOT EXISTS idx_resource_history_owner_sampled
                    ON resource_usage_history(owner_id, sampled_at DESC);
            `);
        }
    },
    {
        version: 22,
        name: "server uptime monitoring and incident history",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS server_uptime_checks (
                    id BIGSERIAL PRIMARY KEY,
                    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    state TEXT NOT NULL CHECK (state IN ('up', 'down', 'paused', 'unknown')),
                    checked_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_server_uptime_checks_server_time
                    ON server_uptime_checks(server_id, checked_at DESC);
                CREATE INDEX IF NOT EXISTS idx_server_uptime_checks_owner_time
                    ON server_uptime_checks(owner_id, checked_at DESC);

                CREATE TABLE IF NOT EXISTS server_uptime_incidents (
                    id BIGSERIAL PRIMARY KEY,
                    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    resolved_at TIMESTAMPTZ,
                    resolution TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_server_uptime_one_open_incident
                    ON server_uptime_incidents(server_id) WHERE resolved_at IS NULL;
                CREATE INDEX IF NOT EXISTS idx_server_uptime_incidents_owner_time
                    ON server_uptime_incidents(owner_id, started_at DESC);
            `);
        }
    },
    {
        version: 23,
        name: "set verified NEXHOST support account role",
        async up(client) {
            // Fresh installations may not have a support account yet.
            // If it already exists, promote only the verified support address.
            await client.query(
                `UPDATE users
                 SET role = 'admin',
                     updated_at = CURRENT_TIMESTAMP
                 WHERE LOWER(email) = $1
                   AND email_verified = 1`,
                ["nexhostsupport@gmail.com"]
            );
        }
    },
    {
        version: 24,
        name: "persistent dashboard notifications",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS dashboard_notifications (
                    id BIGSERIAL PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    server_id TEXT,
                    server_name TEXT NOT NULL DEFAULT 'Server',
                    title TEXT NOT NULL,
                    message TEXT NOT NULL DEFAULT '',
                    severity TEXT NOT NULL DEFAULT 'info'
                        CHECK (severity IN ('info', 'success', 'warning', 'error')),
                    read_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_dashboard_notifications_owner_created
                    ON dashboard_notifications(owner_id, created_at DESC, id DESC);
                CREATE INDEX IF NOT EXISTS idx_dashboard_notifications_unread
                    ON dashboard_notifications(owner_id, created_at DESC)
                    WHERE read_at IS NULL;
            `);
        }
    },
    {
        version: 25,
        name: "payment billing foundation",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS payment_plans (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
                    currency CHAR(3) NOT NULL DEFAULT 'XAF',
                    billing_interval TEXT NOT NULL DEFAULT 'monthly'
                        CHECK (billing_interval IN ('free', 'monthly', 'yearly', 'one_time')),
                    server_limit INTEGER NOT NULL DEFAULT 1 CHECK (server_limit >= 0),
                    running_server_limit INTEGER NOT NULL DEFAULT 1 CHECK (running_server_limit >= 0),
                    storage_limit_bytes BIGINT NOT NULL DEFAULT 0 CHECK (storage_limit_bytes >= 0),
                    features JSONB NOT NULL DEFAULT '{}'::jsonb,
                    allowed_payment_methods JSONB NOT NULL DEFAULT '["mtn_momo", "orange_money", "bank", "crypto"]'::jsonb,
                    is_active BOOLEAN NOT NULL DEFAULT TRUE,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_payment_plans_active_sort
                    ON payment_plans(is_active, sort_order, amount_minor);

                CREATE TABLE IF NOT EXISTS payment_orders (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    plan_id TEXT NOT NULL REFERENCES payment_plans(id) ON DELETE RESTRICT,
                    plan_name TEXT NOT NULL,
                    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
                    currency CHAR(3) NOT NULL,
                    payment_method TEXT NOT NULL
                        CHECK (payment_method IN ('mtn_momo', 'orange_money', 'bank', 'crypto')),
                    status TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'paid', 'failed', 'cancelled', 'expired')),
                    idempotency_key TEXT NOT NULL,
                    expires_at TIMESTAMPTZ,
                    paid_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE(owner_id, idempotency_key)
                );
                CREATE INDEX IF NOT EXISTS idx_payment_orders_owner_created
                    ON payment_orders(owner_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_payment_orders_status_expiry
                    ON payment_orders(status, expires_at);

                CREATE TABLE IF NOT EXISTS payment_transactions (
                    id TEXT PRIMARY KEY,
                    order_id TEXT NOT NULL REFERENCES payment_orders(id) ON DELETE CASCADE,
                    provider TEXT NOT NULL,
                    payment_method TEXT NOT NULL
                        CHECK (payment_method IN ('mtn_momo', 'orange_money', 'bank', 'crypto')),
                    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
                    currency CHAR(3) NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'succeeded', 'failed', 'reversed')),
                    provider_reference TEXT,
                    provider_event_id TEXT,
                    safe_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
                    verified_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_transactions_provider_event
                    ON payment_transactions(provider, provider_event_id)
                    WHERE provider_event_id IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_payment_transactions_order
                    ON payment_transactions(order_id, created_at DESC);

                CREATE TABLE IF NOT EXISTS subscriptions (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    plan_id TEXT NOT NULL REFERENCES payment_plans(id) ON DELETE RESTRICT,
                    order_id TEXT REFERENCES payment_orders(id) ON DELETE SET NULL,
                    status TEXT NOT NULL
                        CHECK (status IN ('trialing', 'active', 'past_due', 'cancelled', 'expired')),
                    starts_at TIMESTAMPTZ NOT NULL,
                    ends_at TIMESTAMPTZ,
                    cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_subscriptions_owner_status
                    ON subscriptions(owner_id, status, ends_at DESC);

                INSERT INTO payment_plans
                    (id, name, description, amount_minor, currency, billing_interval,
                     server_limit, running_server_limit, storage_limit_bytes,
                     features, allowed_payment_methods, is_active, sort_order)
                VALUES
                    ('free-testing', 'Free Testing', 'A planned free tier for testing NEXHOST services. Provisioning is not enabled yet.',
                     0, 'XAF', 'free', 1, 1, 536870912,
                     '{"testing": true, "provisioning_enabled": false}'::jsonb,
                     '[]'::jsonb, TRUE, 0)
                ON CONFLICT (id) DO NOTHING;
            `);
        }
    },
    {
        version: 26,
        name: "verified payment subscription linkage",
        async up(client) {
            await client.query(`
                ALTER TABLE payment_orders
                    ADD COLUMN IF NOT EXISTS subscription_id TEXT
                    REFERENCES subscriptions(id) ON DELETE SET NULL;
                CREATE INDEX IF NOT EXISTS idx_payment_orders_subscription
                    ON payment_orders(subscription_id)
                    WHERE subscription_id IS NOT NULL;
            `);
        }
    },
    {
        version: 27,
        name: "payment reconciliation audit observations",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS payment_reconciliation_events (
                    id TEXT PRIMARY KEY,
                    order_id TEXT NOT NULL REFERENCES payment_orders(id) ON DELETE RESTRICT,
                    actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
                    payment_method TEXT NOT NULL CHECK (payment_method IN ('bank', 'crypto')),
                    result TEXT NOT NULL CHECK (result IN (
                        'observed', 'not_found', 'pending',
                        'amount_mismatch', 'reference_mismatch', 'needs_follow_up'
                    )),
                    external_reference TEXT CHECK (external_reference IS NULL OR char_length(external_reference) <= 180),
                    observed_amount_minor BIGINT CHECK (observed_amount_minor IS NULL OR observed_amount_minor >= 0),
                    observed_currency CHAR(3) CHECK (observed_currency IS NULL OR observed_currency ~ '^[A-Z]{3}$'),
                    network_asset TEXT CHECK (network_asset IS NULL OR char_length(network_asset) <= 80),
                    note TEXT NOT NULL CHECK (char_length(note) BETWEEN 5 AND 500),
                    CHECK (payment_method = 'crypto' OR network_asset IS NULL),
                    CHECK (result <> 'observed' OR external_reference IS NOT NULL),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_payment_reconciliation_events_order
                    ON payment_reconciliation_events(order_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_payment_reconciliation_events_actor
                    ON payment_reconciliation_events(actor_id, created_at DESC);
                CREATE OR REPLACE FUNCTION nexhost_reconciliation_event_immutable()
                RETURNS trigger
                LANGUAGE plpgsql
                AS $$
                BEGIN
                    RAISE EXCEPTION 'Payment reconciliation audit events are immutable.';
                    RETURN OLD;
                END;
                $$;
                DROP TRIGGER IF EXISTS trg_payment_reconciliation_events_immutable
                    ON payment_reconciliation_events;
                CREATE TRIGGER trg_payment_reconciliation_events_immutable
                    BEFORE UPDATE OR DELETE ON payment_reconciliation_events
                    FOR EACH ROW EXECUTE FUNCTION nexhost_reconciliation_event_immutable();
            `);
        }
    },
    {
        version: 28,
        name: "enable two-server free testing plan with resource caps",
        async up(client) {
            await client.query(`
                UPDATE payment_plans
                SET description = 'Free testing plan with two servers, capped CPU and memory resources.',
                    server_limit = 2,
                    running_server_limit = 2,
                    features = COALESCE(features, '{}'::jsonb) || jsonb_build_object(
                        'testing', TRUE,
                        'provisioning_enabled', TRUE,
                        'cpu_limit', 0.5,
                        'memory_limit_mb', 512
                    ),
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = 'free-testing'
                  AND billing_interval = 'free'
                  AND amount_minor = 0
            `);
        }
    },
    {
        version: 29,
        name: "publish premium hosting plan catalogue",
        async up(client) {
            await client.query(`
                INSERT INTO payment_plans
                    (id, name, description, amount_minor, currency, billing_interval,
                     server_limit, running_server_limit, storage_limit_bytes,
                     features, allowed_payment_methods, is_active, sort_order)
                VALUES
                    ('premium-starter', 'Starter', 'For small bots and lightweight applications. Includes up to three servers with balanced resources.',
                     2500, 'XAF', 'monthly', 3, 2, 10737418240,
                     '{"provisioning_enabled": false, "payment_coming_soon": true, "cpu_limit": 1, "memory_limit_mb": 1024}'::jsonb,
                     '[]'::jsonb, TRUE, 10),
                    ('premium-growth', 'Growth', 'For growing projects and multiple applications that need more CPU, memory and storage.',
                     5000, 'XAF', 'monthly', 10, 5, 26843545600,
                     '{"provisioning_enabled": false, "payment_coming_soon": true, "cpu_limit": 2, "memory_limit_mb": 2048}'::jsonb,
                     '[]'::jsonb, TRUE, 20),
                    ('premium-professional', 'Professional', 'For resource-intensive applications and larger workloads with expanded server capacity.',
                     10000, 'XAF', 'monthly', 25, 10, 53687091200,
                     '{"provisioning_enabled": false, "payment_coming_soon": true, "cpu_limit": 4, "memory_limit_mb": 4096}'::jsonb,
                     '[]'::jsonb, TRUE, 30)
                ON CONFLICT (id) DO NOTHING;
        `);
        }
    },
    {
        version: 30,
        name: "per-server subscriptions, regional pricing, storage add-ons, receipts and refunds",
        async up(client) {
            const statements = [
                "UPDATE payment_plans",
                "SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP",
                "WHERE id IN ('premium-starter', 'premium-growth', 'premium-professional');",
                "",
                "CREATE TABLE IF NOT EXISTS server_products (",
                "    id TEXT PRIMARY KEY,",
                "    name TEXT NOT NULL,",
                "    description TEXT NOT NULL DEFAULT '',",
                "    cpu_cores NUMERIC(5,2) NOT NULL CHECK (cpu_cores > 0 AND cpu_cores <= 64),",
                "    memory_mb INTEGER NOT NULL CHECK (memory_mb >= 64 AND memory_mb <= 65536),",
                "    included_storage_bytes BIGINT NOT NULL CHECK (included_storage_bytes >= 0),",
                "    base_amount_minor BIGINT NOT NULL CHECK (base_amount_minor >= 0),",
                "    base_currency CHAR(3) NOT NULL DEFAULT 'USD' CHECK (base_currency = 'USD'),",
                "    billing_interval TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_interval = 'monthly'),",
                "    is_active BOOLEAN NOT NULL DEFAULT FALSE,",
                "    sort_order INTEGER NOT NULL DEFAULT 0,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,",
                "    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP",
                ");",
                "",
                "CREATE TABLE IF NOT EXISTS regional_server_prices (",
                "    id TEXT PRIMARY KEY,",
                "    product_id TEXT NOT NULL REFERENCES server_products(id) ON DELETE RESTRICT,",
                "    country_code CHAR(2) NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),",
                "    currency CHAR(3) NOT NULL,",
                "    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),",
                "    payment_method TEXT NOT NULL,",
                "    is_active BOOLEAN NOT NULL DEFAULT TRUE,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,",
                "    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,",
                "    UNIQUE (product_id, country_code, currency, payment_method)",
                ");",
                "",
                "ALTER TABLE payment_orders ALTER COLUMN plan_id DROP NOT NULL;",
                "ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS order_type TEXT NOT NULL DEFAULT 'legacy_plan' CHECK (order_type IN ('legacy_plan','server_purchase','server_upgrade','storage_addon','renewal'));",
                "ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS product_id TEXT REFERENCES server_products(id) ON DELETE RESTRICT;",
                "ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS server_id TEXT;",
                "ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS country_code CHAR(2);",
                "ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS auto_renew BOOLEAN NOT NULL DEFAULT FALSE;",
                "",
                "CREATE TABLE IF NOT EXISTS server_subscriptions (",
                "    id TEXT PRIMARY KEY,",
                "    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,",
                "    server_id TEXT NOT NULL,",
                "    product_id TEXT NOT NULL REFERENCES server_products(id) ON DELETE RESTRICT,",
                "    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','past_due','grace_period','cancelled','expired','suspended')),",
                "    currency CHAR(3) NOT NULL,",
                "    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),",
                "    auto_renew BOOLEAN NOT NULL DEFAULT FALSE,",
                "    current_period_start TIMESTAMPTZ,",
                "    current_period_end TIMESTAMPTZ,",
                "    grace_period_end TIMESTAMPTZ,",
                "    cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,",
                "    downgrade_product_id TEXT REFERENCES server_products(id) ON DELETE RESTRICT,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,",
                "    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,",
                "    UNIQUE (server_id)",
                ");",
                "",
                "CREATE TABLE IF NOT EXISTS server_storage_addons (",
                "    id TEXT PRIMARY KEY,",
                "    subscription_id TEXT NOT NULL REFERENCES server_subscriptions(id) ON DELETE RESTRICT,",
                "    storage_gb INTEGER NOT NULL CHECK (storage_gb > 0 AND storage_gb % 10 = 0),",
                "    currency CHAR(3) NOT NULL,",
                "    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),",
                "    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','expired')),",
                "    current_period_start TIMESTAMPTZ,",
                "    current_period_end TIMESTAMPTZ,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP",
                ");",
                "",
                "CREATE TABLE IF NOT EXISTS payment_receipts (",
                "    id TEXT PRIMARY KEY,",
                "    order_id TEXT NOT NULL UNIQUE REFERENCES payment_orders(id) ON DELETE RESTRICT,",
                "    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,",
                "    receipt_number TEXT NOT NULL UNIQUE,",
                "    amount_minor BIGINT NOT NULL,",
                "    currency CHAR(3) NOT NULL,",
                "    receipt_data JSONB NOT NULL DEFAULT '{}'::jsonb,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP",
                ");",
                "",
                "CREATE TABLE IF NOT EXISTS payment_refund_requests (",
                "    id TEXT PRIMARY KEY,",
                "    order_id TEXT NOT NULL REFERENCES payment_orders(id) ON DELETE RESTRICT,",
                "    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,",
                "    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),",
                "    reason TEXT NOT NULL DEFAULT '',",
                "    status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','under_review','approved','rejected','processed')),",
                "    reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,",
                "    review_note TEXT,",
                "    provider_refund_reference TEXT,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,",
                "    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP",
                ");",
                "",
                "CREATE TABLE IF NOT EXISTS billing_audit_events (",
                "    id BIGSERIAL PRIMARY KEY,",
                "    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,",
                "    event_type TEXT NOT NULL,",
                "    entity_type TEXT NOT NULL,",
                "    entity_id TEXT NOT NULL,",
                "    details JSONB NOT NULL DEFAULT '{}'::jsonb,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP",
                ");",
                "",
                "CREATE TABLE IF NOT EXISTS payment_webhook_events (",
                "    id BIGSERIAL PRIMARY KEY,",
                "    provider TEXT NOT NULL,",
                "    provider_event_id TEXT NOT NULL,",
                "    payload_digest TEXT NOT NULL,",
                "    processed_at TIMESTAMPTZ,",
                "    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,",
                "    UNIQUE (provider, provider_event_id)",
                ");",
            ];
            await client.query(statements.join("\n"));
        }
    },

    {
        version: 31,
        name: "server purchase configuration and workspace source state",
        async up(client) {
            await client.query(`
                ALTER TABLE payment_orders
                    ADD COLUMN IF NOT EXISTS server_config JSONB;

                ALTER TABLE servers
                    DROP CONSTRAINT IF EXISTS servers_source_type_check;
                ALTER TABLE servers
                    ADD CONSTRAINT servers_source_type_check
                    CHECK (source_type IN ('none', 'github', 'zip'));

                ALTER TABLE regional_server_prices
                    DROP CONSTRAINT IF EXISTS regional_server_prices_payment_method_check;
                ALTER TABLE regional_server_prices
                    ADD CONSTRAINT regional_server_prices_payment_method_check
                    CHECK (payment_method IN ('mtn_momo', 'orange_money', 'bank', 'crypto'));
            `);
        }
    },
    {
        version: 32,
        name: "publish the first per-server Premium Starter product",
        async up(client) {
            await client.query(`
                INSERT INTO server_products
                    (id, name, description, cpu_cores, memory_mb,
                     included_storage_bytes, base_amount_minor, base_currency,
                     billing_interval, is_active, sort_order)
                VALUES
                    ('premium-server-starter', 'Starter',
                     'Entry-level Premium server for small bots and lightweight applications. Includes 1 vCPU, 1 GB RAM and 10 GB storage.',
                     1, 1024, 10737418240, 100, 'USD', 'monthly', TRUE, 10)
                ON CONFLICT (id) DO NOTHING;
            `);
        }
    },
    {
        version: 33,
        name: "publish Premium Server Levels 2 and 3",
        async up(client) {
            await client.query(`
                INSERT INTO server_products
                    (id, name, description, cpu_cores, memory_mb,
                     included_storage_bytes, base_amount_minor, base_currency,
                     billing_interval, is_active, sort_order)
                VALUES
                    ('premium-server-level-2', 'Premium Server Level 2',
                     'For growing applications that need more processing power. Includes 2 vCPU, 2 GB RAM and 20 GB storage.',
                     2, 2048, 21474836480, 200, 'USD', 'monthly', TRUE, 20),
                    ('premium-server-level-3', 'Premium Server Level 3',
                     'For demanding applications that need higher capacity. Includes 4 vCPU, 4 GB RAM and 40 GB storage.',
                     4, 4096, 42949672960, 400, 'USD', 'monthly', TRUE, 30)
                ON CONFLICT (id) DO UPDATE SET
                    name = EXCLUDED.name,
                    description = EXCLUDED.description,
                    cpu_cores = EXCLUDED.cpu_cores,
                    memory_mb = EXCLUDED.memory_mb,
                    included_storage_bytes = EXCLUDED.included_storage_bytes,
                    base_amount_minor = EXCLUDED.base_amount_minor,
                    base_currency = EXCLUDED.base_currency,
                    billing_interval = EXCLUDED.billing_interval,
                    is_active = TRUE,
                    sort_order = EXCLUDED.sort_order,
                    updated_at = CURRENT_TIMESTAMP;
            `);
        }
    },
    {
        version: 34,
        name: "configure Cameroon MTN Mobile Money Premium server prices",
        async up(client) {
            await client.query(`
                INSERT INTO regional_server_prices
                    (id, product_id, country_code, currency, payment_method, amount_minor, is_active)
                VALUES
                    ('regional-cm-mtn-starter', 'premium-server-starter', 'CM', 'XAF', 'mtn_momo', 600, TRUE),
                    ('regional-cm-mtn-level-2', 'premium-server-level-2', 'CM', 'XAF', 'mtn_momo', 1200, TRUE),
                    ('regional-cm-mtn-level-3', 'premium-server-level-3', 'CM', 'XAF', 'mtn_momo', 2400, TRUE)
                ON CONFLICT (product_id, country_code, currency, payment_method)
                DO UPDATE SET amount_minor = EXCLUDED.amount_minor,
                              is_active = TRUE,
                              updated_at = CURRENT_TIMESTAMP;
            `);
        }
    },    {
        version: 35,
        name: "configure Cameroon Orange Money Premium server prices",
        async up(client) {
            await client.query(`
                INSERT INTO regional_server_prices
                    (id, product_id, country_code, currency, payment_method, amount_minor, is_active)
                VALUES
                    ('regional-cm-orange-starter', 'premium-server-starter', 'CM', 'XAF', 'orange_money', 600, TRUE),
                    ('regional-cm-orange-level-2', 'premium-server-level-2', 'CM', 'XAF', 'orange_money', 1200, TRUE),
                    ('regional-cm-orange-level-3', 'premium-server-level-3', 'CM', 'XAF', 'orange_money', 2400, TRUE)
                ON CONFLICT (product_id, country_code, currency, payment_method)
                DO UPDATE SET amount_minor = EXCLUDED.amount_minor,
                              is_active = TRUE,
                              updated_at = CURRENT_TIMESTAMP;
            `);
        }
    },
    {
        version: 36,
        name: "allow unavailable bot execution status",
        async up(client) {
            await client.query(`
                ALTER TABLE bots
                    DROP CONSTRAINT IF EXISTS bots_status_check;

                ALTER TABLE bots
                    ADD CONSTRAINT bots_status_check
                    CHECK (status IN ('stopped', 'running', 'crashed', 'unavailable'));
            `);
        }
    },
    {
        version: 37,
        name: "per-server Git deployment workspace",
        async up(client) {
            await client.query(`
                CREATE TABLE IF NOT EXISTS server_git_settings (
                    bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
                    folder TEXT NOT NULL DEFAULT '/',
                    auto_deploy BOOLEAN NOT NULL DEFAULT FALSE,
                    show_on_github BOOLEAN NOT NULL DEFAULT FALSE,
                    restart_after_deploy BOOLEAN NOT NULL DEFAULT FALSE,
                    start_if_offline BOOLEAN NOT NULL DEFAULT FALSE,
                    webhook_secret_iv TEXT,
                    webhook_secret_auth_tag TEXT,
                    webhook_secret_ciphertext TEXT,
                    deployed_deployment_id TEXT
                        REFERENCES deployments(id) ON DELETE SET NULL,
                    deployed_commit_sha TEXT,
                    pending_commit_sha TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                ALTER TABLE deployments
                    ADD COLUMN IF NOT EXISTS trigger_type TEXT NOT NULL DEFAULT 'manual',
                    ADD COLUMN IF NOT EXISTS initiated_by_user_id TEXT
                        REFERENCES users(id) ON DELETE SET NULL,
                    ADD COLUMN IF NOT EXISTS initiated_by_label TEXT,
                    ADD COLUMN IF NOT EXISTS warning_message TEXT,
                    ADD COLUMN IF NOT EXISTS restart_action TEXT;

                ALTER TABLE deployments
                    DROP CONSTRAINT IF EXISTS deployments_trigger_type_check;
                ALTER TABLE deployments
                    ADD CONSTRAINT deployments_trigger_type_check
                    CHECK (trigger_type IN ('manual', 'webhook', 'rollback', 'import'));

                ALTER TABLE deployments
                    DROP CONSTRAINT IF EXISTS deployments_status_check;
                ALTER TABLE deployments
                    ADD CONSTRAINT deployments_status_check
                    CHECK (status IN (
                        'queued', 'installing', 'starting', 'running',
                        'failed', 'stopped', 'succeeded'
                    ));

                ALTER TABLE deployment_git_sources
                    ADD COLUMN IF NOT EXISTS commit_message TEXT,
                    ADD COLUMN IF NOT EXISTS commit_author TEXT,
                    ADD COLUMN IF NOT EXISTS committed_at TIMESTAMPTZ,
                    ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT '/',
                    ADD COLUMN IF NOT EXISTS file_manifest JSONB,
                    ADD COLUMN IF NOT EXISTS github_deployment_id BIGINT,
                    ADD COLUMN IF NOT EXISTS status_publish_error TEXT;

                -- Migrations run at boot, before any import worker starts, so
                -- Git deployments still in flight were interrupted. Close them
                -- so the uniqueness index below can always be created.
                UPDATE deployments
                   SET status = 'failed',
                       finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
                       error_message = COALESCE(error_message, 'Deployment was interrupted before it completed.')
                 WHERE source_type = 'git'
                   AND status IN ('queued', 'installing', 'starting');

                -- At most one in-flight Git deployment per server, enforced by
                -- the database as well as the in-process lifecycle lock.
                CREATE UNIQUE INDEX IF NOT EXISTS idx_deployments_one_active_git
                    ON deployments (bot_id)
                    WHERE source_type = 'git'
                      AND status IN ('queued', 'installing', 'starting');

                CREATE TABLE IF NOT EXISTS git_webhook_deliveries (
                    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
                    delivery_id TEXT NOT NULL,
                    event TEXT NOT NULL,
                    commit_sha TEXT,
                    outcome TEXT NOT NULL,
                    deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
                    received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (bot_id, delivery_id)
                );

                CREATE INDEX IF NOT EXISTS idx_git_webhook_deliveries_received
                    ON git_webhook_deliveries (received_at);
            `);
        }
    },
    {
        version: 38,
        name: "align server capacities with common hosting tiers",
        async up(client) {
            // Free: 1 GB storage, one running server. Paid levels move to the
            // RAM-heavier 1 vCPU/2 GB, 2 vCPU/4 GB, 4 vCPU/8 GB shape that other
            // hosting platforms sell. Prices are intentionally unchanged.
            await client.query(`
                UPDATE payment_plans
                   SET storage_limit_bytes = 1073741824,
                       running_server_limit = 1,
                       updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'free-testing';

                UPDATE payment_plans SET features = features || '{"cpu_limit": 1, "memory_limit_mb": 2048}'::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = 'premium-starter';
                UPDATE payment_plans SET features = features || '{"cpu_limit": 2, "memory_limit_mb": 4096}'::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = 'premium-growth';
                UPDATE payment_plans SET features = features || '{"cpu_limit": 4, "memory_limit_mb": 8192}'::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = 'premium-professional';

                UPDATE server_products
                   SET memory_mb = 2048,
                       description = 'Entry-level Premium server for small bots and lightweight applications. Includes 1 vCPU, 2 GB RAM and 10 GB storage.',
                       updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'premium-server-starter';
                UPDATE server_products
                   SET memory_mb = 4096,
                       description = 'For growing applications that need more processing power. Includes 2 vCPU, 4 GB RAM and 20 GB storage.',
                       updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'premium-server-level-2';
                UPDATE server_products
                   SET memory_mb = 8192,
                       description = 'For demanding applications that need higher capacity. Includes 4 vCPU, 8 GB RAM and 40 GB storage.',
                       updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'premium-server-level-3';
            `);
        }
    },
    {
        version: 39,
        name: "match server plans to Silly Development capacities and prices",
        async up(client) {
            // Three paid server levels with fixed capacities and prices:
            //   Standard 0.5 vCPU / 512 MB / 2 GB  (GBP 0.75 ~ 600 XAF)
            //   Plus     1.25 vCPU / 1.25 GB / 5 GB (GBP 1.75 ~ 1,400 XAF)
            //   Ultra    2.5 vCPU / 2.5 GB / 10 GB  (GBP 3.50 ~ 2,750 XAF)
            // USD base amounts are converted from GBP and are only a fallback for
            // countries without a regional price.
            await client.query(`
                UPDATE server_products SET name = 'Standard', cpu_cores = 0.5, memory_mb = 512,
                    included_storage_bytes = 2147483648, base_amount_minor = 100,
                    description = 'Twice a free server. For a bot in a few big servers, or one whose cache keeps it near the free limit. Includes 0.5 vCPU, 512 MB RAM and 2 GB storage.',
                    updated_at = CURRENT_TIMESTAMP WHERE id = 'premium-server-starter';
                UPDATE server_products SET name = 'Plus', cpu_cores = 1.25, memory_mb = 1280,
                    included_storage_bytes = 5368709120, base_amount_minor = 235,
                    description = 'Five times a free server. For a bot with a dashboard or API beside it, or one that processes images or files. Includes 1.25 vCPU, 1.25 GB RAM and 5 GB storage.',
                    updated_at = CURRENT_TIMESTAMP WHERE id = 'premium-server-level-2';
                UPDATE server_products SET name = 'Ultra', cpu_cores = 2.5, memory_mb = 2560,
                    included_storage_bytes = 10737418240, base_amount_minor = 470,
                    description = 'Ten times a free server. For heavy caches, steady web traffic, or several workers in one server. Includes 2.5 vCPU, 2.5 GB RAM and 10 GB storage.',
                    updated_at = CURRENT_TIMESTAMP WHERE id = 'premium-server-level-3';

                UPDATE regional_server_prices SET amount_minor = 600, updated_at = CURRENT_TIMESTAMP
                    WHERE product_id = 'premium-server-starter' AND country_code = 'CM' AND currency = 'XAF';
                UPDATE regional_server_prices SET amount_minor = 1400, updated_at = CURRENT_TIMESTAMP
                    WHERE product_id = 'premium-server-level-2' AND country_code = 'CM' AND currency = 'XAF';
                UPDATE regional_server_prices SET amount_minor = 2750, updated_at = CURRENT_TIMESTAMP
                    WHERE product_id = 'premium-server-level-3' AND country_code = 'CM' AND currency = 'XAF';

                -- Pricing is per server, so the older per-account premium plans are
                -- withdrawn from sale (existing subscriptions keep working).
                UPDATE payment_plans SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP
                    WHERE id IN ('premium-starter', 'premium-growth', 'premium-professional');
            `);
        }
    },
    {
        version: 40,
        name: "free tier is a real entitlement",
        async up(client) {
            // The free plan row was a placeholder (1 server, 0.5 vCPU, 512 MB).
            // Align it with the published free tier so the database and the
            // no-subscription fallback in code describe the same allowance.
            await client.query(`
                UPDATE payment_plans
                   SET name = 'Free',
                       description = 'Free tier: 2 servers per account, 1 running, 0.25 vCPU, 256 MB RAM and 1 GB storage each.',
                       server_limit = 2,
                       running_server_limit = 1,
                       storage_limit_bytes = 1073741824,
                       features = COALESCE(features, '{}'::jsonb) || jsonb_build_object(
                           'provisioning_enabled', TRUE,
                           'cpu_limit', 0.25,
                           'memory_limit_mb', 256
                       ),
                       updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'free-testing'
                   AND billing_interval = 'free'
                   AND amount_minor = 0
            `);
        }
    },
    {
        version: 41,
        name: "record acceptance of the terms",
        async up(client) {
            await client.query(`
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ,
                    ADD COLUMN IF NOT EXISTS terms_version TEXT;
            `);
        }
    },
    {
        version: 42,
        name: "public addresses for web and API servers",
        async up(client) {
            await client.query(`
                ALTER TABLE servers ADD COLUMN IF NOT EXISTS public_slug TEXT;
                ALTER TABLE servers ADD COLUMN IF NOT EXISTS app_port INTEGER NOT NULL DEFAULT 8080;
                ALTER TABLE servers ADD COLUMN IF NOT EXISTS host_port INTEGER;
                ALTER TABLE servers ADD COLUMN IF NOT EXISTS public_enabled BOOLEAN NOT NULL DEFAULT TRUE;

                ALTER TABLE servers DROP CONSTRAINT IF EXISTS servers_app_port_range;
                ALTER TABLE servers ADD CONSTRAINT servers_app_port_range
                    CHECK (app_port BETWEEN 1024 AND 65535);

                ALTER TABLE servers DROP CONSTRAINT IF EXISTS servers_public_slug_format;
                ALTER TABLE servers ADD CONSTRAINT servers_public_slug_format
                    CHECK (public_slug IS NULL OR public_slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$');

                CREATE UNIQUE INDEX IF NOT EXISTS servers_public_slug_unique
                    ON servers (public_slug) WHERE public_slug IS NOT NULL;
                CREATE UNIQUE INDEX IF NOT EXISTS servers_host_port_unique
                    ON servers (host_port) WHERE host_port IS NOT NULL;
            `);
        }
    },

    {
        version: 43,
        name: "server backups, lapse retention and renewal reminders",
        async up(client) {
            await client.query(`
                ALTER TABLE server_subscriptions
                    ADD COLUMN IF NOT EXISTS billing_interval TEXT NOT NULL DEFAULT 'monthly'
                        CHECK (billing_interval IN ('monthly', 'yearly')),
                    ADD COLUMN IF NOT EXISTS purge_after TIMESTAMPTZ;

                CREATE INDEX IF NOT EXISTS idx_server_subscriptions_lifecycle
                    ON server_subscriptions(status, current_period_end, grace_period_end, purge_after);

                CREATE TABLE IF NOT EXISTS server_backups (
                    id TEXT PRIMARY KEY,
                    server_id TEXT NOT NULL,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    kind TEXT NOT NULL CHECK (kind IN ('manual', 'automatic')),
                    file_name TEXT NOT NULL,
                    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_server_backups_server
                    ON server_backups(server_id, created_at DESC);

                CREATE TABLE IF NOT EXISTS server_billing_notices (
                    subscription_id TEXT NOT NULL,
                    period_end TIMESTAMPTZ NOT NULL,
                    kind TEXT NOT NULL,
                    sent_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (subscription_id, period_end, kind)
                );
            `);
        }
    },

    {
        version: 44,
        name: "prepaid account balances",
        async up(client) {
            await client.query(`
                ALTER TABLE payment_orders DROP CONSTRAINT IF EXISTS payment_orders_order_type_check;
                ALTER TABLE payment_orders ADD CONSTRAINT payment_orders_order_type_check
                    CHECK (order_type IN ('legacy_plan', 'server_purchase', 'server_upgrade', 'storage_addon', 'renewal', 'balance_topup'));

                CREATE TABLE IF NOT EXISTS account_balances (
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    currency TEXT NOT NULL CHECK (currency IN ('USD', 'XAF')),
                    balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (owner_id, currency)
                );

                CREATE TABLE IF NOT EXISTS account_balance_ledger (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    currency TEXT NOT NULL CHECK (currency IN ('USD', 'XAF')),
                    amount_minor BIGINT NOT NULL CHECK (amount_minor <> 0),
                    kind TEXT NOT NULL CHECK (kind IN ('topup', 'debit', 'refund')),
                    reference_id TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_balance_ledger_reference
                    ON account_balance_ledger(reference_id, kind) WHERE reference_id IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_balance_ledger_owner
                    ON account_balance_ledger(owner_id, created_at DESC);
            `);
        }
    },

    {
        version: 45,
        name: "balance ledger accountability",
        async up(client) {
            await client.query(`
                ALTER TABLE account_balance_ledger
                    ADD COLUMN IF NOT EXISTS actor_id TEXT,
                    ADD COLUMN IF NOT EXISTS note TEXT;
            `);
        }
    },

    {
        version: 46,
        name: "remember which workloads should be running",
        async up(client) {
            await client.query(`
                ALTER TABLE bots ADD COLUMN IF NOT EXISTS keep_running BOOLEAN NOT NULL DEFAULT FALSE;
                -- Only what is really running now; older server statuses can be stale.
                UPDATE bots SET keep_running = TRUE WHERE status = 'running';
            `);
        }
    },
];

async function runPostgresMigrations(database) {
    if (
        !database ||
        typeof database.query !== "function" ||
        typeof database.withTransaction !== "function"
    ) {
        throw new TypeError("PostgreSQL query and transaction functions are required.");
    }

    await database.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    const newlyApplied = [];

    await database.withTransaction(async client => {
        // A single transaction and advisory lock prevent two app instances
        // from applying the same migration concurrently.
        await client.query("SELECT pg_advisory_xact_lock(721, 13)");

        const appliedResult = await client.query(
            "SELECT version FROM schema_migrations ORDER BY version"
        );
        const applied = new Set(appliedResult.rows.map(row => Number(row.version)));
        const supported = new Set(MIGRATIONS.map(migration => migration.version));

        for (const version of applied) {
            if (!supported.has(version)) {
                throw new Error(
                    `PostgreSQL database contains unsupported migration version ${version}.`
                );
            }
        }

        for (const migration of MIGRATIONS) {
            if (applied.has(migration.version)) continue;

            await migration.up(client);

            await client.query(
                "INSERT INTO schema_migrations (version) VALUES ($1)",
                [migration.version]
            );

            newlyApplied.push(migration);
        }
    });

    for (const migration of newlyApplied) {
        console.log(
            `[POSTGRES] Migration ${migration.version} applied: ${migration.name}.`
        );
    }
}

module.exports = { MIGRATIONS, runPostgresMigrations };
