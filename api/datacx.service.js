const axios = require('axios');
const crypto = require('crypto');
const { insertDatacxLog, getDatacxLog } = require('./packages.db');
const { formatPackageDuration, buildDynamicBookingUrls } = require('./simplybook-packages.service');

const DEFAULT_DATACX_ENDPOINT = 'https://cdp.d8a.cx/v1/track';

/**
 * Available dynamic fields that can be selected in Admin UI property mappings
 * or interpolated with {{field_name}} syntax.
 */
const AVAILABLE_DYNAMIC_FIELDS = [
    { key: 'customer_name', label: 'Customer Name' },
    { key: 'customer_email', label: 'Customer Email' },
    { key: 'customer_phone', label: 'Customer Phone' },
    { key: 'client_id', label: 'SimplyBook Client ID' },
    { key: 'package_id', label: 'Package ID' },
    { key: 'package_instance_id', label: 'Package Instance ID' },
    { key: 'package_purchase_id', label: 'Connector Purchase ID' },
    { key: 'package_name', label: 'Package Name' },
    { key: 'package_duration', label: 'Package Duration' },
    { key: 'package_status', label: 'Package Status' },
    { key: 'purchase_date', label: 'Purchase Date' },
    { key: 'start_date', label: 'Start Date' },
    { key: 'expiry_date', label: 'Expiry Date' },
    { key: 'included_services', label: 'Included Services (Array)' },
    { key: 'total_credits', label: 'Total Credits' },
    { key: 'used_credits', label: 'Used Credits' },
    { key: 'remaining_credits', label: 'Remaining Credits' },
    { key: 'service_booking_urls', label: 'All Dynamic Service Booking URLs' },
    { key: 'booking_url', label: 'Target / Primary Service Booking URL' },
    { key: 'appointment_id', label: 'Appointment Booking ID' },
    { key: 'appointment_code', label: 'Appointment Booking Code' },
    { key: 'appointment_service', label: 'Appointment Service Name' },
    { key: 'appointment_provider', label: 'Appointment Provider Name' },
    { key: 'appointment_date', label: 'Appointment Date' },
    { key: 'appointment_time', label: 'Appointment Time' },
    { key: 'appointment_status', label: 'Appointment Status' },
    { key: 'coupon_applied', label: 'Coupon Applied (Boolean)' },
    { key: 'coupon_code', label: 'Coupon Code' },
    { key: 'coupon_title', label: 'Coupon Title' },
    { key: 'discount_type', label: 'Discount Type' },
    { key: 'discount_value', label: 'Discount Value' },
    { key: 'discount_amount', label: 'Discount Amount' },
    { key: 'original_price', label: 'Original Price' },
    { key: 'tax', label: 'Tax Amount' },
    { key: 'final_amount', label: 'Final Amount' },
    { key: 'paid_amount', label: 'Paid Amount' },
    { key: 'currency', label: 'Currency' },
    { key: 'payment_method', label: 'Payment Method' },
    { key: 'payment_status', label: 'Payment Status' },
    { key: 'transaction_id', label: 'Transaction ID' },
    { key: 'program_day', label: 'Program Day' },
    { key: 'event_timestamp', label: 'Event Timestamp (ISO)' },
    { key: 'responsible_team', label: 'Responsible Team' },
    { key: 'shop', label: 'Shopify Store Domain' }
];

function normalizeAuthHeader(rawAuth) {
    const val = String(rawAuth || '').trim();
    if (!val) return '';
    if (/^(basic|bearer)\s+/i.test(val)) return val;
    // Allow merchants to paste either the full "Basic ..." header OR a raw write key
    const encoded = Buffer.from(`${val}:`, 'utf8').toString('base64');
    return `Basic ${encoded}`;
}

function buildContextValues({
    storeConfig,
    purchase,
    credits = [],
    redemption = null,
    rule = null,
    programDay = null,
    timestamp = new Date().toISOString()
}) {
    const totalCredits = credits.reduce((s, c) => s + Number(c.totalQty || 0), 0);
    const usedCredits = credits.reduce((s, c) => s + Number(c.usedQty || 0), 0);
    const remainingCredits = Math.max(0, totalCredits - usedCredits);

    const includeUrls = rule ? rule.includeBookingUrls !== false : true;
    const urls = includeUrls ? buildDynamicBookingUrls(storeConfig, purchase, credits) : { byServiceId: {}, list: [], primaryUrl: '' };

    const targetServiceId = rule?.serviceId ? String(rule.serviceId) : (redemption?.serviceId ? String(redemption.serviceId) : null);
    const primaryBookingUrl = (targetServiceId && urls.byServiceId[targetServiceId]) || urls.primaryUrl || '';

    const includedServices = credits.map((c) => ({
        service_id: String(c.serviceId),
        service_name: c.serviceName,
        total_credits: c.totalQty,
        used_credits: c.usedQty,
        remaining_credits: c.remainingQty,
        ...(includeUrls && urls.byServiceId[c.serviceId] ? { booking_url: urls.byServiceId[c.serviceId] } : {})
    }));

    const durationLabel = formatPackageDuration(purchase.packageDuration, purchase.packageDurationType) || '';

    return {
        customer_name: purchase.customerName || '',
        customer_email: purchase.customerEmail || '',
        customer_phone: purchase.customerPhone || '',
        client_id: purchase.simplybookClientId || '',
        package_id: String(purchase.packageId || ''),
        package_instance_id: purchase.simplybookInstanceId || purchase.id,
        package_purchase_id: purchase.id,
        package_name: purchase.packageName || '',
        package_duration: durationLabel,
        package_status: purchase.status || 'active',
        purchase_date: purchase.purchaseDate || '',
        start_date: purchase.startDate || '',
        expiry_date: purchase.expiryDate || '',
        included_services: includedServices,
        total_credits: totalCredits,
        used_credits: usedCredits,
        remaining_credits: remainingCredits,
        service_booking_urls: includeUrls ? urls.byServiceId : {},
        booking_url: includeUrls ? primaryBookingUrl : '',
        appointment_id: redemption?.bookingId || null,
        appointment_code: redemption?.bookingCode || null,
        appointment_service: redemption?.serviceName || null,
        appointment_provider: redemption?.providerName || null,
        appointment_date: redemption?.appointmentDate || null,
        appointment_time: redemption?.appointmentTime || null,
        appointment_status: redemption?.status || null,
        coupon_applied: Boolean(purchase.couponApplied),
        coupon_code: purchase.couponCode || '',
        coupon_title: purchase.couponTitle || '',
        discount_type: purchase.discountType || '',
        discount_value: Number(purchase.discountValue ?? 0),
        discount_amount: Number(purchase.discountAmount ?? 0),
        original_price: Number(purchase.originalPrice ?? 0),
        tax: Number(purchase.taxAmount ?? 0),
        final_amount: Number(purchase.finalAmount ?? 0),
        paid_amount: Number(purchase.paidAmount ?? 0),
        currency: purchase.currency || storeConfig?.currency || 'USD',
        payment_method: purchase.paymentMethod || '',
        payment_status: purchase.paymentStatus || '',
        transaction_id: purchase.transactionId || '',
        program_day: programDay !== null && programDay !== undefined ? Number(programDay) : null,
        event_timestamp: timestamp,
        responsible_team: rule?.responsibleTeam || '',
        shop: storeConfig?.shop || purchase.shop || ''
    };
}

function resolveMappedValue(mapping, ctx) {
    if (mapping.mode === 'static') {
        // Also support {{token}} interpolation inside static strings
        return String(mapping.value || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k) => {
            const v = ctx[k];
            return v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
        });
    }
    const fieldName = String(mapping.value || '').trim();
    if (Object.prototype.hasOwnProperty.call(ctx, fieldName)) {
        return ctx[fieldName];
    }
    return '';
}

/**
 * Builds the exact DataCX /v1/track payload matching the user's supplied form_submitted
 * reference and Brevo event property structure (event name + flat individual properties).
 */
function buildDatacxTrackPayload({
    eventName,
    storeConfig,
    purchase,
    credits = [],
    redemption = null,
    rule = null,
    programDay = null,
    isTest = false,
    messageId = null
}) {
    const now = new Date().toISOString();
    const ctx = buildContextValues({
        storeConfig,
        purchase,
        credits,
        redemption,
        rule,
        programDay,
        timestamp: now
    });

    // Base properties include all validated package/customer/transaction fields;
    // rule.propertyMappings can add, rename, or override any keys dynamically.
    let properties = { ...ctx };
    if (rule && Array.isArray(rule.propertyMappings) && rule.propertyMappings.length > 0) {
        const customProps = {};
        for (const m of rule.propertyMappings) {
            if (!m || !m.key) continue;
            customProps[m.key] = resolveMappedValue(m, ctx);
        }
        properties = { ...properties, ...customProps };
    }
    if (isTest) {
        properties.is_test_event = true;
    }

    const userId = ctx.customer_email || ctx.customer_phone || ctx.client_id || null;
    const anonSeed = `${ctx.shop}:${ctx.customer_email || purchase.id}`;
    const anonymousId = `sb-pkg-${crypto.createHash('sha256').update(anonSeed).digest('hex').slice(0, 24)}`;
    const msgId = messageId || (typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sb-dcx-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);

    return {
        event: String(eventName || rule?.eventName || 'package_event').trim(),
        type: 'track',
        channel: 'server',
        properties,
        context: {
            traits: {
                name: ctx.customer_name,
                email: ctx.customer_email,
                phone: ctx.customer_phone,
                client_id: ctx.client_id
            },
            timezone: purchase.storeTimezone || 'UTC',
            source: 'simplybook_connector_backend',
            shop: ctx.shop
        },
        originalTimestamp: now,
        messageId: msgId,
        userId,
        anonymousId,
        integrations: {
            All: true
        },
        sentAt: now
    };
}

/**
 * Sends a single track event from the backend to DataCX (https://cdp.d8a.cx/v1/track)
 * and persists the delivery log in PostgreSQL.
 */
async function sendDatacxEvent({
    storeConfig,
    payload,
    scheduledEventId = null,
    purchaseId = null,
    ruleId = null,
    isTest = false,
    allowWhenDisabled = false
}) {
    const shop = storeConfig?.shop || 'default';
    const endpoint = (storeConfig?.datacxEndpoint || DEFAULT_DATACX_ENDPOINT).trim();
    const authHeader = normalizeAuthHeader(storeConfig?.datacxAuthHeader);

    if (!allowWhenDisabled && !storeConfig?.datacxEnabled) {
        const log = await insertDatacxLog({
            shop,
            scheduledEventId,
            purchaseId,
            ruleId,
            eventName: payload.event,
            endpoint,
            messageId: payload.messageId,
            isTest,
            requestPayload: payload,
            httpStatus: 0,
            responseBody: '',
            success: false,
            errorMessage: 'DataCX integration is disabled for this store in App Settings.'
        });
        return { success: false, skippedDisabled: true, error: log.errorMessage, log };
    }

    if (!authHeader) {
        const log = await insertDatacxLog({
            shop,
            scheduledEventId,
            purchaseId,
            ruleId,
            eventName: payload.event,
            endpoint,
            messageId: payload.messageId,
            isTest,
            requestPayload: payload,
            httpStatus: 0,
            responseBody: '',
            success: false,
            errorMessage: 'DataCX Authorization header / write key is not configured for this store.'
        });
        return { success: false, error: log.errorMessage, log };
    }

    try {
        const response = await axios.post(endpoint, payload, {
            headers: {
                accept: 'application/json',
                'content-type': 'application/json;charset=UTF-8',
                anonymousid: payload.anonymousId,
                authorization: authHeader,
                sentat: payload.sentAt
            },
            timeout: 12000,
            validateStatus: () => true
        });

        const bodyText = typeof response.data === 'string'
            ? response.data
            : JSON.stringify(response.data ?? '');
        const ok = response.status >= 200 && response.status < 300;

        const log = await insertDatacxLog({
            shop,
            scheduledEventId,
            purchaseId,
            ruleId,
            eventName: payload.event,
            endpoint,
            messageId: payload.messageId,
            isTest,
            requestPayload: payload,
            httpStatus: response.status,
            responseBody: bodyText,
            success: ok,
            errorMessage: ok ? null : `DataCX returned HTTP ${response.status}: ${bodyText.slice(0, 300)}`
        });

        return { success: ok, httpStatus: response.status, responseBody: bodyText, error: log.errorMessage, log };
    } catch (err) {
        const log = await insertDatacxLog({
            shop,
            scheduledEventId,
            purchaseId,
            ruleId,
            eventName: payload.event,
            endpoint,
            messageId: payload.messageId,
            isTest,
            requestPayload: payload,
            httpStatus: err.response?.status || 0,
            responseBody: err.response?.data ? JSON.stringify(err.response.data) : '',
            success: false,
            errorMessage: err.message
        });
        return { success: false, error: err.message, log };
    }
}

/**
 * Safely retries a failed delivery log entry with an updated sentAt timestamp.
 */
async function retryDatacxDeliveryLog(storeConfig, logId) {
    const existing = await getDatacxLog(logId, storeConfig.shop);
    if (!existing) {
        const err = new Error('Delivery log entry not found for this store.');
        err.statusCode = 404;
        throw err;
    }
    if (!existing.requestPayload) {
        const err = new Error('Original request payload is unavailable for retry.');
        err.statusCode = 400;
        throw err;
    }
    const retryPayload = {
        ...existing.requestPayload,
        sentAt: new Date().toISOString()
    };
    return sendDatacxEvent({
        storeConfig,
        payload: retryPayload,
        scheduledEventId: existing.scheduledEventId,
        purchaseId: existing.purchaseId,
        ruleId: existing.ruleId,
        isTest: existing.isTest,
        allowWhenDisabled: existing.isTest
    });
}

module.exports = {
    DEFAULT_DATACX_ENDPOINT,
    AVAILABLE_DYNAMIC_FIELDS,
    normalizeAuthHeader,
    buildContextValues,
    buildDatacxTrackPayload,
    sendDatacxEvent,
    retryDatacxDeliveryLog
};
