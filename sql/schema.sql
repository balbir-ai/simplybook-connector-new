-- PostgreSQL schema for multi-store Shopify SimplyBook Connector
-- Tables are also created automatically on startup via api/db.js (ensureSchema).

CREATE TABLE IF NOT EXISTS shopify_sessions (
    id TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    state TEXT,
    is_online BOOLEAN NOT NULL DEFAULT FALSE,
    scope TEXT,
    expires TIMESTAMPTZ,
    access_token TEXT,
    online_access_info JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_shopify_sessions_shop
    ON shopify_sessions (shop);

CREATE TABLE IF NOT EXISTS store_settings (
    shop TEXT PRIMARY KEY,
    booking_success_url TEXT,
    booking_cancel_url TEXT,
    currency TEXT NOT NULL DEFAULT 'EUR',
    simplybook_company_login TEXT,
    simplybook_api_key_enc TEXT,
    simplybook_api_secret_enc TEXT,
    simplybook_country_field_hash TEXT,
    stripe_secret_key_enc TEXT,
    stripe_webhook_secret_enc TEXT,
    paypal_client_id TEXT,
    paypal_client_secret_enc TEXT,
    paypal_webhook_id TEXT,
    paypal_mode TEXT NOT NULL DEFAULT 'sandbox',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS processed_payments (
    payment_key TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    booking_id TEXT,
    provider TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_processed_payments_shop
    ON processed_payments (shop);

CREATE TABLE IF NOT EXISTS booking_attempts (
    attempt_key TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    status TEXT NOT NULL,
    booking_id TEXT,
    response_json JSONB,
    expires_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_booking_attempts_expires
    ON booking_attempts (expires_at);

CREATE INDEX IF NOT EXISTS idx_booking_attempts_shop_booking
    ON booking_attempts (shop, booking_id);
