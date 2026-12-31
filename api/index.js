require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { isDatabaseConfigured } = require('./db');
const {
    shopify,
    webhookHandlers,
    isShopifyConfigured,
    verifyAppProxy,
    issueAdminCookieAfterOAuth,
    authenticateAdminEntry,
    getAuthenticatedAdminShop
} = require('./shopify');
const { settingsRouter, renderInstallPage, renderSettingsPage } = require('./settings.router');
const { bookingRouter, paymentCallbacksRouter, stripeWebhookHandler, rpcDeps } = require('./simplybook-rpc.router');
const { createPackagesRouter } = require('./packages.router');
const { createAdminPackagesRouter } = require('./admin-packages.router');

const { packagesProxyRouter, packagesCronRouter } = createPackagesRouter(rpcDeps);
const adminPackagesRouter = createAdminPackagesRouter(rpcDeps);

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

app.set('trust proxy', 1);

// Stripe webhooks must receive raw body before express.json() parses it.
// Per-store endpoint: /api/webhook/stripe/:shop (plus legacy /api/webhook/stripe)
app.post(
    '/api/webhook/stripe/:shop',
    express.raw({ type: 'application/json' }),
    stripeWebhookHandler
);
app.post(
    '/api/webhook/stripe',
    express.raw({ type: 'application/json' }),
    stripeWebhookHandler
);

// Shopify webhooks (before express.json())
app.post(
    shopify.config.webhooks.path,
    shopify.processWebhooks({ webhookHandlers })
);

app.use(cors({
    origin: true,
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'X-Shopify-Shop-Domain', 'X-Idempotency-Key', 'X-Client-Session'],
    credentials: true
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Shopify OAuth routes
app.get(shopify.config.auth.path, shopify.auth.begin());
app.get(
    shopify.config.auth.callbackPath,
    shopify.auth.callback(),
    issueAdminCookieAfterOAuth,
    shopify.redirectToShopifyOrAppRoot()
);

// Per-store Shopify App Settings UI & Admin API (including DataCX & Package Automation)
app.use(settingsRouter);
app.use(adminPackagesRouter);

/**
 * Shopify App Proxy edge servers can intercept HTTP 4xx/5xx responses and replace
 * the JSON body with Shopify's storefront HTML error page (<!doctype html>...).
 * For authenticated /proxy/* JSON error responses, send HTTP 200 with the original
 * status preserved in `httpStatus` so storefront JS always receives valid JSON.
 */
function ensureShopifyProxyJsonEnvelope(_req, res, next) {
    const origJson = res.json.bind(res);
    res.json = function proxySafeJson(body) {
        const status = res.statusCode || 200;
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.type('application/json; charset=utf-8');
        if (status >= 400 && body && typeof body === 'object' && !Array.isArray(body)) {
            res.status(200);
            return origJson({
                ...body,
                success: false,
                httpStatus: status
            });
        }
        return origJson(body);
    };
    return next();
}

// Shopify App Proxy routes (https://<shop>.myshopify.com/apps/booking/* -> /proxy/*)
app.use('/proxy', verifyAppProxy, ensureShopifyProxyJsonEnvelope, bookingRouter, packagesProxyRouter);

// Direct payment callbacks, webhooks & cron scheduler
app.use('/api', paymentCallbacksRouter, packagesCronRouter);

// Optional direct /api booking endpoints (disabled by default in production so storefront
// traffic must pass through Shopify App Proxy HMAC verification)
if (process.env.ALLOW_DIRECT_API_BOOKING === 'true') {
    app.use('/api', bookingRouter, packagesProxyRouter);
}

// Always return JSON (never Express HTML <!DOCTYPE html>) for unmatched App Proxy / API routes
app.use('/proxy', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
        success: false,
        httpStatus: 404,
        code: 'NOT_FOUND',
        error: 'Requested booking API endpoint was not found.'
    });
});
app.use('/api', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.status(404).json({
        success: false,
        code: 'NOT_FOUND',
        error: 'Requested API endpoint was not found.'
    });
});

// Dedicated JSON health check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'MH Consultation Booking Multi-Store Shopify App',
        multiStore: true,
        shopifyConfigured: isShopifyConfigured,
        databaseConfigured: isDatabaseConfigured(),
        appProxyPrefix: '/apps/booking'
    });
});

// Root route:
// - Shopify Admin launch (?shop=...) or authenticated admin browser -> Settings UI
// - Direct browser visit -> Install page
// - API / curl health probe -> JSON status
app.get('/', (req, res, next) => {
    const wantsHtml = Boolean(
        req.query.shop ||
        getAuthenticatedAdminShop(req) ||
        (req.headers.accept && req.headers.accept.includes('text/html'))
    );

    if (!wantsHtml) {
        return res.json({
            status: 'ok',
            service: 'MH Consultation Booking Multi-Store Shopify App',
            multiStore: true,
            shopifyConfigured: isShopifyConfigured,
            databaseConfigured: isDatabaseConfigured(),
            appProxyPrefix: '/apps/booking'
        });
    }

    return authenticateAdminEntry(req, res, () => {
        if (!req.adminShop) {
            return res.type('html').send(renderInstallPage());
        }
        return res.type('html').send(renderSettingsPage(req.adminShop));
    });
});

// Ensure API & App Proxy errors always return JSON instead of HTML error pages
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const isJsonRoute = req.path.startsWith('/proxy') || req.path.startsWith('/api');
    if (isJsonRoute) {
        const status = err.status || err.statusCode || 500;
        console.error(`[API Error] ${req.method} ${req.originalUrl}:`, err.message);
        res.set('Cache-Control', 'no-store');
        if (req.path.startsWith('/proxy')) {
            return res.status(200).json({
                success: false,
                httpStatus: status,
                error: status >= 500 ? 'Unable to process your request right now. Please try again.' : err.message
            });
        }
        return res.status(status).json({
            success: false,
            error: status >= 500 ? 'Internal server error' : err.message
        });
    }
    return next(err);
});

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Multi-store Shopify App server running on port ${PORT}`);
    });
}

module.exports = app;
