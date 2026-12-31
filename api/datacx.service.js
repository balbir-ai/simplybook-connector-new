const axios = require('axios');
const crypto = require('crypto');
const { insertDatacxLog, getDatacxLog } = require('./packages.db');
const {
    formatPackageDuration,
    resolveStorefrontOrigin,
    buildDynamicBookingUrls
} = require('./simplybook-packages.service');

const DEFAULT_DATACX_ENDPOINT = 'https://cdp.d8a.cx/v1/track';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Available dynamic fields selectable in the Admin UI property mapper
 * or interpolated with {{field_name}} syntax.
 */
const AVAILABLE_DYNAMIC_FIELDS = [
    // Customer
    { key: 'customer_name', label: 'Customer Name' },
    { key: 'customer_email', label: 'Customer Email' },
    { key: 'customer_phone', label: 'Customer Phone' },
    { key: 'client_id', label: 'SimplyBook Client ID' },
    { key: 'shopify_customer_id', label: 'Shopify Customer ID' },
    // Package
    { key: 'package_id', label: 'Package ID' },
    { key: 'package_instance_id', label: 'Package Instance ID' },
    { key: 'package_purchase_id', label: 'Connector Purchase ID' },
    { key: 'package_name', label: 'Package Name' },
    { key: 'package_duration', label: 'Package Duration' },
    { key: 'package_status', label: 'Package Status' },
    { key: 'package_validity_status', label: 'Package Validity Status' },
    { key: 'purchase_date', label: 'Purchase Date' },
    { key: 'start_date', label: 'Start Date' },
    { key: 'expiry_date', label: 'Expiry Date' },
    { key: 'remaining_validity_days', label: 'Remaining Validity (Days)' },
    // Services & Credits
    { key: 'included_services', label: 'Included Services (Array)' },
    { key: 'service_ids', label: 'Included Service IDs (Array)' },
    { key: 'service_names', label: 'Included Service Names (Array)' },
    { key: 'service_durations', label: 'Service Durations Map (Minutes)' },
    { key: 'service_quantities', label: 'Service Quantities Map' },
    { key: 'service_remaining_credits', label: 'Service Remaining Credits Map' },
    { key: 'total_credits', label: 'Total Credits' },
    { key: 'used_credits', label: 'Used Credits' },
    { key: 'remaining_credits', label: 'Remaining Credits' },
    { key: 'service_booking_urls', label: 'All Dynamic Service Booking URLs (Map)' },
    { key: 'booking_url', label: 'Target / Primary Service Booking URL' },
    { key: 'initial_consultation_booking_url', label: 'Initial Consultation Booking URL' },
    { key: 'followup_consultation_booking_url', label: 'Follow-Up Consultation Booking URL' },
    { key: 'initial_consultation_remaining_credits', label: 'Initial Consultation Remaining Credits' },
    { key: 'followup_consultation_remaining_credits', label: 'Follow-Up Consultation Remaining Credits' },
    // Appointments
    { key: 'appointment_id', label: 'Appointment Booking ID' },
    { key: 'appointment_code', label: 'Appointment Booking Code' },
    { key: 'appointment_service', label: 'Appointment Service Name' },
    { key: 'appointment_service_id', label: 'Appointment Service ID' },
    { key: 'appointment_provider', label: 'Appointment Provider Name' },
    { key: 'appointment_duration', label: 'Appointment Duration (Minutes)' },
    { key: 'appointment_date', label: 'Appointment Date' },
    { key: 'appointment_time', label: 'Appointment Time' },
    { key: 'appointment_timezone', label: 'Appointment Timezone' },
    { key: 'appointment_status', label: 'Appointment Status' },
    { key: 'upcoming_appointments', label: 'Upcoming Appointments (Array)' },
    { key: 'appointment_history', label: 'Appointment History (Array)' },
    { key: 'appointments_booked_count', label: 'Booked Appointments Count' },
    { key: 'appointments_completed_count', label: 'Completed Appointments Count' },
    // Payment & Coupon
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
    // Program & Event
    { key: 'program_day', label: 'Current Program Day' },
    { key: 'configured_notification_days', label: 'Configured Notification Days' },
    { key: 'scheduled_date', label: 'Scheduled Date' },
    { key: 'event_timestamp', label: 'Actual Event Execution Timestamp (ISO)' },
    { key: 'trigger_reference', label: 'Trigger Reference' },
    { key: 'rule_scope', label: 'Rule Scope (package / consultation)' },
    { key: 'responsible_team', label: 'Responsible Team' },
    { key: 'storefront_domain', label: 'Customer-Facing Storefront Domain' },
    { key: 'shop', label: 'Shopify Store Domain' }
];

function normalizeAuthHeader(rawAuth) {
    const val = String(rawAuth || '').trim();
    if (!val) return '';
    if (/^(basic|bearer)\s+/i.test(val)) return val;
    const encoded = Buffer.from(`${val}:`, 'utf8').toString('base64');
    return `Basic ${encoded}`;
}

function getTodayIsoInTz(timezone) {
    const now = new Date();
    if (timezone) {
        try {
            const f = new Intl.DateTimeFormat('en-CA', {
                timeZone: timezone,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).format(now);
            if (ISO_DATE_RE.test(f)) return f;
        } catch {}
    }
    return now.toISOString().slice(0, 10);
}

function diffDaysIso(fromIso, toIso) {
    if (!ISO_DATE_RE.test(String(fromIso || '')) || !ISO_DATE_RE.test(String(toIso || ''))) return null;
    const a = Date.parse(`${fromIso}T00:00:00Z`);
    const b = Date.parse(`${toIso}T00:00:00Z`);
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return Math.round((b - a) / (24 * 60 * 60 * 1000));
}

function computeValidityInfo(purchase, todayIso) {
    const status = String(purchase?.status || 'active').toLowerCase();
    const startDate = purchase?.startDate || '';
    const expiryDate = purchase?.expiryDate || '';

    const rawRemaining = expiryDate ? diffDaysIso(todayIso, expiryDate) : null;
    const remainingValidityDays = rawRemaining !== null ? Math.max(0, rawRemaining) : null;

    let validityStatus = status;
    if (status === 'cancelled' || status === 'refunded' || status === 'pending_payment') {
        validityStatus = status;
    } else if (expiryDate && todayIso > expiryDate) {
        validityStatus = 'expired';
    } else if (startDate && todayIso < startDate) {
        validityStatus = 'upcoming';
    } else {
        validityStatus = 'active';
    }

    return { remainingValidityDays, validityStatus };
}

function formatAppointmentRecord(r, timezone, durationMap = {}) {
    if (!r) return null;
    const sid = r.serviceId ? String(r.serviceId) : null;
    const dur = r.serviceDuration ?? (sid && durationMap[sid] ? durationMap[sid] : null);
    return {
        appointment_id: r.simplybookBookingId || r.bookingId || r.id || null,
        appointment_code: r.simplybookBookingCode || r.bookingCode || null,
        service_id: sid,
        service_name: r.serviceName || null,
        provider_id: r.providerId ? String(r.providerId) : null,
        provider_name: r.providerName || null,
        duration: dur !== null && dur !== undefined ? Number(dur) : null,
        date: r.appointmentDate || r.date || null,
        time: r.appointmentTime || r.time || null,
        timezone: timezone || 'UTC',
        status: r.status || 'confirmed'
    };
}

function buildContextValues({
    storeConfig,
    purchase,
    credits = [],
    creditsSource = 'simplybook_native',
    redemption = null,
    redemptions = [],
    rule = null,
    programDay = null,
    scheduledDate = null,
    timestamp = new Date().toISOString()
}) {
    const tz = purchase?.storeTimezone || 'UTC';
    const todayIso = getTodayIsoInTz(tz);
    const { remainingValidityDays, validityStatus } = computeValidityInfo(purchase, todayIso);

    const totalCredits = credits.reduce((s, c) => s + Number(c.totalQty || 0), 0);
    const usedCredits = credits.reduce((s, c) => s + Number(c.usedQty || 0), 0);
    const remainingCredits = Math.max(0, totalCredits - usedCredits);

    const includeUrls = rule ? rule.includeBookingUrls !== false : true;
    const urls = includeUrls
        ? buildDynamicBookingUrls(storeConfig, purchase, credits)
        : { storefrontOrigin: resolveStorefrontOrigin(storeConfig, purchase?.shop), byServiceId: {}, list: [], primaryUrl: '', initialUrl: '', followupUrl: '' };

    const snapshotServices = Array.isArray(purchase?.packageSnapshot?._includedServices)
        ? purchase.packageSnapshot._includedServices
        : [];
    const durationBySvcId = {};
    for (const s of snapshotServices) {
        if (s?.serviceId && s?.duration) {
            durationBySvcId[String(s.serviceId)] = Number(s.duration);
        }
    }

    const targetServiceId = rule?.serviceId
        ? String(rule.serviceId)
        : (redemption?.serviceId ? String(redemption.serviceId) : null);
    const primaryBookingUrl = (targetServiceId && urls.byServiceId[targetServiceId]) || urls.primaryUrl || '';

    const includedServices = credits.map((c) => {
        const sid = String(c.serviceId);
        const dur = c.serviceDuration ?? durationBySvcId[sid] ?? null;
        return {
            service_id: sid,
            service_name: c.serviceName,
            service_duration: dur !== null ? Number(dur) : null,
            total_credits: c.totalQty,
            used_credits: c.usedQty,
            remaining_credits: c.remainingQty,
            ...(includeUrls && urls.byServiceId[sid] ? { booking_url: urls.byServiceId[sid] } : {})
        };
    });

    const serviceIds = includedServices.map((s) => s.service_id);
    const serviceNames = includedServices.map((s) => s.service_name);
    const serviceDurations = Object.fromEntries(includedServices.map((s) => [s.service_id, s.service_duration]));
    const serviceQuantities = Object.fromEntries(includedServices.map((s) => [s.service_id, s.total_credits]));
    const serviceRemainingCredits = Object.fromEntries(includedServices.map((s) => [s.service_id, s.remaining_credits]));

    const initialCredit = includedServices.find((s) => !/follow/i.test(s.service_name)) || includedServices[0] || null;
    const followupCredit = includedServices.find((s) => /follow/i.test(s.service_name)) || (includedServices.length > 1 ? includedServices[1] : null);

    // Build flat numbered URL properties (service_1_booking_url, service_2_booking_url, ...) for any future services
    const indexedUrlProps = {};
    includedServices.forEach((s, i) => {
        if (s.booking_url) {
            indexedUrlProps[`service_${i + 1}_booking_url`] = s.booking_url;
        }
    });

    // Live appointment history & upcoming appointments (never fabricated)
    const allRedemptions = Array.isArray(redemptions) && redemptions.length
        ? redemptions
        : (redemption ? [redemption] : []);
    const history = allRedemptions.map((r) => formatAppointmentRecord(r, tz, durationBySvcId)).filter(Boolean);
    const upcoming = history.filter((a) => a.status === 'confirmed' && a.date && a.date >= todayIso);
    const completedCount = history.filter((a) => a.status === 'completed').length;
    const bookedCount = history.filter((a) => a.status === 'confirmed' || a.status === 'completed').length;

    const focusAppt = redemption
        ? formatAppointmentRecord(redemption, tz, durationBySvcId)
        : (upcoming[0] || history[0] || null);

    const durationLabel = formatPackageDuration(purchase.packageDuration, purchase.packageDurationType) || '';
    const computedProgramDay = programDay !== null && programDay !== undefined
        ? Number(programDay)
        : (purchase.startDate ? diffDaysIso(purchase.startDate, todayIso) : null);

    return {
        // Customer
        customer_name: purchase.customerName || '',
        customer_email: purchase.customerEmail || '',
        customer_phone: purchase.customerPhone || '',
        client_id: purchase.simplybookClientId || '',
        shopify_customer_id: purchase.shopifyCustomerId || '',

        // Package
        package_id: String(purchase.packageId || ''),
        package_instance_id: purchase.simplybookInstanceId || '',
        simplybook_invoice_id: purchase.simplybookInvoiceId || '',
        package_purchase_id: purchase.id,
        package_name: purchase.packageName || '',
        package_duration: durationLabel,
        package_status: purchase.status || 'active',
        package_validity_status: validityStatus,
        purchase_date: purchase.purchaseDate || '',
        start_date: purchase.startDate || '',
        expiry_date: purchase.expiryDate || '',
        remaining_validity_days: remainingValidityDays,

        // Services & Credits (Native SimplyBook Source of Truth)
        included_services: includedServices,
        service_ids: serviceIds,
        service_names: serviceNames,
        service_durations: serviceDurations,
        service_quantities: serviceQuantities,
        service_remaining_credits: serviceRemainingCredits,
        total_credits: totalCredits,
        used_credits: usedCredits,
        remaining_credits: remainingCredits,
        credits_source: creditsSource || 'simplybook_native',
        service_booking_urls: includeUrls ? urls.byServiceId : {},
        booking_url: includeUrls ? primaryBookingUrl : '',
        initial_consultation_booking_url: includeUrls ? (initialCredit?.booking_url || '') : '',
        followup_consultation_booking_url: includeUrls ? (followupCredit?.booking_url || '') : '',
        initial_consultation_remaining_credits: initialCredit ? initialCredit.remaining_credits : 0,
        followup_consultation_remaining_credits: followupCredit ? followupCredit.remaining_credits : 0,
        ...indexedUrlProps,

        // Appointments (live state — never conflated with scheduled notification days)
        appointment_id: focusAppt?.appointment_id || null,
        appointment_code: focusAppt?.appointment_code || null,
        appointment_service: focusAppt?.service_name || null,
        appointment_service_id: focusAppt?.service_id || null,
        appointment_provider: focusAppt?.provider_name || null,
        appointment_duration: focusAppt?.duration ?? null,
        appointment_date: focusAppt?.date || null,
        appointment_time: focusAppt?.time || null,
        appointment_timezone: focusAppt ? tz : tz,
        appointment_status: focusAppt?.status || null,
        upcoming_appointments: upcoming,
        appointment_history: history,
        appointments_booked_count: bookedCount,
        appointments_completed_count: completedCount,

        // Payment & Coupon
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

        // Program & Event
        program_day: computedProgramDay,
        configured_notification_days: Array.isArray(rule?.dayOffsets) ? rule.dayOffsets : [],
        scheduled_date: scheduledDate || todayIso,
        event_timestamp: timestamp,
        trigger_reference: rule?.triggerReference || '',
        rule_scope: rule?.ruleScope || 'package',
        responsible_team: rule?.responsibleTeam || '',
        storefront_domain: urls.storefrontOrigin || '',
        shop: storeConfig?.shop || purchase.shop || ''
    };
}

function resolveMappedValue(mapping, ctx) {
    if (mapping.mode === 'static') {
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
 * Builds the exact DataCX /v1/track payload (preserving the verified working format).
 */
function buildDatacxTrackPayload({
    eventName,
    storeConfig,
    purchase,
    credits = [],
    creditsSource = 'simplybook_native',
    redemption = null,
    redemptions = [],
    rule = null,
    programDay = null,
    scheduledDate = null,
    configuredRules = null,
    programSchedule = null,
    isTest = false,
    messageId = null
}) {
    const now = new Date().toISOString();
    const ctx = buildContextValues({
        storeConfig,
        purchase,
        credits,
        creditsSource,
        redemption,
        redemptions,
        rule,
        programDay,
        scheduledDate,
        timestamp: now
    });

    let properties = {
        ...ctx,
        automation_managed_by: 'brevo'
    };
    if (Array.isArray(configuredRules)) {
        properties.configured_automation_rules = configuredRules;
    }
    if (Array.isArray(programSchedule)) {
        properties.program_schedule = programSchedule;
    }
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
                client_id: ctx.client_id,
                shopify_customer_id: ctx.shopify_customer_id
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
 * Builds a DataCX /v1/track payload for standalone consultation lifecycle events
 * (booking_confirmed, booking_rescheduled, booking_cancelled, booking_completed).
 */
function buildConsultationDatacxPayload({
    eventName,
    storeConfig,
    booking = {},
    rule = null,
    isTest = false,
    messageId = null
}) {
    const now = new Date().toISOString();
    const tz = booking.timezone || booking.storeTimezone || storeConfig?.storeTimezone || 'UTC';
    const shop = storeConfig?.shop || booking.shop || '';
    const storefrontOrigin = resolveStorefrontOrigin(storeConfig, shop);
    const bookingPagePath = (storeConfig?.bookingPagePath || '/pages/booking-appointment').trim();
    const svcIdStr = booking.serviceId ? String(booking.serviceId) : '';
    const consultationBookingUrl = booking.bookingUrl || (storefrontOrigin
        ? `${storefrontOrigin}${bookingPagePath.startsWith('/') ? bookingPagePath : `/${bookingPagePath}`}${svcIdStr ? `?service_id=${encodeURIComponent(svcIdStr)}` : ''}`
        : '');

    const ctx = {
        customer_name: booking.customerName || '',
        customer_email: String(booking.customerEmail || '').trim().toLowerCase(),
        customer_phone: booking.customerPhone || '',
        client_id: booking.clientId ? String(booking.clientId) : '',
        shopify_customer_id: booking.shopifyCustomerId ? String(booking.shopifyCustomerId) : '',

        simplybook_invoice_id: booking.invoiceId ? String(booking.invoiceId) : '',
        appointment_id: booking.bookingId ? String(booking.bookingId) : null,
        appointment_code: booking.bookingCode ? String(booking.bookingCode) : null,
        appointment_service: booking.serviceName || null,
        appointment_service_id: svcIdStr || null,
        appointment_provider: booking.providerName || null,
        appointment_provider_id: booking.providerId ? String(booking.providerId) : null,
        appointment_duration: booking.serviceDuration ? Number(booking.serviceDuration) : null,
        appointment_date: booking.date || booking.appointmentDate || null,
        appointment_time: booking.time || booking.appointmentTime || null,
        appointment_timezone: tz,
        appointment_status: booking.status || 'confirmed',
        booking_url: consultationBookingUrl,

        original_price: Number(booking.originalPrice ?? 0),
        tax: Number(booking.taxAmount ?? 0),
        discount_amount: Number(booking.discountAmount ?? 0),
        final_amount: Number(booking.finalAmount ?? 0),
        paid_amount: Number(booking.paidAmount ?? 0),
        currency: booking.currency || storeConfig?.currency || 'USD',
        coupon_applied: Boolean(booking.couponApplied || booking.couponCode),
        coupon_code: booking.couponCode || '',
        coupon_title: booking.couponTitle || '',
        discount_type: booking.discountType || '',
        discount_value: Number(booking.discountValue ?? 0),
        payment_method: booking.paymentMethod || '',
        payment_status: booking.paymentStatus || '',
        transaction_id: booking.transactionId || '',

        trigger_reference: rule?.triggerReference || eventName,
        rule_scope: 'consultation',
        responsible_team: rule?.responsibleTeam || '',
        automation_managed_by: 'brevo',
        event_timestamp: now,
        storefront_domain: storefrontOrigin,
        shop
    };

    let properties = { ...ctx };
    if (rule && Array.isArray(rule.propertyMappings) && rule.propertyMappings.length > 0) {
        for (const m of rule.propertyMappings) {
            if (!m || !m.key) continue;
            properties[m.key] = resolveMappedValue(m, ctx);
        }
    }
    if (isTest) properties.is_test_event = true;

    const userId = ctx.customer_email || ctx.customer_phone || ctx.client_id || null;
    const anonSeed = `${shop}:${ctx.customer_email || ctx.appointment_id || 'consult'}`;
    const anonymousId = `sb-con-${crypto.createHash('sha256').update(anonSeed).digest('hex').slice(0, 24)}`;
    const msgId = messageId || (typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sb-dcx-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);

    return {
        event: String(eventName || rule?.eventName || 'consultation_event').trim(),
        type: 'track',
        channel: 'server',
        properties,
        context: {
            traits: {
                name: ctx.customer_name,
                email: ctx.customer_email,
                phone: ctx.customer_phone,
                client_id: ctx.client_id,
                shopify_customer_id: ctx.shopify_customer_id
            },
            timezone: tz,
            source: 'simplybook_connector_backend',
            shop
        },
        originalTimestamp: now,
        messageId: msgId,
        userId,
        anonymousId,
        integrations: { All: true },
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
    const liveEnabled = Boolean(storeConfig?.datacxEnabled);
    const safeTestMode = !liveEnabled && Boolean(storeConfig?.datacxTestMode);
    const effectiveIsTest = Boolean(isTest || safeTestMode);

    const outgoingPayload = {
        ...payload,
        properties: {
            ...(payload.properties || {}),
            environment: effectiveIsTest ? 'test' : 'production',
            ...(effectiveIsTest ? { is_test_event: true } : {})
        }
    };

    if (!allowWhenDisabled && !liveEnabled && !safeTestMode) {
        const log = await insertDatacxLog({
            shop,
            scheduledEventId,
            purchaseId,
            ruleId,
            eventName: outgoingPayload.event,
            endpoint,
            messageId: outgoingPayload.messageId,
            isTest: effectiveIsTest,
            requestPayload: outgoingPayload,
            httpStatus: 0,
            responseBody: '',
            success: false,
            errorMessage: 'DataCX delivery is disabled (Production OFF & Safe Test Mode OFF in App Settings).'
        });
        return { success: false, skippedDisabled: true, error: log.errorMessage, log };
    }

    if (!authHeader) {
        const log = await insertDatacxLog({
            shop,
            scheduledEventId,
            purchaseId,
            ruleId,
            eventName: outgoingPayload.event,
            endpoint,
            messageId: outgoingPayload.messageId,
            isTest: effectiveIsTest,
            requestPayload: outgoingPayload,
            httpStatus: 0,
            responseBody: '',
            success: false,
            errorMessage: 'DataCX Authorization header / write key is not configured for this store.'
        });
        return { success: false, error: log.errorMessage, log };
    }

    try {
        const response = await axios.post(endpoint, outgoingPayload, {
            headers: {
                accept: 'application/json',
                'content-type': 'application/json;charset=UTF-8',
                anonymousid: outgoingPayload.anonymousId,
                authorization: authHeader,
                sentat: outgoingPayload.sentAt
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
            eventName: outgoingPayload.event,
            endpoint,
            messageId: outgoingPayload.messageId,
            isTest: effectiveIsTest,
            requestPayload: outgoingPayload,
            httpStatus: response.status,
            responseBody: bodyText,
            success: ok,
            errorMessage: ok ? null : `DataCX returned HTTP ${response.status}: ${bodyText.slice(0, 300)}`
        });

        return { success: ok, isTest: effectiveIsTest, httpStatus: response.status, responseBody: bodyText, error: log.errorMessage, log };
    } catch (err) {
        const log = await insertDatacxLog({
            shop,
            scheduledEventId,
            purchaseId,
            ruleId,
            eventName: outgoingPayload.event,
            endpoint,
            messageId: outgoingPayload.messageId,
            isTest: effectiveIsTest,
            requestPayload: outgoingPayload,
            httpStatus: err.response?.status || 0,
            responseBody: err.response?.data ? JSON.stringify(err.response.data) : '',
            success: false,
            errorMessage: err.message
        });
        return { success: false, isTest: effectiveIsTest, error: err.message, log };
    }
}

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

/**
 * Builds a DataCX configuration-sync payload (`package_automation_config_synced`)
 * passing editable event names, configurable days, package-specific rules, and custom
 * property definitions to DataCX so Brevo always stays synchronized with dashboard changes.
 */
function buildAutomationConfigPayload({
    storeConfig,
    rules = [],
    packages = [],
    services = [],
    reason = 'manual_sync',
    isTest = false,
    messageId = null
}) {
    const now = new Date().toISOString();
    const shop = storeConfig?.shop || 'default';
    const storefrontOrigin = resolveStorefrontOrigin(storeConfig, shop);
    const bookingPagePath = (storeConfig?.bookingPagePath || '/pages/booking-appointment').trim();

    const pkgById = Object.fromEntries((packages || []).map((p) => [String(p.id), p]));
    const svcById = Object.fromEntries((services || []).map((s) => [String(s.id), s]));

    const normalizedRules = (rules || []).map((r) => ({
        rule_id: r.id,
        name: r.name,
        event_name: r.eventName,
        rule_scope: r.ruleScope || 'package',
        enabled: Boolean(r.enabled),
        package_id: r.packageId ? String(r.packageId) : null,
        package_name: r.packageId ? (pkgById[String(r.packageId)]?.name || null) : 'All Packages',
        service_id: r.serviceId ? String(r.serviceId) : null,
        service_name: r.serviceId ? (svcById[String(r.serviceId)]?.name || null) : null,
        trigger_reference: r.triggerReference || 'package_start_date',
        configured_days: Array.isArray(r.dayOffsets) ? r.dayOffsets : [],
        range_end_day: r.rangeEndDay ?? null,
        range_mode: r.rangeMode || 'start_day',
        send_hour: r.sendHour ?? 9,
        responsible_team: r.responsibleTeam || '',
        description: r.description || '',
        include_booking_urls: r.includeBookingUrls !== false,
        custom_properties: Array.isArray(r.propertyMappings) ? r.propertyMappings : []
    }));

    const anonSeed = `${shop}:config_sync`;
    const anonymousId = `sb-cfg-${crypto.createHash('sha256').update(anonSeed).digest('hex').slice(0, 24)}`;
    const msgId = messageId || (typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sb-dcx-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);

    return {
        event: 'package_automation_config_synced',
        type: 'track',
        channel: 'server',
        properties: {
            shop,
            storefront_domain: storefrontOrigin,
            booking_page_path: bookingPagePath,
            automation_managed_by: 'brevo',
            day_wise_timers_enabled: false,
            sync_reason: reason,
            synced_at: now,
            total_rules: normalizedRules.length,
            enabled_rules: normalizedRules.filter((r) => r.enabled).length,
            package_rules: normalizedRules.filter((r) => r.rule_scope === 'package'),
            consultation_rules: normalizedRules.filter((r) => r.rule_scope === 'consultation'),
            packages: (packages || []).map((p) => ({
                package_id: String(p.id),
                package_name: p.name,
                duration: p.duration,
                duration_type: p.durationType,
                price: p._price,
                currency: p._currency,
                included_services: (p._includedServices || []).map((s) => ({
                    service_id: String(s.serviceId),
                    service_name: s.name,
                    service_duration: s.duration ?? null,
                    qty: s.qty
                }))
            })),
            ...(isTest ? { is_test_event: true } : {})
        },
        context: {
            source: 'simplybook_connector_backend',
            shop
        },
        originalTimestamp: now,
        messageId: msgId,
        userId: `store:${shop}`,
        anonymousId,
        integrations: { All: true },
        sentAt: now
    };
}

module.exports = {
    DEFAULT_DATACX_ENDPOINT,
    AVAILABLE_DYNAMIC_FIELDS,
    normalizeAuthHeader,
    buildContextValues,
    buildDatacxTrackPayload,
    buildConsultationDatacxPayload,
    buildAutomationConfigPayload,
    sendDatacxEvent,
    retryDatacxDeliveryLog
};
