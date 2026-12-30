const { DeliveryMethod } = require('@shopify/shopify-api');
const { ApiVersion, shopifyApp } = require('@shopify/shopify-app-express');
const { MemorySessionStorage } = require('@shopify/shopify-app-session-storage-memory');
const {
    normalizeShop,
    isDatabaseConfigured,
    PostgresSessionStorage
} = require('./db');
const { signToken, verifyToken } = require('./crypto');

const ADMIN_COOKIE_NAME = 'sb_admin_session';
const ADMIN_COOKIE_TTL_SECONDS = 8 * 60 * 60;

const rawHost =
    process.env.HOST ||
    process.env.PUBLIC_BASE_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : `http://localhost:${process.env.PORT || 3000}`);

const hostUrl = new URL(rawHost.startsWith('http') ? rawHost : `https://${rawHost}`);
const PUBLIC_BASE_URL = hostUrl.origin;

const isShopifyConfigured = Boolean(
    process.env.SHOPIFY_API_KEY && process.env.SHOPIFY_API_SECRET
);

const sessionStorage = isDatabaseConfigured()
    ? new PostgresSessionStorage()
    : new MemorySessionStorage();

const shopify = shopifyApp({
    api: {
        apiKey: process.env.SHOPIFY_API_KEY || 'unconfigured_api_key',
        apiSecretKey: process.env.SHOPIFY_API_SECRET || 'unconfigured_api_secret',
        scopes: (process.env.SHOPIFY_APP_SCOPES || 'write_app_proxy,read_customers,write_customers')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        hostName: hostUrl.host,
        hostScheme: hostUrl.protocol.replace(':', ''),
        apiVersion: ApiVersion.January25,
        isEmbeddedApp: false
    },
    auth: {
        path: '/api/auth',
        callbackPath: '/api/auth/callback'
    },
    webhooks: {
        path: '/api/webhooks'
    },
    sessionStorage
});

const webhookHandlers = {
    APP_UNINSTALLED: {
        deliveryMethod: DeliveryMethod.Http,
        callbackUrl: '/api/webhooks',
        callback: async (_topic, shop) => {
            const normalized = normalizeShop(shop) || shop;
            console.log(`[Shopify Webhook] APP_UNINSTALLED received for ${normalized}`);
            if (typeof sessionStorage.deleteSessionsByShop === 'function') {
                await sessionStorage.deleteSessionsByShop(normalized);
            } else {
                const sessions = await sessionStorage.findSessionsByShop(normalized);
                if (sessions?.length) {
                    await sessionStorage.deleteSessions(sessions.map((s) => s.id));
                }
            }
        }
    }
};

function parseCookies(req) {
    const header = req.headers?.cookie;
    if (!header) return {};
    const cookies = {};
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const name = part.slice(0, eq).trim();
        const value = part.slice(eq + 1).trim();
        if (name) {
            try {
                cookies[name] = decodeURIComponent(value);
            } catch {
                cookies[name] = value;
            }
        }
    }
    return cookies;
}

function setAdminSessionCookie(res, shop) {
    const normalized = normalizeShop(shop);
    if (!normalized) return;
    const token = signToken({ shop: normalized }, ADMIN_COOKIE_TTL_SECONDS);
    const isSecure = hostUrl.protocol === 'https:' || Boolean(process.env.VERCEL);
    const parts = [
        `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${ADMIN_COOKIE_TTL_SECONDS}`
    ];
    if (isSecure) {
        parts.push('Secure');
    }
    res.append('Set-Cookie', parts.join('; '));
}

function getAuthenticatedAdminShop(req) {
    const cookies = parseCookies(req);
    const token = cookies[ADMIN_COOKIE_NAME];
    if (!token) return null;
    const payload = verifyToken(token);
    if (!payload?.shop) return null;
    return normalizeShop(payload.shop);
}

async function hasActiveShopSession(shop) {
    const normalized = normalizeShop(shop);
    if (!normalized) return false;
    try {
        const sessions = await sessionStorage.findSessionsByShop(normalized);
        return Array.isArray(sessions) && sessions.some((s) => Boolean(s?.accessToken));
    } catch (error) {
        console.error('[Shopify] Failed to check shop session:', error.message);
        return false;
    }
}

/**
 * Middleware after shopify.auth.callback() to issue the signed admin UI cookie
 * before redirecting to the app root.
 */
function issueAdminCookieAfterOAuth(req, res, next) {
    const sessionShop = res.locals?.shopify?.session?.shop;
    if (sessionShop && isShopifyConfigured) {
        setAdminSessionCookie(res, sessionShop);
    }
    return next();
}

/**
 * Express middleware that verifies Shopify App Proxy HMAC signatures
 * and attaches the verified normalized shop domain to req.shop.
 */
async function verifyAppProxy(req, res, next) {
    if (!isShopifyConfigured) {
        return res.status(503).json({
            success: false,
            error: 'Shopify app credentials are not configured'
        });
    }

    try {
        const isValid = await shopify.api.utils.validateHmac(req.query, {
            signator: 'appProxy'
        });

        if (!isValid) {
            return res.status(401).json({
                success: false,
                error: 'Invalid Shopify App Proxy signature'
            });
        }

        const shop = normalizeShop(req.query.shop);
        if (!shop) {
            return res.status(400).json({
                success: false,
                error: 'Missing or invalid shop domain in Shopify App Proxy request'
            });
        }

        req.shop = shop;
        req.shopifyProxy = {
            shop,
            loggedInCustomerId: req.query.logged_in_customer_id || null
        };

        return next();
    } catch (error) {
        console.warn('[AppProxy] Signature verification failed:', error.message);
        return res.status(401).json({
            success: false,
            error: 'Unauthorized App Proxy request'
        });
    }
}

/**
 * Protects admin settings API endpoints (GET/POST /api/admin/settings).
 * Shop is derived strictly from the signed HttpOnly cookie, never from request body/query.
 */
async function requireAdminApiAuth(req, res, next) {
    if (!isShopifyConfigured) {
        return res.status(503).json({
            success: false,
            error: 'Shopify app credentials (SHOPIFY_API_KEY / SHOPIFY_API_SECRET) are not configured on the server'
        });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        const requestedWith = String(req.headers['x-requested-with'] || '');
        if (requestedWith !== 'XMLHttpRequest') {
            return res.status(403).json({
                success: false,
                error: 'Missing required CSRF protection header'
            });
        }
    }

    const shop = getAuthenticatedAdminShop(req);
    if (!shop) {
        return res.status(401).json({
            success: false,
            error: 'Admin session expired or missing. Please reopen the app from Shopify Admin.'
        });
    }

    const installed = await hasActiveShopSession(shop);
    if (!installed) {
        return res.status(401).json({
            success: false,
            error: 'Store session not found. Please reinstall or reopen the app from Shopify Admin.'
        });
    }

    req.adminShop = shop;
    return next();
}

/**
 * Authenticates browser entry into the Shopify App Settings UI.
 */
async function authenticateAdminEntry(req, res, next) {
    if (!isShopifyConfigured) {
        return res.status(503).send(
            'Shopify app is not configured. Set SHOPIFY_API_KEY and SHOPIFY_API_SECRET in Vercel environment variables.'
        );
    }

    const queryShop = normalizeShop(req.query.shop);

    // 1. Coming directly from Shopify Admin with signed query HMAC
    if (req.query.hmac && queryShop) {
        try {
            const validHmac = await shopify.api.utils.validateHmac(req.query, {
                signator: 'admin'
            });
            if (!validHmac) {
                return res.status(401).send('Invalid Shopify HMAC signature.');
            }
        } catch (error) {
            console.warn('[AdminAuth] HMAC validation failed:', error.message);
            return res.status(401).send('Unauthorized Shopify admin launch request.');
        }

        const installed = await hasActiveShopSession(queryShop);
        if (!installed) {
            return res.redirect(`/api/auth?shop=${encodeURIComponent(queryShop)}`);
        }

        setAdminSessionCookie(res, queryShop);
        req.adminShop = queryShop;
        return next();
    }

    // 2. Returning browser request with existing signed admin cookie
    const cookieShop = getAuthenticatedAdminShop(req);
    if (cookieShop && (!queryShop || queryShop === cookieShop)) {
        const installed = await hasActiveShopSession(cookieShop);
        if (installed) {
            req.adminShop = cookieShop;
            return next();
        }
    }

    // 3. Shop specified but not authenticated yet -> start Shopify OAuth
    if (queryShop) {
        return res.redirect(`/api/auth?shop=${encodeURIComponent(queryShop)}`);
    }

    // 4. No shop context -> let route handler render install form / info page
    req.adminShop = null;
    return next();
}

module.exports = {
    shopify,
    sessionStorage,
    webhookHandlers,
    PUBLIC_BASE_URL,
    isShopifyConfigured,
    verifyAppProxy,
    issueAdminCookieAfterOAuth,
    authenticateAdminEntry,
    requireAdminApiAuth,
    setAdminSessionCookie,
    getAuthenticatedAdminShop,
    hasActiveShopSession
};
