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
const { bookingRouter, stripeWebhookHandler } = require('./simplybook-rpc.router');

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
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'X-Shopify-Shop-Domain'],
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

// Per-store Shopify App Settings UI & Admin API
app.use(settingsRouter);

// Shopify App Proxy routes (https://<shop>.myshopify.com/apps/booking/* -> /proxy/*)
app.use('/proxy', verifyAppProxy, bookingRouter);

// Direct API routes (PayPal capture/webhooks and store-scoped backend calls)
app.use('/api', bookingRouter);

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

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Multi-store Shopify App server running on port ${PORT}`);
    });
}

module.exports = app;
