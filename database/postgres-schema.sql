-- REFERENCE ONLY — DO NOT EXECUTE DIRECTLY.
-- The authoritative ordered PostgreSQL migrations are in postgres-migrations.js.
-- This file is retained as a human-readable schema reference and may drift.
-- Startup remains blocked until SQLite data and persistent storage are migrated
-- and verified. Never use this file to mark migration versions as applied.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user'
        CHECK (role IN ('user', 'admin')),
    email_verified SMALLINT NOT NULL DEFAULT 1
        CHECK (email_verified IN (0, 1)),
    deletion_pending SMALLINT NOT NULL DEFAULT 0
        CHECK (deletion_pending IN (0, 1)),
    banned_at TIMESTAMPTZ,
    banned_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_ci
    ON users (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_ci
    ON users (LOWER(username))
    WHERE username IS NOT NULL;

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

CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    runtime TEXT NOT NULL DEFAULT 'node',
    entry_file TEXT NOT NULL DEFAULT 'index.js',
    startup_args TEXT NOT NULL DEFAULT '[]',
    node_version TEXT NOT NULL DEFAULT '22',
    python_version TEXT NOT NULL DEFAULT '3.12',
    config_revision INTEGER NOT NULL DEFAULT 0,
    applied_config_revision INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'stopped'
        CHECK (status IN ('stopped', 'running', 'crashed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(owner_id, name)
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
    rollback_of TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(bot_id, version)
);
CREATE INDEX IF NOT EXISTS idx_deployments_bot ON deployments(bot_id);
CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments(status);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id);

CREATE TABLE IF NOT EXISTS support_tickets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('technical', 'account', 'billing', 'deployment', 'other')),
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON support_tickets(user_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status);

CREATE TABLE IF NOT EXISTS support_messages (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_support_messages_ticket ON support_messages(ticket_id);

CREATE TABLE IF NOT EXISTS email_verification_codes (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_sent_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_email_verification_expiry ON email_verification_codes(expires_at);

CREATE TABLE IF NOT EXISTS bot_environment_variables (
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    iv TEXT NOT NULL,
    auth_tag TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (bot_id, name)
);
CREATE INDEX IF NOT EXISTS idx_bot_environment_variables_bot ON bot_environment_variables(bot_id);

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

CREATE TABLE IF NOT EXISTS deployment_git_sources (
    deployment_id TEXT PRIMARY KEY REFERENCES deployments(id) ON DELETE CASCADE,
    repo_url TEXT NOT NULL,
    branch TEXT NOT NULL,
    commit_sha TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS support_email_events (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,
    mailbox TEXT NOT NULL,
    uid_validity TEXT NOT NULL,
    uid BIGINT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(mailbox, uid_validity, uid)
);
CREATE INDEX IF NOT EXISTS idx_support_email_events_ticket ON support_email_events(ticket_id);

CREATE TABLE IF NOT EXISTS bot_runtime_reservations (
    bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('starting', 'running')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bot_runtime_reservations_owner ON bot_runtime_reservations(owner_id);

CREATE TABLE IF NOT EXISTS oauth_accounts (
    provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
    provider_user_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider, provider_user_id),
    UNIQUE(provider, user_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user ON oauth_accounts(user_id);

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

-- Migration versions are recorded individually by postgres-migrations.js.


-- Payment and subscription foundation (migration 25)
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

-- Initial free testing tier catalog entry. Provisioning remains disabled until
-- plan-based quotas and trial lifecycle enforcement are implemented.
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

-- Link an order to the subscription created by trusted payment settlement.
ALTER TABLE payment_orders
    ADD COLUMN IF NOT EXISTS subscription_id TEXT
    REFERENCES subscriptions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_payment_orders_subscription
    ON payment_orders(subscription_id)
    WHERE subscription_id IS NOT NULL;


-- Append-only staff observations for manual bank and crypto reconciliation.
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
    observed_currency CHAR(3) CHECK (observed_currency IS NULL OR observed_currency ~ '^[A-Z]{3}
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_payment_reconciliation_events_order
    ON payment_reconciliation_events(order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_reconciliation_events_actor
    ON payment_reconciliation_events(actor_id, created_at DESC);
CREATE OR REPLACE FUNCTION nexhost_reconciliation_event_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $
BEGIN
    RAISE EXCEPTION 'Payment reconciliation audit events are immutable.';
END;
$;
DROP TRIGGER IF EXISTS trg_payment_reconciliation_events_immutable
    ON payment_reconciliation_events;
CREATE TRIGGER trg_payment_reconciliation_events_immutable
    BEFORE UPDATE OR DELETE ON payment_reconciliation_events
    FOR EACH ROW EXECUTE FUNCTION nexhost_reconciliation_event_immutable();
),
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
