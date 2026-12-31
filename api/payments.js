const axios = require('axios');
const Stripe = require('stripe');

const getStripeClient = (storeConfig) => {
    const key = storeConfig?.stripeSecretKey;
    if (!key) {
        throw new Error('Stripe is not configured for this store (missing Stripe Secret Key in App Settings)');
    }
    return new Stripe(key);
};

const getPayPalBaseUrl = (storeConfig) =>
    storeConfig?.paypalMode === 'live'
        ? 'https://api-m.paypal.com'
        : 'https://api-m.sandbox.paypal.com';

async function getPayPalAccessToken(storeConfig) {
    const clientId = storeConfig?.paypalClientId;
    const clientSecret = storeConfig?.paypalClientSecret;
    if (!clientId || !clientSecret) {
        throw new Error('PayPal is not configured for this store (missing PayPal Client ID or Secret in App Settings)');
    }

    const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const response = await axios.post(
        `${getPayPalBaseUrl(storeConfig)}/v1/oauth2/token`,
        'grant_type=client_credentials',
        {
            headers: {
                Authorization: `Basic ${auth}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            timeout: 10000
        }
    );

    return response.data.access_token;
}

function buildPayPalCustomId({ bookingId, bookingHash, shop, clientEmail, flow, purchaseId, payRef, invoiceId }) {
    if (flow === 'package' && purchaseId) {
        const pkgMeta = JSON.stringify({
            flow: 'package',
            purchase_id: String(purchaseId),
            shop: shop || ''
        });
        if (pkgMeta.length <= 127) return pkgMeta;
        return JSON.stringify({ flow: 'package', purchase_id: String(purchaseId) }).slice(0, 127);
    }

    if (flow === 'consultation_invoice' && payRef) {
        const consMeta = JSON.stringify({
            flow: 'consultation_invoice',
            pay_ref: String(payRef),
            invoice_id: invoiceId ? String(invoiceId) : '',
            shop: shop || ''
        });
        if (consMeta.length <= 127) return consMeta;
        return JSON.stringify({ flow: 'consultation_invoice', pay_ref: String(payRef) }).slice(0, 127);
    }

    const full = JSON.stringify({
        booking_id: bookingId,
        booking_hash: bookingHash,
        shop: shop || '',
        client_email: clientEmail || ''
    });
    if (full.length <= 127) {
        return full;
    }

    const compact = JSON.stringify({
        booking_id: bookingId,
        booking_hash: bookingHash,
        shop: shop || ''
    });
    if (compact.length <= 127) {
        return compact;
    }

    return JSON.stringify({
        booking_id: bookingId,
        booking_hash: bookingHash
    }).slice(0, 127);
}

const ZERO_DECIMAL_CURRENCIES = new Set([
    'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga',
    'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf'
]);

function toStripeUnitAmount(amountValue, currencyLower) {
    const parsed = parseFloat(amountValue);
    if (ZERO_DECIMAL_CURRENCIES.has(currencyLower)) {
        return Math.round(parsed);
    }
    return Math.round(parsed * 100);
}

async function createStripeCheckoutSession(storeConfig, {
    amountValue,
    currency: overrideCurrency,
    title,
    bookingRef,
    clientName,
    clientEmail,
    bookingId,
    bookingHash,
    flow,
    purchaseId,
    payRef,
    invoiceId,
    attemptKey,
    shop,
    successUrl,
    cancelUrl
}) {
    const stripe = getStripeClient(storeConfig);
    const currency = (overrideCurrency || storeConfig?.currency || 'EUR').toLowerCase();
    const unitAmount = toStripeUnitAmount(amountValue, currency);
    const metadata = {
        shop: String(shop || ''),
        booking_id: String(bookingId || ''),
        booking_hash: String(bookingHash || ''),
        booking_code: String(bookingRef || ''),
        client_email: String(clientEmail || ''),
        ...(flow ? { flow: String(flow) } : {}),
        ...(purchaseId ? { purchase_id: String(purchaseId) } : {}),
        ...(payRef ? { pay_ref: String(payRef) } : {}),
        ...(invoiceId ? { invoice_id: String(invoiceId) } : {}),
        ...(attemptKey ? { attempt_key: String(attemptKey).slice(0, 500) } : {})
    };

    const expiresAt = Math.floor(Date.now() / 1000) + 30 * 60;

    // Omit deprecated `payment_method_types` (removed in Stripe API 2026-09-30.endive+)
    // so Stripe uses Dynamic Payment Methods managed per-store in Stripe Dashboard.
    const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        expires_at: expiresAt,
        customer_email: clientEmail || undefined,
        line_items: [
            {
                price_data: {
                    currency,
                    product_data: {
                        name: title,
                        description: `${clientName || 'Client'} (#${bookingRef})`
                    },
                    unit_amount: unitAmount
                },
                quantity: 1
            }
        ],
        metadata,
        payment_intent_data: { metadata },
        success_url: successUrl,
        cancel_url: cancelUrl
    });

    return {
        provider: 'stripe',
        paymentUrl: session.url,
        sessionId: session.id
    };
}

async function retrieveStripeCheckoutSession(storeConfig, sessionId) {
    const stripe = getStripeClient(storeConfig);
    return stripe.checkout.sessions.retrieve(sessionId);
}

function constructStripeWebhookEvent(storeConfig, rawBody, signature) {
    const webhookSecret = storeConfig?.stripeWebhookSecret;
    if (!webhookSecret) {
        throw new Error('Stripe Webhook Secret is not configured for this store');
    }
    const stripe = getStripeClient(storeConfig);
    return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
}

async function createPayPalOrder(storeConfig, {
    amountValue,
    currency: overrideCurrency,
    title,
    bookingRef,
    clientName,
    clientEmail,
    bookingId,
    bookingHash,
    flow,
    purchaseId,
    payRef,
    invoiceId,
    shop,
    returnUrl,
    cancelUrl
}) {
    const accessToken = await getPayPalAccessToken(storeConfig);
    const currencyCode = (overrideCurrency || storeConfig?.currency || 'EUR').toUpperCase();
    const formattedAmount = ZERO_DECIMAL_CURRENCIES.has(currencyCode.toLowerCase())
        ? String(Math.round(parseFloat(amountValue)))
        : parseFloat(amountValue).toFixed(2);
    const customId = buildPayPalCustomId({ bookingId, bookingHash, shop, clientEmail, flow, purchaseId, payRef, invoiceId });

    const response = await axios.post(
        `${getPayPalBaseUrl(storeConfig)}/v2/checkout/orders`,
        {
            intent: 'CAPTURE',
            purchase_units: [
                {
                    reference_id: String(bookingRef).slice(0, 256),
                    description: `${title} - ${clientName || 'Client'} (#${bookingRef})`.slice(0, 127),
                    custom_id: customId,
                    amount: {
                        currency_code: currencyCode,
                        value: formattedAmount
                    }
                }
            ],
            application_context: {
                return_url: returnUrl,
                cancel_url: cancelUrl,
                user_action: 'PAY_NOW'
            }
        },
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );

    const approveLink = response.data.links?.find((link) => link.rel === 'approve');
    if (!approveLink?.href) {
        throw new Error('PayPal did not return an approval URL');
    }

    return {
        provider: 'paypal',
        paymentUrl: approveLink.href,
        orderId: response.data.id
    };
}

async function capturePayPalOrder(storeConfig, orderId) {
    const accessToken = await getPayPalAccessToken(storeConfig);
    const response = await axios.post(
        `${getPayPalBaseUrl(storeConfig)}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
        {},
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );

    return response.data;
}

async function getPayPalOrder(storeConfig, orderId) {
    const accessToken = await getPayPalAccessToken(storeConfig);
    const response = await axios.get(
        `${getPayPalBaseUrl(storeConfig)}/v2/checkout/orders/${encodeURIComponent(orderId)}`,
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );

    return response.data;
}

async function verifyPayPalWebhook(storeConfig, headers, webhookEvent) {
    const webhookId = storeConfig?.paypalWebhookId;
    if (!webhookId) {
        throw new Error('PayPal Webhook ID is not configured for this store');
    }

    const transmissionId = headers['paypal-transmission-id'];
    const transmissionTime = headers['paypal-transmission-time'];
    const certUrl = headers['paypal-cert-url'];
    const authAlgo = headers['paypal-auth-algo'];
    const transmissionSig = headers['paypal-transmission-sig'];

    if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
        return false;
    }

    const accessToken = await getPayPalAccessToken(storeConfig);
    const response = await axios.post(
        `${getPayPalBaseUrl(storeConfig)}/v1/notifications/verify-webhook-signature`,
        {
            auth_algo: authAlgo,
            cert_url: certUrl,
            transmission_id: transmissionId,
            transmission_sig: transmissionSig,
            transmission_time: transmissionTime,
            webhook_id: webhookId,
            webhook_event: webhookEvent
        },
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );

    return response.data?.verification_status === 'SUCCESS';
}

async function detectPayPalMode(clientId, clientSecret) {
    const id = String(clientId || '').trim();
    const secret = String(clientSecret || '').trim();
    if (!id || !secret) {
        return { mode: null, verified: false };
    }

    const auth = Buffer.from(`${id}:${secret}`).toString('base64');
    const probe = async (mode, baseUrl) => {
        const res = await axios.post(
            `${baseUrl}/v1/oauth2/token`,
            'grant_type=client_credentials',
            {
                headers: {
                    Authorization: `Basic ${auth}`,
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                timeout: 6000
            }
        );
        if (res.status >= 200 && res.status < 300 && res.data?.access_token) {
            return mode;
        }
        throw new Error('No access token');
    };

    const [sandboxRes, liveRes] = await Promise.allSettled([
        probe('sandbox', 'https://api-m.sandbox.paypal.com'),
        probe('live', 'https://api-m.paypal.com')
    ]);

    if (liveRes.status === 'fulfilled') return { mode: 'live', verified: true };
    if (sandboxRes.status === 'fulfilled') return { mode: 'sandbox', verified: true };
    return { mode: null, verified: false };
}

function getPaymentProvidersStatus(storeConfig) {
    const stripeKey = storeConfig?.stripeSecretKey || '';
    const paypalId = storeConfig?.paypalClientId || '';
    const paypalSecret = storeConfig?.paypalClientSecret || '';

    return {
        stripe: {
            configured: Boolean(stripeKey),
            webhookConfigured: Boolean(storeConfig?.stripeWebhookSecret),
            mode: stripeKey.startsWith('sk_live_') ? 'live' : 'test'
        },
        paypal: {
            configured: Boolean(paypalId && paypalSecret),
            webhookConfigured: Boolean(storeConfig?.paypalWebhookId),
            mode: storeConfig?.paypalMode === 'live' ? 'live' : 'sandbox'
        }
    };
}

module.exports = {
    createStripeCheckoutSession,
    retrieveStripeCheckoutSession,
    constructStripeWebhookEvent,
    createPayPalOrder,
    capturePayPalOrder,
    getPayPalOrder,
    verifyPayPalWebhook,
    getPayPalBaseUrl,
    detectPayPalMode,
    getPaymentProvidersStatus
};
