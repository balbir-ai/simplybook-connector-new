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

function buildPayPalCustomId({ bookingId, bookingHash, shop, clientEmail }) {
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

async function createStripeCheckoutSession(storeConfig, {
    amountValue,
    title,
    bookingRef,
    clientName,
    clientEmail,
    bookingId,
    bookingHash,
    shop,
    successUrl,
    cancelUrl
}) {
    const stripe = getStripeClient(storeConfig);
    const unitAmount = Math.round(parseFloat(amountValue) * 100);
    const currency = (storeConfig?.currency || 'EUR').toLowerCase();

    const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        mode: 'payment',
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
        metadata: {
            shop: String(shop || ''),
            booking_id: String(bookingId),
            booking_hash: String(bookingHash),
            client_email: String(clientEmail || '')
        },
        success_url: successUrl,
        cancel_url: cancelUrl
    });

    return {
        provider: 'stripe',
        paymentUrl: session.url,
        sessionId: session.id
    };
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
    title,
    bookingRef,
    clientName,
    clientEmail,
    bookingId,
    bookingHash,
    shop,
    returnUrl,
    cancelUrl
}) {
    const accessToken = await getPayPalAccessToken(storeConfig);
    const currencyCode = (storeConfig?.currency || 'EUR').toUpperCase();
    const customId = buildPayPalCustomId({ bookingId, bookingHash, shop, clientEmail });

    const response = await axios.post(
        `${getPayPalBaseUrl(storeConfig)}/v2/checkout/orders`,
        {
            intent: 'CAPTURE',
            purchase_units: [
                {
                    reference_id: String(bookingRef),
                    description: `${title} - ${clientName || 'Client'} (#${bookingRef})`.slice(0, 127),
                    custom_id: customId,
                    amount: {
                        currency_code: currencyCode,
                        value: amountValue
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
    constructStripeWebhookEvent,
    createPayPalOrder,
    capturePayPalOrder,
    verifyPayPalWebhook,
    getPayPalBaseUrl,
    getPaymentProvidersStatus
};
