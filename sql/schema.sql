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
    simplybook_admin_login TEXT,
    simplybook_admin_password_enc TEXT,
    datacx_endpoint TEXT,
    datacx_auth_header_enc TEXT,
    datacx_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    datacx_test_mode BOOLEAN NOT NULL DEFAULT FALSE,
    booking_page_path TEXT,
    storefront_domain TEXT,
    shopify_multipass_secret_enc TEXT,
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

-- =========================================================================
-- Package Purchases, Credits, Redemptions, DataCX & Day-Wise Automation
-- =========================================================================

CREATE TABLE IF NOT EXISTS package_purchases (
    id TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    package_id TEXT NOT NULL,
    package_name TEXT NOT NULL,
    package_duration INT,
    package_duration_type TEXT,
    status TEXT NOT NULL DEFAULT 'pending_payment',
    customer_name TEXT,
    customer_email TEXT NOT NULL,
    customer_phone TEXT,
    shopify_customer_id TEXT,
    simplybook_client_id TEXT,
    simplybook_invoice_id TEXT,
    simplybook_instance_id TEXT,
    simplybook_client_token_enc TEXT,
    simplybook_sync_status TEXT NOT NULL DEFAULT 'not_synced',
    simplybook_sync_error TEXT,
    purchase_date DATE,
    start_date DATE NOT NULL,
    expiry_date DATE NOT NULL,
    store_timezone TEXT,
    original_price NUMERIC(12, 2) NOT NULL DEFAULT 0,
    tax_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    discount_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    final_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    paid_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    coupon_applied BOOLEAN NOT NULL DEFAULT FALSE,
    coupon_code TEXT,
    coupon_title TEXT,
    discount_type TEXT,
    discount_value NUMERIC(12, 2),
    payment_method TEXT,
    payment_status TEXT NOT NULL DEFAULT 'pending',
    transaction_id TEXT,
    payment_session_id TEXT,
    package_snapshot_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_package_purchases_shop_email
    ON package_purchases (shop, LOWER(customer_email));

CREATE INDEX IF NOT EXISTS idx_package_purchases_shop_status
    ON package_purchases (shop, status);

CREATE TABLE IF NOT EXISTS package_service_credits (
    id TEXT PRIMARY KEY,
    purchase_id TEXT NOT NULL REFERENCES package_purchases(id) ON DELETE CASCADE,
    shop TEXT NOT NULL,
    service_id TEXT NOT NULL,
    service_name TEXT NOT NULL,
    total_qty INT NOT NULL,
    used_qty INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (purchase_id, service_id)
);

CREATE INDEX IF NOT EXISTS idx_package_service_credits_purchase
    ON package_service_credits (purchase_id);

CREATE TABLE IF NOT EXISTS package_redemptions (
    id TEXT PRIMARY KEY,
    purchase_id TEXT NOT NULL REFERENCES package_purchases(id) ON DELETE CASCADE,
    shop TEXT NOT NULL,
    service_id TEXT NOT NULL,
    service_name TEXT,
    service_duration INT,
    booking_id TEXT,
    booking_code TEXT,
    booking_hash TEXT,
    provider_id TEXT,
    provider_name TEXT,
    appointment_date DATE,
    appointment_time TEXT,
    status TEXT NOT NULL DEFAULT 'confirmed',
    idempotency_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_package_redemptions_purchase
    ON package_redemptions (purchase_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_package_redemptions_idemp
    ON package_redemptions (shop, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS automation_rules (
    id TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    rule_scope TEXT NOT NULL DEFAULT 'package',
    name TEXT NOT NULL,
    event_name TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    package_id TEXT,
    service_id TEXT,
    trigger_reference TEXT NOT NULL DEFAULT 'package_start_date',
    day_offsets_json JSONB NOT NULL DEFAULT '[]',
    range_end_day INT,
    range_mode TEXT NOT NULL DEFAULT 'start_day',
    send_hour INT NOT NULL DEFAULT 9,
    responsible_team TEXT,
    description TEXT,
    include_booking_urls BOOLEAN NOT NULL DEFAULT TRUE,
    skip_if_exhausted BOOLEAN NOT NULL DEFAULT FALSE,
    skip_if_booked BOOLEAN NOT NULL DEFAULT FALSE,
    respect_expiry BOOLEAN NOT NULL DEFAULT TRUE,
    expiry_behavior TEXT NOT NULL DEFAULT 'clamp_to_expiry',
    property_mappings_json JSONB NOT NULL DEFAULT '[]',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_automation_rules_shop
    ON automation_rules (shop, enabled);

CREATE TABLE IF NOT EXISTS scheduled_events (
    id TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    purchase_id TEXT NOT NULL REFERENCES package_purchases(id) ON DELETE CASCADE,
    rule_id TEXT NOT NULL,
    redemption_id TEXT,
    dedupe_key TEXT UNIQUE NOT NULL,
    event_name TEXT NOT NULL,
    program_day INT,
    scheduled_date DATE NOT NULL,
    scheduled_for TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    skip_reason TEXT,
    attempts INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    next_retry_at TIMESTAMPTZ,
    last_error TEXT,
    sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scheduled_events_due
    ON scheduled_events (status, scheduled_for);

CREATE INDEX IF NOT EXISTS idx_scheduled_events_shop_purchase
    ON scheduled_events (shop, purchase_id);

CREATE TABLE IF NOT EXISTS datacx_delivery_logs (
    id TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    scheduled_event_id TEXT,
    purchase_id TEXT,
    rule_id TEXT,
    event_name TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    message_id TEXT NOT NULL,
    is_test BOOLEAN NOT NULL DEFAULT FALSE,
    request_payload_json JSONB,
    http_status INT,
    response_body TEXT,
    success BOOLEAN NOT NULL DEFAULT FALSE,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_datacx_delivery_logs_shop
    ON datacx_delivery_logs (shop, created_at DESC);
