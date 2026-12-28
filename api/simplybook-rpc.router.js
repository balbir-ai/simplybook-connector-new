const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const {
    DEFAULT_COUNTRY_FIELD_HASH,
    normalizeShop,
    getStoreSettings,
    hasProcessedPayment,
    markPaymentProcessed
} = require('./db');
const { PUBLIC_BASE_URL } = require('./shopify');
const {
    createStripeCheckoutSession,
    constructStripeWebhookEvent,
    createPayPalOrder,
    capturePayPalOrder,
    verifyPayPalWebhook,
    getPaymentProvidersStatus
} = require('./payments');

const router = express.Router();
const SIMPLYBOOK_URL = 'https://user-api.simplybook.me';

function appendQueryParam(urlStr, key, value, encodeValue = true) {
    const sep = urlStr.includes('?') ? '&' : '?';
    const rendered = encodeValue ? encodeURIComponent(value) : value;
    return `${urlStr}${sep}${encodeURIComponent(key)}=${rendered}`;
}

function extractRequestShop(req) {
    const candidate =
        req.shop ||
        req.params?.shop ||
        req.query?.shop ||
        req.headers?.['x-shopify-shop-domain'] ||
        req.body?.shop;
    if (!candidate) return null;
    return normalizeShop(String(candidate));
}

async function resolveStoreContext(req, { fallbackShop = null } = {}) {
    const shop = extractRequestShop(req) || (fallbackShop ? normalizeShop(fallbackShop) : null);

    if (shop) {
        const storeConfig = await getStoreSettings(shop);
        return { shop, storeConfig };
    }

    const hasLegacyEnv = Boolean(
        process.env.ALLOW_ENV_STORE_FALLBACK === 'true' ||
        process.env.SIMPLYBOOK_COMPANY_LOGIN ||
        process.env.STRIPE_SECRET_KEY ||
        process.env.PAYPAL_CLIENT_ID
    );

    if (hasLegacyEnv) {
        const storeConfig = await getStoreSettings(null, { allowEnvFallback: true });
        return { shop: null, storeConfig };
    }

    const err = new Error('Missing Shopify store domain (shop). Access via Shopify App Proxy (/apps/booking/*) or pass ?shop=your-store.myshopify.com.');
    err.statusCode = 400;
    throw err;
}

const throwIfRpcError = (data, label) =>
    data.error
        ? (() => { throw new Error(`${label}: ${data.error.message}`); })()
        : data.result;

async function callSimplyBook(storeConfig, method, params = [], optional = false) {
    const companyLogin = storeConfig?.simplybookCompanyLogin;
    const apiKey = storeConfig?.simplybookApiKey;

    if (!companyLogin || !apiKey) {
        const err = new Error('SimplyBook.me credentials are not configured for this store. Open Shopify App Settings to configure them.');
        err.statusCode = 503;
        throw err;
    }

    try {
        const loginResponse = await axios.post(`${SIMPLYBOOK_URL}/login`, {
            jsonrpc: '2.0',
            method: 'getToken',
            params: [companyLogin, apiKey],
            id: 1
        }, { timeout: 10000 });

        const token = throwIfRpcError(loginResponse.data, 'Login Error');

        const response = await axios.post(SIMPLYBOOK_URL, {
            jsonrpc: '2.0',
            method,
            params,
            id: Date.now()
        }, {
            headers: {
                'X-Company-Login': companyLogin,
                'X-Token': token
            },
            timeout: 15000
        });

        return throwIfRpcError(response.data, `API Error [${method}]`);
    } catch (error) {
        const logFn = optional ? console.warn : console.error;
        logFn(`[SimplyBook:${storeConfig?.shop || 'default'}] Call Failed (${method}): ${error.message}`);
        throw error;
    }
}

const parseAdditionalFields = (raw) =>
    typeof raw === 'string'
        ? (() => {
            try { return JSON.parse(raw); }
            catch (e) { console.error('Failed to parse additionalFields:', e); return {}; }
        })()
        : (raw ?? {});

const resolveCountryField = (fields, countryFieldHash) => {
    const hash = countryFieldHash || DEFAULT_COUNTRY_FIELD_HASH;
    const { '76': legacyCountry, ...restFields } = fields;
    return {
        ...restFields,
        [hash]: fields[hash] ?? legacyCountry ?? 'Others'
    };
};

async function confirmSimplyBookBooking(storeConfig, metadata, paymentKey, provider) {
    const { booking_id, booking_hash, client_email } = metadata || {};
    if (!booking_id || !booking_hash) {
        throw new Error('Missing booking_id or booking_hash in payment metadata');
    }

    const shopLabel = storeConfig?.shop || 'default';
    const scopedPaymentKey = paymentKey ? `${shopLabel}:${paymentKey}` : null;

    if (scopedPaymentKey && (await hasProcessedPayment(scopedPaymentKey))) {
        console.log(`[Payment:${shopLabel}] ${scopedPaymentKey} already processed — skipping duplicate.`);
        return false;
    }

    if (!storeConfig?.simplybookApiSecret) {
        throw new Error('SimplyBook API Secret is not configured for this store');
    }

    console.log(`[Payment:${shopLabel}] Confirming booking ${booking_id} (client: ${client_email || 'unknown'})`);
    const sign = crypto
        .createHash('md5')
        .update(String(booking_id) + String(booking_hash) + String(storeConfig.simplybookApiSecret))
        .digest('hex');

    await callSimplyBook(storeConfig, 'confirmBooking', [booking_id, sign]);
    if (scopedPaymentKey) {
        await markPaymentProcessed(scopedPaymentKey, {
            shop: shopLabel,
            bookingId: String(booking_id),
            provider: provider || ''
        });
    }
    console.log(`[Payment:${shopLabel}] Booking ${booking_id} confirmed.`);
    return true;
}

function parsePayPalCustomId(customId) {
    if (!customId) return null;
    try {
        return JSON.parse(customId);
    } catch (err) {
        console.warn('[PayPal] Failed to parse custom_id JSON:', err.message);
        return null;
    }
}

router.get('/payment-methods-check', async (req, res) => {
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        return res.json({
            success: true,
            shop,
            currency: storeConfig.currency,
            providers: getPaymentProvidersStatus(storeConfig)
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.post('/book', async (req, res) => {
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);

        let {
            eventId,
            serviceTitle,
            servicePrice,
            unitId,
            date,
            time,
            clientData,
            additionalFields,
            couponCode,
            paymentProvider = 'stripe'
        } = req.body;

        const provider = String(paymentProvider).toLowerCase().trim();
        if (provider !== 'stripe' && provider !== 'paypal') {
            return res.status(400).json({
                success: false,
                error: 'Unsupported paymentProvider. Use "stripe" or "paypal".'
            });
        }

        couponCode = typeof couponCode === 'string' ? couponCode.trim() : '';
        if (couponCode) {
            return res.status(422).json({
                success: false,
                error: 'Coupon checkout is not yet enabled. No booking or payment was created.'
            });
        }

        additionalFields = resolveCountryField(
            parseAdditionalFields(additionalFields),
            storeConfig.simplybookCountryFieldHash
        );

        const bookingResult = await callSimplyBook(storeConfig, 'book', [
            eventId,
            unitId,
            date,
            time,
            clientData,
            additionalFields,
            1
        ]);

        const displayTitle = serviceTitle || 'Consultation';
        const bookingRef = bookingResult.code || bookingResult.id || 'Ref';

        const rawPrice = String(servicePrice || '').replace(/[^0-9.]/g, '').trim();
        const parsedPrice = parseFloat(rawPrice);
        if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid service price' });
        }
        const paymentAmount = parsedPrice.toFixed(2);

        const baseUrl = PUBLIC_BASE_URL.replace(/\/$/, '');
        const successBaseUrl = storeConfig.bookingSuccessUrl;
        const cancelUrl = storeConfig.bookingCancelUrl;

        if (!successBaseUrl || !cancelUrl) {
            return res.status(503).json({
                success: false,
                error: 'Booking Success URL and Cancel URL are not configured for this store.'
            });
        }

        const paypalReturnUrl = shop
            ? `${baseUrl}/api/paypal/capture?shop=${encodeURIComponent(shop)}`
            : `${baseUrl}/api/paypal/capture`;

        const payment = provider === 'paypal'
            ? await createPayPalOrder(storeConfig, {
                amountValue: paymentAmount,
                title: displayTitle,
                bookingRef,
                clientName: clientData?.name,
                clientEmail: clientData?.email,
                bookingId: bookingResult.id,
                bookingHash: bookingResult.hash,
                shop,
                returnUrl: paypalReturnUrl,
                cancelUrl
            })
            : await createStripeCheckoutSession(storeConfig, {
                amountValue: paymentAmount,
                title: displayTitle,
                bookingRef,
                clientName: clientData?.name,
                clientEmail: clientData?.email,
                bookingId: bookingResult.id,
                bookingHash: bookingResult.hash,
                shop,
                successUrl: appendQueryParam(successBaseUrl, 'session_id', '{CHECKOUT_SESSION_ID}', false),
                cancelUrl
            });

        return res.json({
            success: true,
            ...payment
        });
    } catch (error) {
        console.error('Booking Error:', error.message);
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

async function handlePayPalCapture(req, res) {
    try {
        const orderId = req.query.token || req.query.orderId || req.body?.orderId;
        if (!orderId) {
            return res.status(400).json({ success: false, error: 'Missing PayPal orderId/token' });
        }

        const { storeConfig } = await resolveStoreContext(req);
        const captureData = await capturePayPalOrder(storeConfig, orderId);

        if (captureData.status !== 'COMPLETED') {
            return res.status(400).json({
                success: false,
                error: `PayPal order not completed (status: ${captureData.status})`
            });
        }

        const unit = captureData.purchase_units?.[0];
        const capture = unit?.payments?.captures?.[0];
        const customId = capture?.custom_id || unit?.custom_id;
        const metadata = parsePayPalCustomId(customId);

        if (metadata) {
            await confirmSimplyBookBooking(storeConfig, metadata, `paypal:${capture?.id || orderId}`, 'paypal');
        }

        if (req.method === 'GET') {
            const redirectUrl = appendQueryParam(storeConfig.bookingSuccessUrl, 'paypal_order_id', orderId, true);
            return res.redirect(redirectUrl);
        }

        return res.json({
            success: true,
            status: captureData.status,
            orderId,
            bookingId: metadata?.booking_id || null
        });
    } catch (error) {
        console.error('[PayPal] Capture error:', error.response?.data || error.message);
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
}

router.get('/paypal/capture', handlePayPalCapture);
router.post('/paypal/capture', handlePayPalCapture);

async function handlePayPalWebhook(req, res) {
    try {
        const resourceCustomId = req.body?.resource?.custom_id;
        const parsedMeta = parsePayPalCustomId(resourceCustomId);
        const { storeConfig } = await resolveStoreContext(req, {
            fallbackShop: parsedMeta?.shop || null
        });

        const isValid = await verifyPayPalWebhook(storeConfig, req.headers, req.body);
        if (!isValid) {
            console.warn(`[PayPal Webhook:${storeConfig.shop || 'default'}] Invalid signature`);
            return res.status(400).send('Invalid signature');
        }

        const event = req.body;
        if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
            const resource = event.resource || {};
            const metadata = parsePayPalCustomId(resource.custom_id);
            if (metadata) {
                await confirmSimplyBookBooking(storeConfig, metadata, `paypal:${resource.id || event.id}`, 'paypal');
            } else {
                console.warn('[PayPal Webhook] PAYMENT.CAPTURE.COMPLETED missing custom_id metadata');
            }
        }

        return res.status(200).json({ received: true });
    } catch (error) {
        console.error('[PayPal Webhook] Error:', error.message);
        return res.status(error.statusCode || 500).send('Webhook processing failed');
    }
}

router.post('/webhook/paypal/:shop', handlePayPalWebhook);
router.post('/webhook/paypal', handlePayPalWebhook);

async function stripeWebhookHandler(req, res) {
    const signature = req.headers['stripe-signature'];
    let storeConfig;

    try {
        ({ storeConfig } = await resolveStoreContext(req));
    } catch (error) {
        return res.status(error.statusCode || 400).send(`Webhook Error: ${error.message}`);
    }

    let event;
    try {
        event = constructStripeWebhookEvent(storeConfig, req.body, signature);
    } catch (error) {
        console.error(`[Stripe Webhook:${storeConfig.shop || 'default'}] Signature verification failed:`, error.message);
        return res.status(400).send(`Webhook Error: ${error.message}`);
    }

    try {
        if (event.type === 'checkout.session.completed') {
            const session = event.data.object;
            if (session.payment_status === 'paid') {
                await confirmSimplyBookBooking(storeConfig, session.metadata, `stripe:${session.id}`, 'stripe');
            }
        }
        return res.json({ received: true });
    } catch (error) {
        console.error(`[Stripe Webhook:${storeConfig.shop || 'default'}] Processing error:`, error.message);
        return res.status(500).json({ error: error.message });
    }
}

router.get('/services', async (req, res) => {
    try {
        const { storeConfig } = await resolveStoreContext(req);
        const [services, locations] = await Promise.allSettled([
            callSimplyBook(storeConfig, 'getEventList'),
            callSimplyBook(storeConfig, 'getLocationList', [], true)
        ]);

        if (services.status === 'rejected') {
            throw services.reason;
        }

        const servicesData = services.value || {};
        const locArray = (locations.status === 'fulfilled' && locations.value)
            ? (Array.isArray(locations.value) ? locations.value : Object.values(locations.value))
            : [];

        const locationMap = {};
        locArray
            .filter((loc) => loc?.id)
            .forEach((loc) => { locationMap[String(loc.id)] = loc; });

        const serviceEntries = Array.isArray(servicesData)
            ? servicesData.map((s, i) => [String(i), s])
            : Object.entries(servicesData);

        const enrichedServices = Object.fromEntries(serviceEntries.map(([key, svc]) => {
            const locId = String(svc.location_id || svc.location || '');
            const matchedLoc = locationMap[locId] || null;

            return [key, {
                ...svc,
                _location: matchedLoc
                    ? {
                        name: matchedLoc.name || '',
                        address: matchedLoc.address || '',
                        city: matchedLoc.city || '',
                        country: matchedLoc.country || '',
                        zip: matchedLoc.zip || matchedLoc.postal_code || ''
                    }
                    : null
            }];
        }));

        res.json({ success: true, data: enrichedServices });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/performers', async (req, res) => {
    try {
        const { storeConfig } = await resolveStoreContext(req);
        const { serviceId } = req.query;
        const allPerformers = await callSimplyBook(storeConfig, 'getUnitList');

        if (!serviceId) {
            return res.json({ success: true, data: allPerformers });
        }

        const allServices = await callSimplyBook(storeConfig, 'getEventList');
        const selectedService = allServices[serviceId];
        if (!selectedService) {
            return res.status(404).json({ success: false, error: 'Service not found' });
        }

        const unitMap = selectedService.unit_map;
        const hasUnits = unitMap && Object.keys(unitMap).length > 0;
        const filteredPerformers = hasUnits
            ? Object.fromEntries(
                Object.entries(allPerformers)
                    .filter(([unitId]) => Object.prototype.hasOwnProperty.call(unitMap, unitId))
            )
            : allPerformers;

        return res.json({ success: true, data: filteredPerformers });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/first-working-day', async (req, res) => {
    try {
        const { unitId } = req.query;
        if (!unitId) {
            return res.status(400).json({ error: 'Missing unitId' });
        }
        const { storeConfig } = await resolveStoreContext(req);
        const date = await callSimplyBook(storeConfig, 'getFirstWorkingDay', [unitId]);
        return res.json({ success: true, date });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/calendar', async (req, res) => {
    try {
        const { year, month, unitId } = req.query;
        if (!year || !month || !unitId) {
            return res.status(400).json({ error: 'Missing params' });
        }
        const { storeConfig } = await resolveStoreContext(req);
        const calendar = await callSimplyBook(storeConfig, 'getWorkCalendar', [year, month, unitId]);
        return res.json({ success: true, data: calendar });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/slots', async (req, res) => {
    try {
        const { date, eventId, unitId, count } = req.query;
        if (!date || !eventId || !unitId) {
            return res.status(400).json({ error: 'Missing params' });
        }
        const { storeConfig } = await resolveStoreContext(req);
        const matrix = await callSimplyBook(storeConfig, 'getStartTimeMatrix', [
            date,
            date,
            eventId,
            unitId,
            parseInt(count, 10) || 1
        ]);
        return res.json({ success: true, data: matrix });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/intake-forms', async (req, res) => {
    try {
        const { serviceId } = req.query;
        if (!serviceId) {
            return res.status(400).json({ success: false, error: 'Missing serviceId' });
        }
        const { storeConfig } = await resolveStoreContext(req);
        const fieldsRaw = await callSimplyBook(storeConfig, 'getAdditionalFields', [serviceId]);
        const fieldsArray = fieldsRaw
            ? (Array.isArray(fieldsRaw) ? fieldsRaw : Object.values(fieldsRaw))
            : [];
        return res.json({ success: true, data: fieldsArray });
    } catch (error) {
        console.error('Error fetching intake forms:', error.message);
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/validate-promo', async (req, res) => {
    try {
        const { code } = req.query;
        if (!code) {
            return res.status(400).json({ success: false, error: 'Missing promo code' });
        }
        const { storeConfig } = await resolveStoreContext(req);
        const promoInfo = await callSimplyBook(storeConfig, 'getPromocodeInfo', [code]);
        return promoInfo
            ? res.json({ success: true, data: promoInfo })
            : res.json({ success: false, error: 'Invalid promo code' });
    } catch (error) {
        console.error('Error validating promo code:', error.message);
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

module.exports = {
    bookingRouter: router,
    stripeWebhookHandler
};
