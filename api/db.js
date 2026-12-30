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
            `);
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
        simplybookCountryFieldHash: (process.env.SIMPLYBOOK_COUNTRY_FIELD_HASH || '').trim(),
        stripeSecretKey: (process.env.STRIPE_SECRET_KEY || '').trim(),
        stripeWebhookSecret: (process.env.STRIPE_WEBHOOK_SECRET || '').trim(),
        paypalClientId: (process.env.PAYPAL_CLIENT_ID || '').trim(),
        paypalClientSecret: (process.env.PAYPAL_CLIENT_SECRET || '').trim(),
        paypalWebhookId: (process.env.PAYPAL_WEBHOOK_ID || '').trim(),
        paypalMode: process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox',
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
            simplybookCountryFieldHash: '',
            stripeSecretKey: '',
            stripeWebhookSecret: '',
            paypalClientId: '',
            paypalClientSecret: '',
            paypalWebhookId: '',
            paypalMode: 'sandbox',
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
        simplybookCountryFieldHash: row.simplybook_country_field_hash || fallback?.simplybookCountryFieldHash || '',
        stripeSecretKey: decryptSecret(row.stripe_secret_key_enc) || fallback?.stripeSecretKey || '',
        stripeWebhookSecret: decryptSecret(row.stripe_webhook_secret_enc) || fallback?.stripeWebhookSecret || '',
        paypalClientId: row.paypal_client_id || fallback?.paypalClientId || '',
        paypalClientSecret: decryptSecret(row.paypal_client_secret_enc) || fallback?.paypalClientSecret || '',
        paypalWebhookId: row.paypal_webhook_id || fallback?.paypalWebhookId || '',
        paypalMode: (row.paypal_mode || fallback?.paypalMode) === 'live' ? 'live' : 'sandbox',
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

    const bookingSuccessUrl = validateOptionalUrl(input.bookingSuccessUrl, 'Booking Success URL');
    const bookingCancelUrl = validateOptionalUrl(input.bookingCancelUrl, 'Booking Cancel URL');

    const rawCurrency = typeof input.currency === 'string' && input.currency.trim()
        ? input.currency.trim().toUpperCase()
        : (existing.currency || 'EUR');
    if (!CURRENCY_RE.test(rawCurrency)) {
        throw new Error('Currency must be a 3-letter ISO code (e.g. EUR, USD, GBP)');
    }

    const paypalMode = input.paypalMode === 'live' ? 'live' : 'sandbox';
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
            simplybook_country_field_hash: simplybookCountryFieldHash,
            stripe_secret_key_enc: stripeSecretKeyEnc,
            stripe_webhook_secret_enc: stripeWebhookSecretEnc,
            paypal_client_id: paypalClientId,
            paypal_client_secret_enc: paypalClientSecretEnc,
            paypal_webhook_id: paypalWebhookId,
            paypal_mode: paypalMode,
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
            simplybook_country_field_hash,
            stripe_secret_key_enc,
            stripe_webhook_secret_enc,
            paypal_client_id,
            paypal_client_secret_enc,
            paypal_webhook_id,
            paypal_mode,
            updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
        ON CONFLICT (shop) DO UPDATE SET
            booking_success_url = EXCLUDED.booking_success_url,
            booking_cancel_url = EXCLUDED.booking_cancel_url,
            currency = EXCLUDED.currency,
            simplybook_company_login = EXCLUDED.simplybook_company_login,
            simplybook_api_key_enc = EXCLUDED.simplybook_api_key_enc,
            simplybook_api_secret_enc = EXCLUDED.simplybook_api_secret_enc,
            simplybook_country_field_hash = EXCLUDED.simplybook_country_field_hash,
            stripe_secret_key_enc = EXCLUDED.stripe_secret_key_enc,
            stripe_webhook_secret_enc = EXCLUDED.stripe_webhook_secret_enc,
            paypal_client_id = EXCLUDED.paypal_client_id,
            paypal_client_secret_enc = EXCLUDED.paypal_client_secret_enc,
            paypal_webhook_id = EXCLUDED.paypal_webhook_id,
            paypal_mode = EXCLUDED.paypal_mode,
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
            simplybookCountryFieldHash,
            stripeSecretKeyEnc,
            stripeWebhookSecretEnc,
            paypalClientId,
            paypalClientSecretEnc,
            paypalWebhookId,
            paypalMode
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
    releaseBookingAttemptByBookingId
};
