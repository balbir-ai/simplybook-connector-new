const { Pool } = require('pg');
const { Session } = require('@shopify/shopify-api');
const { encryptSecret, decryptSecret, maskSecret } = require('./crypto');

const DEFAULT_COUNTRY_FIELD_HASH = 'af52b1079ef44e95cda69a8e74506899';
const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const memoryStoreSettings = new Map();
const memoryProcessedPayments = new Set();
const memoryBookingAttempts = new Map();

let pool = null;
let schemaReadyPromise = null;
let warnedNoDb = false;

function normalizeShop(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '');
    return SHOP_DOMAIN_RE.test(cleaned) ? cleaned : null;
}

function getDatabaseUrl() {
    return (
        process.env.DATABASE_URL ||
        process.env.POSTGRES_URL ||
        process.env.POSTGRES_PRISMA_URL ||
        process.env.POSTGRES_URL_NON_POOLING ||
        ''
    ).trim();
}

function isDatabaseConfigured() {
    return Boolean(getDatabaseUrl());
}

function shouldUseSsl(connectionString) {
    const explicit = (process.env.DATABASE_SSL || '').trim().toLowerCase();
    if (explicit === 'false' || explicit === '0') return false;
    if (explicit === 'true' || explicit === '1') return true;
    return (
        Boolean(process.env.VERCEL) ||
        /sslmode=(require|verify-ca|verify-full)/i.test(connectionString) ||
        /(neon\.tech|supabase\.co|supabase\.com|vercel-storage\.com|amazonaws\.com|render\.com)/i.test(connectionString)
    );
}

function sanitizeConnectionStringForSsl(rawUrl, useSsl) {
    if (!useSsl) return rawUrl;
    try {
        const parsed = new URL(rawUrl);
        parsed.searchParams.delete('sslmode');
        parsed.searchParams.delete('uselibpqcompat');
        parsed.searchParams.delete('pgbouncer');
        return parsed.toString();
    } catch {
        return rawUrl;
    }
}

function getPool() {
    const rawUrl = getDatabaseUrl();
    if (!rawUrl) {
        if (!warnedNoDb) {
            warnedNoDb = true;
            console.warn(
                '[DB] DATABASE_URL / POSTGRES_URL is not configured; using ephemeral in-memory storage. Configure PostgreSQL for multi-store persistence on Vercel.'
            );
        }
        return null;
    }

    if (!pool) {
        const useSsl = shouldUseSsl(rawUrl);
        const connectionString = sanitizeConnectionStringForSsl(rawUrl, useSsl);
        pool = new Pool({
            connectionString,
            ssl: useSsl ? { rejectUnauthorized: false } : undefined,
            max: 5,
            idleTimeoutMillis: 10000,
            connectionTimeoutMillis: 10000
        });
        pool.on('error', (err) => {
            console.error('[DB] Unexpected PostgreSQL pool error:', err.message);
        });
    }

    return pool;
}

async function ensureSchema() {
    const db = getPool();
    if (!db) return;

    if (!schemaReadyPromise) {
        schemaReadyPromise = (async () => {
            await db.query(`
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
            `);
            await db.query(`
                CREATE INDEX IF NOT EXISTS idx_shopify_sessions_shop
                ON shopify_sessions (shop);
            `);
            await db.query(`
                CREATE TABLE IF NOT EXISTS store_settings (
                    shop TEXT PRIMARY KEY,
                    booking_success_url TEXT,
                    booking_cancel_url TEXT,
                    currency TEXT NOT NULL DEFAULT 'EUR',
                    simplybook_company_login TEXT,
                    simplybook_api_key_enc TEXT,
                    simplybook_api_secret_enc TEXT,
                    simplybook_widget_api_key_enc TEXT,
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
            `);
            // Safe idempotent column migrations for existing store_settings tables
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS simplybook_widget_api_key_enc TEXT;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS simplybook_admin_login TEXT;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS simplybook_admin_password_enc TEXT;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS datacx_endpoint TEXT;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS datacx_auth_header_enc TEXT;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS datacx_enabled BOOLEAN NOT NULL DEFAULT FALSE;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS datacx_test_mode BOOLEAN NOT NULL DEFAULT FALSE;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS booking_page_path TEXT;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS storefront_domain TEXT;`);
            await db.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS shopify_multipass_secret_enc TEXT;`);
            await db.query(`
                CREATE TABLE IF NOT EXISTS processed_payments (
                    payment_key TEXT PRIMARY KEY,
                    shop TEXT NOT NULL,
                    booking_id TEXT,
                    provider TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
            await db.query(`
                CREATE INDEX IF NOT EXISTS idx_processed_payments_shop
                ON processed_payments (shop);
            `);
            await db.query(`
                CREATE TABLE IF NOT EXISTS booking_attempts (
                    attempt_key TEXT PRIMARY KEY,
                    shop TEXT NOT NULL,
                    status TEXT NOT NULL,
                    booking_id TEXT,
                    response_json JSONB,
                    expires_at TIMESTAMPTZ NOT NULL,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
            await db.query(`
                CREATE INDEX IF NOT EXISTS idx_booking_attempts_expires
                ON booking_attempts (expires_at);
            `);
            await db.query(`
                CREATE INDEX IF NOT EXISTS idx_booking_attempts_shop_booking
                ON booking_attempts (shop, booking_id);
            `);
            await db.query(`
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
            `);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_package_purchases_shop_email ON package_purchases (shop, LOWER(customer_email));`);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_package_purchases_shop_status ON package_purchases (shop, status);`);
            await db.query(`ALTER TABLE package_purchases ADD COLUMN IF NOT EXISTS shopify_customer_id TEXT;`);
            await db.query(`ALTER TABLE package_purchases ADD COLUMN IF NOT EXISTS simplybook_invoice_id TEXT;`);
            await db.query(`ALTER TABLE package_purchases ADD COLUMN IF NOT EXISTS simplybook_client_token_enc TEXT;`);
            await db.query(`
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
            `);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_package_service_credits_purchase ON package_service_credits (purchase_id);`);
            await db.query(`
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
            `);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_package_redemptions_purchase ON package_redemptions (purchase_id);`);
            await db.query(`ALTER TABLE package_redemptions ADD COLUMN IF NOT EXISTS service_duration INT;`);
            await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_package_redemptions_idemp ON package_redemptions (shop, idempotency_key) WHERE idempotency_key IS NOT NULL;`);
            await db.query(`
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
            `);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_automation_rules_shop ON automation_rules (shop, enabled);`);
            await db.query(`ALTER TABLE automation_rules ADD COLUMN IF NOT EXISTS rule_scope TEXT NOT NULL DEFAULT 'package';`);
            await db.query(`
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
            `);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_scheduled_events_due ON scheduled_events (status, scheduled_for);`);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_scheduled_events_shop_purchase ON scheduled_events (shop, purchase_id);`);
            await db.query(`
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
            `);
            await db.query(`CREATE INDEX IF NOT EXISTS idx_datacx_delivery_logs_shop ON datacx_delivery_logs (shop, created_at DESC);`);
        })().catch((err) => {
            schemaReadyPromise = null;
            throw err;
        });
    }

    return schemaReadyPromise;
}

function rowToSession(row) {
    if (!row) return undefined;
    const sessionData = {
        id: row.id,
        shop: row.shop,
        state: row.state || '',
        isOnline: Boolean(row.is_online),
        scope: row.scope || undefined,
        expires: row.expires ? new Date(row.expires) : undefined,
        accessToken: row.access_token || undefined,
        onlineAccessInfo: row.online_access_info || undefined
    };
    return new Session(sessionData);
}

class PostgresSessionStorage {
    async storeSession(session) {
        await ensureSchema();
        const db = getPool();
        const obj = typeof session.toObject === 'function' ? session.toObject() : session;

        await db.query(
            `INSERT INTO shopify_sessions
                (id, shop, state, is_online, scope, expires, access_token, online_access_info, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
             ON CONFLICT (id) DO UPDATE SET
                shop = EXCLUDED.shop,
                state = EXCLUDED.state,
                is_online = EXCLUDED.is_online,
                scope = EXCLUDED.scope,
                expires = EXCLUDED.expires,
                access_token = EXCLUDED.access_token,
                online_access_info = EXCLUDED.online_access_info,
                updated_at = NOW()`,
            [
                obj.id,
                obj.shop,
                obj.state || null,
                Boolean(obj.isOnline),
                obj.scope || null,
                obj.expires ? new Date(obj.expires) : null,
                obj.accessToken || null,
                obj.onlineAccessInfo ? JSON.stringify(obj.onlineAccessInfo) : null
            ]
        );
        return true;
    }

    async loadSession(id) {
        await ensureSchema();
        const db = getPool();
        const { rows } = await db.query(
            'SELECT * FROM shopify_sessions WHERE id = $1 LIMIT 1',
            [id]
        );
        return rowToSession(rows[0]);
    }

    async deleteSession(id) {
        await ensureSchema();
        const db = getPool();
        await db.query('DELETE FROM shopify_sessions WHERE id = $1', [id]);
        return true;
    }

    async deleteSessions(ids) {
        if (!Array.isArray(ids) || ids.length === 0) return true;
        await ensureSchema();
        const db = getPool();
        await db.query('DELETE FROM shopify_sessions WHERE id = ANY($1::text[])', [ids]);
        return true;
    }

    async findSessionsByShop(shop) {
        await ensureSchema();
        const db = getPool();
        const normalized = normalizeShop(shop) || shop;
        const { rows } = await db.query(
            'SELECT * FROM shopify_sessions WHERE shop = $1',
            [normalized]
        );
        return rows.map(rowToSession);
    }

    async deleteSessionsByShop(shop) {
        await ensureSchema();
        const db = getPool();
        const normalized = normalizeShop(shop) || shop;
        await db.query('DELETE FROM shopify_sessions WHERE shop = $1', [normalized]);
        return true;
    }
}

function getEnvFallbackSettings(shop) {
    const defaultSuccess = shop ? `https://${shop}/pages/booking-success` : '';
    const defaultCancel = shop ? `https://${shop}/pages/booking-cancel` : '';

    return {
        shop: shop || null,
        bookingSuccessUrl: (process.env.BOOKING_SUCCESS_URL || defaultSuccess).trim(),
        bookingCancelUrl: (process.env.BOOKING_CANCEL_URL || defaultCancel).trim(),
        currency: (process.env.DEFAULT_CURRENCY || 'EUR').trim().toUpperCase(),
        simplybookCompanyLogin: (process.env.SIMPLYBOOK_COMPANY_LOGIN || '').trim(),
        simplybookApiKey: (process.env.SIMPLYBOOK_API_KEY || '').trim(),
        simplybookApiSecret: (process.env.SIMPLYBOOK_API_SECRET || '').trim(),
        simplybookWidgetApiKey: (process.env.SIMPLYBOOK_WIDGET_API_KEY || '').trim(),
        simplybookCountryFieldHash: (process.env.SIMPLYBOOK_COUNTRY_FIELD_HASH || '').trim(),
        stripeSecretKey: (process.env.STRIPE_SECRET_KEY || '').trim(),
        stripeWebhookSecret: (process.env.STRIPE_WEBHOOK_SECRET || '').trim(),
        paypalClientId: (process.env.PAYPAL_CLIENT_ID || '').trim(),
        paypalClientSecret: (process.env.PAYPAL_CLIENT_SECRET || '').trim(),
        paypalWebhookId: (process.env.PAYPAL_WEBHOOK_ID || '').trim(),
        paypalMode: process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox',
        simplybookAdminLogin: (process.env.SIMPLYBOOK_ADMIN_LOGIN || '').trim(),
        simplybookAdminPassword: (process.env.SIMPLYBOOK_ADMIN_PASSWORD || '').trim(),
        datacxEndpoint: (process.env.DATACX_ENDPOINT || 'https://cdp.d8a.cx/v1/track').trim(),
        datacxAuthHeader: (process.env.DATACX_AUTH_HEADER || '').trim(),
        datacxEnabled: process.env.DATACX_ENABLED === 'true',
        bookingPagePath: (process.env.BOOKING_PAGE_PATH || '/pages/booking-appointment').trim(),
        storefrontDomain: (process.env.STOREFRONT_DOMAIN || '').trim(),
        shopifyMultipassSecret: (process.env.SHOPIFY_MULTIPASS_SECRET || '').trim(),
        configuredInDb: false,
        updatedAt: null
    };
}

function rowToSettings(shop, row, allowEnvFallback = false) {
    const fallback = allowEnvFallback ? getEnvFallbackSettings(shop) : null;
    const defaultSuccess = shop ? `https://${shop}/pages/booking-success` : '';
    const defaultCancel = shop ? `https://${shop}/pages/booking-cancel` : '';

    if (!row) {
        if (fallback) return fallback;
        return {
            shop,
            bookingSuccessUrl: defaultSuccess,
            bookingCancelUrl: defaultCancel,
            currency: 'EUR',
            simplybookCompanyLogin: '',
            simplybookApiKey: '',
            simplybookApiSecret: '',
            simplybookWidgetApiKey: '',
            simplybookCountryFieldHash: '',
            stripeSecretKey: '',
            stripeWebhookSecret: '',
            paypalClientId: '',
            paypalClientSecret: '',
            paypalWebhookId: '',
            paypalMode: 'sandbox',
            simplybookAdminLogin: '',
            simplybookAdminPassword: '',
            datacxEndpoint: 'https://cdp.d8a.cx/v1/track',
            datacxAuthHeader: '',
            datacxEnabled: false,
            datacxTestMode: false,
            bookingPagePath: '/pages/booking-appointment',
            storefrontDomain: '',
            shopifyMultipassSecret: '',
            configuredInDb: false,
            updatedAt: null
        };
    }

    return {
        shop,
        bookingSuccessUrl: row.booking_success_url || fallback?.bookingSuccessUrl || defaultSuccess,
        bookingCancelUrl: row.booking_cancel_url || fallback?.bookingCancelUrl || defaultCancel,
        currency: (row.currency || fallback?.currency || 'EUR').toUpperCase(),
        simplybookCompanyLogin: row.simplybook_company_login || fallback?.simplybookCompanyLogin || '',
        simplybookApiKey: decryptSecret(row.simplybook_api_key_enc) || fallback?.simplybookApiKey || '',
        simplybookApiSecret: decryptSecret(row.simplybook_api_secret_enc) || fallback?.simplybookApiSecret || '',
        simplybookWidgetApiKey: decryptSecret(row.simplybook_widget_api_key_enc) || fallback?.simplybookWidgetApiKey || '',
        simplybookCountryFieldHash: row.simplybook_country_field_hash || fallback?.simplybookCountryFieldHash || '',
        stripeSecretKey: decryptSecret(row.stripe_secret_key_enc) || fallback?.stripeSecretKey || '',
        stripeWebhookSecret: decryptSecret(row.stripe_webhook_secret_enc) || fallback?.stripeWebhookSecret || '',
        paypalClientId: row.paypal_client_id || fallback?.paypalClientId || '',
        paypalClientSecret: decryptSecret(row.paypal_client_secret_enc) || fallback?.paypalClientSecret || '',
        paypalWebhookId: row.paypal_webhook_id || fallback?.paypalWebhookId || '',
        paypalMode: (row.paypal_mode || fallback?.paypalMode) === 'live' ? 'live' : 'sandbox',
        simplybookAdminLogin: row.simplybook_admin_login || fallback?.simplybookAdminLogin || '',
        simplybookAdminPassword: decryptSecret(row.simplybook_admin_password_enc) || fallback?.simplybookAdminPassword || '',
        datacxEndpoint: row.datacx_endpoint || fallback?.datacxEndpoint || 'https://cdp.d8a.cx/v1/track',
        datacxAuthHeader: decryptSecret(row.datacx_auth_header_enc) || fallback?.datacxAuthHeader || '',
        datacxEnabled: Boolean(row.datacx_enabled),
        datacxTestMode: Boolean(row.datacx_test_mode),
        bookingPagePath: row.booking_page_path || fallback?.bookingPagePath || '/pages/booking-appointment',
        storefrontDomain: row.storefront_domain || fallback?.storefrontDomain || '',
        shopifyMultipassSecret: decryptSecret(row.shopify_multipass_secret_enc) || fallback?.shopifyMultipassSecret || '',
        configuredInDb: true,
        updatedAt: row.updated_at || null
    };
}

async function getRawStoreRow(shop) {
    const db = getPool();
    if (!db) {
        return memoryStoreSettings.get(shop) || null;
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT * FROM store_settings WHERE shop = $1 LIMIT 1',
        [shop]
    );
    return rows[0] || null;
}

async function getStoreSettings(shop, options = {}) {
    const allowEnvFallback =
        Boolean(options.allowEnvFallback) ||
        process.env.ALLOW_ENV_STORE_FALLBACK === 'true';

    if (!shop) {
        if (allowEnvFallback) {
            return getEnvFallbackSettings(null);
        }
        throw new Error('Missing Shopify store domain (shop)');
    }

    const normalized = normalizeShop(shop);
    if (!normalized) {
        throw new Error(`Invalid Shopify store domain: ${shop}`);
    }

    const row = await getRawStoreRow(normalized);
    return rowToSettings(normalized, row, allowEnvFallback);
}

function toPublicSettings(settings) {
    return {
        shop: settings.shop,
        bookingSuccessUrl: settings.bookingSuccessUrl,
        bookingCancelUrl: settings.bookingCancelUrl,
        currency: settings.currency,
        simplybookCompanyLogin: settings.simplybookCompanyLogin,
        simplybookCountryFieldHash: settings.simplybookCountryFieldHash,
        hasSimplybookApiKey: Boolean(settings.simplybookApiKey),
        simplybookApiKeyMasked: maskSecret(settings.simplybookApiKey),
        hasSimplybookApiSecret: Boolean(settings.simplybookApiSecret),
        simplybookApiSecretMasked: maskSecret(settings.simplybookApiSecret),
        hasSimplybookWidgetApiKey: Boolean(settings.simplybookWidgetApiKey),
        simplybookWidgetApiKeyMasked: maskSecret(settings.simplybookWidgetApiKey),
        hasStripeSecretKey: Boolean(settings.stripeSecretKey),
        stripeSecretKeyMasked: maskSecret(settings.stripeSecretKey),
        stripeMode: settings.stripeSecretKey.startsWith('sk_live_') ? 'live' : (settings.stripeSecretKey ? 'test' : 'unconfigured'),
        hasStripeWebhookSecret: Boolean(settings.stripeWebhookSecret),
        stripeWebhookSecretMasked: maskSecret(settings.stripeWebhookSecret),
        paypalClientId: settings.paypalClientId,
        hasPaypalClientSecret: Boolean(settings.paypalClientSecret),
        paypalClientSecretMasked: maskSecret(settings.paypalClientSecret),
        paypalWebhookId: settings.paypalWebhookId,
        paypalMode: settings.paypalMode,
        simplybookAdminLogin: settings.simplybookAdminLogin,
        hasSimplybookAdminPassword: Boolean(settings.simplybookAdminPassword),
        simplybookAdminPasswordMasked: maskSecret(settings.simplybookAdminPassword),
        datacxEndpoint: settings.datacxEndpoint,
        hasDatacxAuthHeader: Boolean(settings.datacxAuthHeader),
        datacxAuthHeaderMasked: maskSecret(settings.datacxAuthHeader),
        datacxEnabled: Boolean(settings.datacxEnabled),
        datacxTestMode: Boolean(settings.datacxTestMode),
        bookingPagePath: settings.bookingPagePath,
        storefrontDomain: settings.storefrontDomain || '',
        hasShopifyMultipassSecret: Boolean(settings.shopifyMultipassSecret),
        shopifyMultipassSecretMasked: maskSecret(settings.shopifyMultipassSecret),
        configuredInDb: settings.configuredInDb,
        updatedAt: settings.updatedAt
    };
}

async function getPublicStoreSettings(shop) {
    const settings = await getStoreSettings(shop, { allowEnvFallback: false });
    return toPublicSettings(settings);
}

function validateOptionalUrl(raw, fieldName) {
    const val = typeof raw === 'string' ? raw.trim() : '';
    if (!val) return null;
    try {
        const parsed = new URL(val);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new Error('Must start with https:// or http://');
        }
        return parsed.toString();
    } catch {
        throw new Error(`${fieldName} must be a valid http(s) URL`);
    }
}

function resolveUpdatedSecret(existingEnc, newPlain, shouldClear) {
    if (shouldClear) return null;
    if (typeof newPlain === 'string' && newPlain.trim().length > 0) {
        return encryptSecret(newPlain.trim());
    }
    return existingEnc || null;
}

async function upsertStoreSettings(shop, input = {}) {
    const normalized = normalizeShop(shop);
    if (!normalized) {
        throw new Error('Invalid Shopify store domain');
    }

    const existing = (await getRawStoreRow(normalized)) || {};

    const bookingSuccessUrl = input.bookingSuccessUrl !== undefined
        ? validateOptionalUrl(input.bookingSuccessUrl, 'Booking Success URL')
        : (existing.booking_success_url || null);
    const bookingCancelUrl = input.bookingCancelUrl !== undefined
        ? validateOptionalUrl(input.bookingCancelUrl, 'Booking Cancel URL')
        : (existing.booking_cancel_url || null);

    const rawCurrency = typeof input.currency === 'string' && input.currency.trim()
        ? input.currency.trim().toUpperCase()
        : (existing.currency || 'EUR');
    if (!CURRENCY_RE.test(rawCurrency)) {
        throw new Error('Currency must be a 3-letter ISO code (e.g. EUR, USD, GBP)');
    }

    const paypalMode = input.paypalMode !== undefined
        ? (input.paypalMode === 'live' ? 'live' : 'sandbox')
        : (existing.paypal_mode === 'live' ? 'live' : 'sandbox');
    const simplybookCompanyLogin = typeof input.simplybookCompanyLogin === 'string'
        ? input.simplybookCompanyLogin.trim() || null
        : (existing.simplybook_company_login || null);
    const simplybookCountryFieldHash = typeof input.simplybookCountryFieldHash === 'string'
        ? input.simplybookCountryFieldHash.trim() || null
        : (existing.simplybook_country_field_hash || null);
    const paypalClientId = typeof input.paypalClientId === 'string'
        ? input.paypalClientId.trim() || null
        : (existing.paypal_client_id || null);
    const paypalWebhookId = typeof input.paypalWebhookId === 'string'
        ? input.paypalWebhookId.trim() || null
        : (existing.paypal_webhook_id || null);

    const simplybookAdminLogin = typeof input.simplybookAdminLogin === 'string'
        ? input.simplybookAdminLogin.trim() || null
        : (existing.simplybook_admin_login || null);
    const simplybookAdminPasswordEnc = resolveUpdatedSecret(
        existing.simplybook_admin_password_enc,
        input.simplybookAdminPassword,
        Boolean(input.clearSimplybookAdminPassword)
    );
    const datacxEndpoint = input.datacxEndpoint !== undefined
        ? (validateOptionalUrl(input.datacxEndpoint, 'DataCX Endpoint') || 'https://cdp.d8a.cx/v1/track')
        : (existing.datacx_endpoint || 'https://cdp.d8a.cx/v1/track');
    const datacxAuthHeaderEnc = resolveUpdatedSecret(
        existing.datacx_auth_header_enc,
        input.datacxAuthHeader,
        Boolean(input.clearDatacxAuthHeader)
    );
    const datacxEnabled = input.datacxEnabled !== undefined
        ? Boolean(input.datacxEnabled)
        : Boolean(existing.datacx_enabled);
    const datacxTestMode = input.datacxTestMode !== undefined
        ? Boolean(input.datacxTestMode)
        : Boolean(existing.datacx_test_mode);
    const bookingPagePath = typeof input.bookingPagePath === 'string'
        ? (input.bookingPagePath.trim() || '/pages/booking-appointment')
        : (existing.booking_page_path || '/pages/booking-appointment');
    let storefrontDomain = existing.storefront_domain || null;
    if (input.storefrontDomain !== undefined) {
        const rawDomain = String(input.storefrontDomain || '').trim();
        if (!rawDomain) {
            storefrontDomain = null;
        } else {
            const withProto = /^https?:\/\//i.test(rawDomain) ? rawDomain : `https://${rawDomain}`;
            const parsedDomain = new URL(validateOptionalUrl(withProto, 'Storefront Domain'));
            storefrontDomain = parsedDomain.origin;
        }
    }
    const shopifyMultipassSecretEnc = resolveUpdatedSecret(
        existing.shopify_multipass_secret_enc,
        input.shopifyMultipassSecret,
        Boolean(input.clearShopifyMultipassSecret)
    );

    const simplybookApiKeyEnc = resolveUpdatedSecret(
        existing.simplybook_api_key_enc,
        input.simplybookApiKey,
        Boolean(input.clearSimplybookApiKey)
    );
    const simplybookApiSecretEnc = resolveUpdatedSecret(
        existing.simplybook_api_secret_enc,
        input.simplybookApiSecret,
        Boolean(input.clearSimplybookApiSecret)
    );
    const simplybookWidgetApiKeyEnc = resolveUpdatedSecret(
        existing.simplybook_widget_api_key_enc,
        input.simplybookWidgetApiKey,
        Boolean(input.clearSimplybookWidgetApiKey)
    );
    const stripeSecretKeyEnc = resolveUpdatedSecret(
        existing.stripe_secret_key_enc,
        input.stripeSecretKey,
        Boolean(input.clearStripeSecretKey)
    );
    const stripeWebhookSecretEnc = resolveUpdatedSecret(
        existing.stripe_webhook_secret_enc,
        input.stripeWebhookSecret,
        Boolean(input.clearStripeWebhookSecret)
    );
    const paypalClientSecretEnc = resolveUpdatedSecret(
        existing.paypal_client_secret_enc,
        input.paypalClientSecret,
        Boolean(input.clearPaypalClientSecret)
    );

    const db = getPool();
    if (!db) {
        const now = new Date().toISOString();
        const memRow = {
            shop: normalized,
            booking_success_url: bookingSuccessUrl,
            booking_cancel_url: bookingCancelUrl,
            currency: rawCurrency,
            simplybook_company_login: simplybookCompanyLogin,
            simplybook_api_key_enc: simplybookApiKeyEnc,
            simplybook_api_secret_enc: simplybookApiSecretEnc,
            simplybook_widget_api_key_enc: simplybookWidgetApiKeyEnc,
            simplybook_country_field_hash: simplybookCountryFieldHash,
            stripe_secret_key_enc: stripeSecretKeyEnc,
            stripe_webhook_secret_enc: stripeWebhookSecretEnc,
            paypal_client_id: paypalClientId,
            paypal_client_secret_enc: paypalClientSecretEnc,
            paypal_webhook_id: paypalWebhookId,
            paypal_mode: paypalMode,
            simplybook_admin_login: simplybookAdminLogin,
            simplybook_admin_password_enc: simplybookAdminPasswordEnc,
            datacx_endpoint: datacxEndpoint,
            datacx_auth_header_enc: datacxAuthHeaderEnc,
            datacx_enabled: datacxEnabled,
            datacx_test_mode: datacxTestMode,
            booking_page_path: bookingPagePath,
            storefront_domain: storefrontDomain,
            shopify_multipass_secret_enc: shopifyMultipassSecretEnc,
            created_at: existing.created_at || now,
            updated_at: now
        };
        memoryStoreSettings.set(normalized, memRow);
        return toPublicSettings(rowToSettings(normalized, memRow, false));
    }

    await ensureSchema();
    const { rows } = await db.query(
        `INSERT INTO store_settings (
            shop,
            booking_success_url,
            booking_cancel_url,
            currency,
            simplybook_company_login,
            simplybook_api_key_enc,
            simplybook_api_secret_enc,
            simplybook_widget_api_key_enc,
            simplybook_country_field_hash,
            stripe_secret_key_enc,
            stripe_webhook_secret_enc,
            paypal_client_id,
            paypal_client_secret_enc,
            paypal_webhook_id,
            paypal_mode,
            simplybook_admin_login,
            simplybook_admin_password_enc,
            datacx_endpoint,
            datacx_auth_header_enc,
            datacx_enabled,
            datacx_test_mode,
            booking_page_path,
            storefront_domain,
            shopify_multipass_secret_enc,
            updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,NOW())
        ON CONFLICT (shop) DO UPDATE SET
            booking_success_url = EXCLUDED.booking_success_url,
            booking_cancel_url = EXCLUDED.booking_cancel_url,
            currency = EXCLUDED.currency,
            simplybook_company_login = EXCLUDED.simplybook_company_login,
            simplybook_api_key_enc = EXCLUDED.simplybook_api_key_enc,
            simplybook_api_secret_enc = EXCLUDED.simplybook_api_secret_enc,
            simplybook_widget_api_key_enc = EXCLUDED.simplybook_widget_api_key_enc,
            simplybook_country_field_hash = EXCLUDED.simplybook_country_field_hash,
            stripe_secret_key_enc = EXCLUDED.stripe_secret_key_enc,
            stripe_webhook_secret_enc = EXCLUDED.stripe_webhook_secret_enc,
            paypal_client_id = EXCLUDED.paypal_client_id,
            paypal_client_secret_enc = EXCLUDED.paypal_client_secret_enc,
            paypal_webhook_id = EXCLUDED.paypal_webhook_id,
            paypal_mode = EXCLUDED.paypal_mode,
            simplybook_admin_login = EXCLUDED.simplybook_admin_login,
            simplybook_admin_password_enc = EXCLUDED.simplybook_admin_password_enc,
            datacx_endpoint = EXCLUDED.datacx_endpoint,
            datacx_auth_header_enc = EXCLUDED.datacx_auth_header_enc,
            datacx_enabled = EXCLUDED.datacx_enabled,
            datacx_test_mode = EXCLUDED.datacx_test_mode,
            booking_page_path = EXCLUDED.booking_page_path,
            storefront_domain = EXCLUDED.storefront_domain,
            shopify_multipass_secret_enc = EXCLUDED.shopify_multipass_secret_enc,
            updated_at = NOW()
        RETURNING *`,
        [
            normalized,
            bookingSuccessUrl,
            bookingCancelUrl,
            rawCurrency,
            simplybookCompanyLogin,
            simplybookApiKeyEnc,
            simplybookApiSecretEnc,
            simplybookWidgetApiKeyEnc,
            simplybookCountryFieldHash,
            stripeSecretKeyEnc,
            stripeWebhookSecretEnc,
            paypalClientId,
            paypalClientSecretEnc,
            paypalWebhookId,
            paypalMode,
            simplybookAdminLogin,
            simplybookAdminPasswordEnc,
            datacxEndpoint,
            datacxAuthHeaderEnc,
            datacxEnabled,
            datacxTestMode,
            bookingPagePath,
            storefrontDomain,
            shopifyMultipassSecretEnc
        ]
    );

    return toPublicSettings(rowToSettings(normalized, rows[0], false));
}

async function hasProcessedPayment(paymentKey) {
    if (!paymentKey) return false;
    const db = getPool();
    if (!db) {
        return memoryProcessedPayments.has(paymentKey);
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT 1 FROM processed_payments WHERE payment_key = $1 LIMIT 1',
        [paymentKey]
    );
    return rows.length > 0;
}

async function markPaymentProcessed(paymentKey, { shop = '', bookingId = '', provider = '' } = {}) {
    if (!paymentKey) return;
    const db = getPool();
    if (!db) {
        memoryProcessedPayments.add(paymentKey);
        return;
    }

    await ensureSchema();
    await db.query(
        `INSERT INTO processed_payments (payment_key, shop, booking_id, provider)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (payment_key) DO NOTHING`,
        [paymentKey, String(shop || ''), String(bookingId || ''), String(provider || '')]
    );
}

/**
 * Atomically claims confirmation ownership for a payment/booking key using
 * PostgreSQL INSERT ... ON CONFLICT DO NOTHING (prevents concurrent webhook + return-URL races).
 * Returns true if this caller acquired the lock, false if already claimed/processed.
 */
async function claimPaymentConfirmation(paymentKey, { shop = '', bookingId = '', provider = '' } = {}) {
    if (!paymentKey) return true;
    const db = getPool();
    if (!db) {
        if (memoryProcessedPayments.has(paymentKey)) return false;
        memoryProcessedPayments.add(paymentKey);
        return true;
    }

    await ensureSchema();
    const res = await db.query(
        `INSERT INTO processed_payments (payment_key, shop, booking_id, provider)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (payment_key) DO NOTHING
         RETURNING payment_key`,
        [paymentKey, String(shop || ''), String(bookingId || ''), String(provider || '')]
    );
    return res.rowCount > 0;
}

async function releasePaymentConfirmation(paymentKey) {
    if (!paymentKey) return;
    const db = getPool();
    if (!db) {
        memoryProcessedPayments.delete(paymentKey);
        return;
    }

    await ensureSchema();
    await db.query('DELETE FROM processed_payments WHERE payment_key = $1', [paymentKey]);
}

async function claimBookingAttempt(attemptKey, { shop = '', ttlMs = 2 * 60 * 1000 } = {}) {
    if (!attemptKey) return { acquired: true, existing: null };
    const now = Date.now();
    const expiresAt = new Date(now + ttlMs);
    const db = getPool();

    if (!db) {
        const cur = memoryBookingAttempts.get(attemptKey);
        if (cur && cur.expiresAt > now) {
            return { acquired: false, existing: cur };
        }
        const entry = {
            attemptKey,
            shop: String(shop || ''),
            status: 'pending',
            bookingId: null,
            response: null,
            expiresAt: expiresAt.getTime()
        };
        memoryBookingAttempts.set(attemptKey, entry);
        return { acquired: true, existing: null };
    }

    await ensureSchema();
    await db.query(
        'DELETE FROM booking_attempts WHERE attempt_key = $1 AND expires_at <= NOW()',
        [attemptKey]
    );

    const insertRes = await db.query(
        `INSERT INTO booking_attempts (attempt_key, shop, status, expires_at, updated_at)
         VALUES ($1, $2, 'pending', $3, NOW())
         ON CONFLICT (attempt_key) DO NOTHING
         RETURNING attempt_key`,
        [attemptKey, String(shop || ''), expiresAt]
    );

    if (insertRes.rowCount > 0) {
        return { acquired: true, existing: null };
    }

    const { rows } = await db.query(
        'SELECT attempt_key, shop, status, booking_id, response_json, expires_at FROM booking_attempts WHERE attempt_key = $1 LIMIT 1',
        [attemptKey]
    );
    const row = rows[0];
    if (!row) {
        return { acquired: true, existing: null };
    }

    return {
        acquired: false,
        existing: {
            attemptKey: row.attempt_key,
            shop: row.shop,
            status: row.status,
            bookingId: row.booking_id,
            response: row.response_json || null,
            expiresAt: row.expires_at ? new Date(row.expires_at).getTime() : 0
        }
    };
}

async function updateBookingAttempt(attemptKey, { status, bookingId = null, response = null, ttlMs = 30 * 60 * 1000 } = {}) {
    if (!attemptKey) return;
    const expiresAt = new Date(Date.now() + ttlMs);
    const db = getPool();

    if (!db) {
        const cur = memoryBookingAttempts.get(attemptKey) || { attemptKey, shop: '' };
        memoryBookingAttempts.set(attemptKey, {
            ...cur,
            status,
            bookingId: bookingId !== null ? String(bookingId) : cur.bookingId,
            response,
            expiresAt: expiresAt.getTime()
        });
        return;
    }

    await ensureSchema();
    await db.query(
        `UPDATE booking_attempts
         SET status = $2,
             booking_id = $3,
             response_json = $4,
             expires_at = $5,
             updated_at = NOW()
         WHERE attempt_key = $1`,
        [
            attemptKey,
            status,
            bookingId !== null ? String(bookingId) : null,
            response ? JSON.stringify(response) : null,
            expiresAt
        ]
    );
}

async function releaseBookingAttempt(attemptKey) {
    if (!attemptKey) return;
    const db = getPool();
    if (!db) {
        memoryBookingAttempts.delete(attemptKey);
        return;
    }

    await ensureSchema();
    await db.query('DELETE FROM booking_attempts WHERE attempt_key = $1', [attemptKey]);
}

async function releaseBookingAttemptByBookingId(shop, bookingId) {
    if (!bookingId) return;
    const shopLabel = String(shop || 'default');
    const idStr = String(bookingId);
    const db = getPool();
    if (!db) {
        for (const [k, v] of memoryBookingAttempts.entries()) {
            if (v && v.shop === shopLabel && String(v.bookingId || '') === idStr) {
                memoryBookingAttempts.delete(k);
            }
        }
        return;
    }

    await ensureSchema();
    await db.query(
        'DELETE FROM booking_attempts WHERE shop = $1 AND booking_id = $2',
        [shopLabel, idStr]
    );
}

async function saveEphemeralRecord(key, payload, { shop = '', ttlMs = 6 * 60 * 60 * 1000 } = {}) {
    if (!key) return null;
    const expiresAt = new Date(Date.now() + ttlMs);
    const db = getPool();

    if (!db) {
        memoryBookingAttempts.set(key, {
            attemptKey: key,
            shop: String(shop || ''),
            status: 'ephemeral',
            bookingId: null,
            response: payload || null,
            expiresAt: expiresAt.getTime()
        });
        return key;
    }

    await ensureSchema();
    await db.query(
        `INSERT INTO booking_attempts (attempt_key, shop, status, booking_id, response_json, expires_at, updated_at)
         VALUES ($1, $2, 'ephemeral', NULL, $3, $4, NOW())
         ON CONFLICT (attempt_key) DO UPDATE SET
            shop = EXCLUDED.shop,
            status = 'ephemeral',
            response_json = EXCLUDED.response_json,
            expires_at = EXCLUDED.expires_at,
            updated_at = NOW()`,
        [key, String(shop || ''), payload ? JSON.stringify(payload) : null, expiresAt]
    );
    return key;
}

async function getEphemeralRecord(key) {
    if (!key) return null;
    const now = Date.now();
    const db = getPool();

    if (!db) {
        const cur = memoryBookingAttempts.get(key);
        if (!cur || (cur.expiresAt && cur.expiresAt <= now)) return null;
        return cur.response || null;
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT response_json, expires_at FROM booking_attempts WHERE attempt_key = $1 LIMIT 1',
        [key]
    );
    const row = rows[0];
    if (!row) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() <= now) return null;
    return row.response_json || null;
}

module.exports = {
    DEFAULT_COUNTRY_FIELD_HASH,
    normalizeShop,
    isDatabaseConfigured,
    getPool,
    ensureSchema,
    PostgresSessionStorage,
    getStoreSettings,
    getPublicStoreSettings,
    upsertStoreSettings,
    hasProcessedPayment,
    markPaymentProcessed,
    claimPaymentConfirmation,
    releasePaymentConfirmation,
    claimBookingAttempt,
    updateBookingAttempt,
    releaseBookingAttempt,
    releaseBookingAttemptByBookingId,
    saveEphemeralRecord,
    getEphemeralRecord
};
