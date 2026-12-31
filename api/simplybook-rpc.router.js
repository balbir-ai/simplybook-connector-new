const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const {
    normalizeShop,
    getStoreSettings,
    hasProcessedPayment,
    markPaymentProcessed,
    claimPaymentConfirmation,
    releasePaymentConfirmation,
    claimBookingAttempt,
    updateBookingAttempt,
    releaseBookingAttempt,
    releaseBookingAttemptByBookingId
} = require('./db');
const { PUBLIC_BASE_URL } = require('./shopify');
const { signToken, verifyToken } = require('./crypto');
const {
    activatePaidPackagePurchase,
    cancelPendingPackagePurchase,
    confirmConnectorConsultationInvoice,
    cancelConnectorConsultationInvoice
} = require('./packages.router');
const { emitConsultationLifecycleEvent } = require('./scheduler.service');
const { resolveAndValidateCoupon } = require('./coupons.service');
const {
    isClientLoginRequired,
    loginSimplyBookClient,
    registerSimplyBookClient,
    remindSimplyBookClientPassword,
    issueClientSession,
    readClientSession,
    clearClientSessionCookie,
    buildSimplyBookAuthorizedClientData,
    isClientAuthRequiredRpcError,
    getSimplyBookPublicV2Token
} = require('./client-auth.service');
const { fetchSimplyBookPublicPaymentProcessors } = require('./simplybook-packages.service');
const {
    findOrCreateShopifyCustomer,
    buildShopifyMultipassUrl
} = require('./shopify-customer.service');
const {
    createStripeCheckoutSession,
    retrieveStripeCheckoutSession,
    constructStripeWebhookEvent,
    createPayPalOrder,
    capturePayPalOrder,
    getPayPalOrder,
    verifyPayPalWebhook,
    getPaymentProvidersStatus
} = require('./payments');

const router = express.Router();
const paymentCallbacksRouter = express.Router();
const SIMPLYBOOK_URL = 'https://user-api.simplybook.me';

const ONLINE_KEYWORD_RE = /\b(online|zoom|video|virtual|telehealth|telemedicine|remote|webinar)\b/i;
const IN_PERSON_KEYWORD_RE = /\b(in[- ]?person|face[- ]?to[- ]?face|clinic|onsite|on[- ]?site|visit)\b/i;
const PACKAGE_KEYWORD_RE = /\b(package|packages|bundle|bundles|paket|pakete|multi[- ]?session)\b/i;
const COUNTRY_FIELD_TITLE_RE = /\b(country|land|nation|staat)\b/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_PRICE_RE = /^\d+(?:\.\d+)?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

const throwIfRpcError = (data, label) => {
    if (data && data.error) {
        const err = new Error(`${label}: ${data.error.message}`);
        err.rpcCode = data.error.code;
        throw err;
    }
    return data ? data.result : undefined;
};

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

function isFlagDisabled(val) {
    return val === false || val === 0 || val === '0' || val === 'false';
}

function isItemPublicAndActive(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.is_deleted === true || item.is_deleted === 1 || item.is_deleted === '1' || item.is_deleted === 'true') return false;
    if (isFlagDisabled(item.is_active)) return false;
    if (isFlagDisabled(item.is_public)) return false;
    if (isFlagDisabled(item.is_visible)) return false;
    return true;
}

function buildSimplyBookImageUrl(_companyLogin, picturePath) {
    if (!picturePath || typeof picturePath !== 'string') return null;
    const trimmed = picturePath.trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return `${SIMPLYBOOK_URL}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`;
}

function normalizeCategoriesList(rawCategories, companyLogin) {
    if (!rawCategories) return [];
    const arr = Array.isArray(rawCategories) ? rawCategories : Object.values(rawCategories);
    return arr
        .filter((cat) => cat && cat.id !== undefined && cat.id !== null && !isFlagDisabled(cat.is_public))
        .map((cat) => ({
            id: String(cat.id),
            name: String(cat.name || '').trim(),
            description: cat.description || '',
            position: Number(cat.position ?? 0),
            is_public: cat.is_public,
            imageUrl: buildSimplyBookImageUrl(companyLogin, cat.picture_path || '')
        }))
        .sort((a, b) => a.position - b.position);
}

function detectSessionType(svc, matchedCategories = [], matchedLocation = null) {
    const onlineFlag = svc?.online_meeting_is_enabled;
    if (onlineFlag === true || onlineFlag === 1 || onlineFlag === '1' || onlineFlag === 'true') {
        return 'online';
    }

    const catText = matchedCategories.map((c) => c.name || '').join(' ');
    const locName = matchedLocation?.name || '';
    const title = String(svc?.name || '');

    if (ONLINE_KEYWORD_RE.test(locName) || ONLINE_KEYWORD_RE.test(catText)) {
        return 'online';
    }
    if (ONLINE_KEYWORD_RE.test(title) && !IN_PERSON_KEYWORD_RE.test(title)) {
        return 'online';
    }
    if (matchedLocation?.address || IN_PERSON_KEYWORD_RE.test(title) || IN_PERSON_KEYWORD_RE.test(catText)) {
        return 'in_person';
    }
    return 'in_person';
}

function detectIsPackage(svc, matchedCategories = []) {
    if (svc?._itemType === 'package') return true;
    const catText = matchedCategories.map((c) => c.name || '').join(' ');
    const title = String(svc?.name || '');
    return PACKAGE_KEYWORD_RE.test(catText) || PACKAGE_KEYWORD_RE.test(title);
}

/**
 * Parses authoritative price strictly from SimplyBook service/package fields.
 * Missing or malformed prices are NEVER treated as free (price: null, hasValidPrice: false, isFree: false).
 * Only an explicit numeric 0 (e.g. 0, "0", "0.0000") is treated as genuinely free.
 */
function getAuthoritativeServicePricing(svc, storeConfig) {
    const candidates = [svc?.price_with_tax, svc?.price, svc?.price_without_tax];
    let numericPrice = null;

    for (const candidate of candidates) {
        if (candidate === null || candidate === undefined) continue;
        if (typeof candidate === 'number') {
            if (Number.isFinite(candidate) && candidate >= 0) {
                numericPrice = candidate;
                break;
            }
            continue;
        }
        const rawStr = String(candidate).trim();
        if (!rawStr) continue;
        if (!STRICT_PRICE_RE.test(rawStr)) continue;
        const parsed = Number(rawStr);
        if (Number.isFinite(parsed) && parsed >= 0) {
            numericPrice = parsed;
            break;
        }
    }

    const currency = String(svc?.currency || storeConfig?.currency || 'EUR').trim().toUpperCase();
    const hasValidPrice = numericPrice !== null;

    return {
        price: hasValidPrice ? Number(numericPrice.toFixed(2)) : null,
        currency,
        hasValidPrice,
        isFree: hasValidPrice && numericPrice === 0
    };
}

function parseAdditionalFields(raw) {
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw);
        } catch (e) {
            console.error('Failed to parse additionalFields:', e);
            return {};
        }
    }
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

function isIntakeFieldRequired(field) {
    if (!field || typeof field !== 'object') return false;
    const type = String(field.type || 'text').toLowerCase();
    if (type === 'static') return false;

    // SimplyBook JSON-RPC returns is_null: "1" / 1 / true for OPTIONAL fields,
    // and is_null: null / "" / "0" / 0 / false for REQUIRED fields.
    if (Object.prototype.hasOwnProperty.call(field, 'is_null')) {
        const v = field.is_null;
        const isOptional = v === '1' || v === 1 || v === true || String(v).toLowerCase() === 'true';
        return !isOptional;
    }

    if (field.is_required === true || field.is_required === 1 || field.is_required === '1') return true;
    if (field.mandatory === true || field.mandatory === 1 || field.mandatory === '1') return true;
    if (field.required === true || field.required === 1 || field.required === '1') return true;
    if (Object.prototype.hasOwnProperty.call(field, 'optional')) {
        return isFlagDisabled(field.optional);
    }
    return false;
}

function parseAllowedFieldOptions(rawValues) {
    if (!rawValues) return [];
    if (typeof rawValues === 'string') {
        return rawValues.split(',').map((v) => v.trim()).filter(Boolean);
    }
    if (Array.isArray(rawValues)) {
        return rawValues
            .map((v) => (typeof v === 'object' && v !== null ? String(v.value ?? v.label ?? v.name ?? '') : String(v)))
            .map((v) => v.trim())
            .filter(Boolean);
    }
    if (typeof rawValues === 'object') {
        return Object.values(rawValues)
            .map((v) => (typeof v === 'object' && v !== null ? String(v.value ?? v.label ?? v.name ?? '') : String(v)))
            .map((v) => v.trim())
            .filter(Boolean);
    }
    return [];
}

/**
 * Dynamically maps intake form fields & legacy country field ONLY when the service defines them.
 * Never fabricates a default value for blank required fields so validation remains strict.
 */
function resolveDynamicAdditionalFields(rawFields, intakeFields = [], storeCountryFieldHash = '', couponCode = '') {
    const parsed = parseAdditionalFields(rawFields);
    const { '76': legacyCountry, ...restFields } = parsed;
    const output = { ...restFields };

    const fieldsList = Array.isArray(intakeFields) ? intakeFields : [];
    const fieldNameSet = new Set(fieldsList.map((f) => String(f?.name || '')).filter(Boolean));

    let targetCountryKey = null;
    if (storeCountryFieldHash && fieldNameSet.has(storeCountryFieldHash)) {
        targetCountryKey = storeCountryFieldHash;
    } else {
        const detectedCountryField = fieldsList.find((f) =>
            String(f?.type || '').toLowerCase() !== 'static' &&
            (COUNTRY_FIELD_TITLE_RE.test(String(f?.title || '')) ||
                COUNTRY_FIELD_TITLE_RE.test(String(f?.name || '')))
        );
        if (detectedCountryField?.name) {
            targetCountryKey = String(detectedCountryField.name);
        } else if (legacyCountry !== undefined && String(legacyCountry).trim() !== '' && storeCountryFieldHash) {
            targetCountryKey = storeCountryFieldHash;
        }
    }

    if (targetCountryKey && legacyCountry !== undefined && String(legacyCountry).trim() !== '') {
        const existingVal = output[targetCountryKey];
        if (existingVal === undefined || existingVal === null || String(existingVal).trim() === '') {
            output[targetCountryKey] = String(legacyCountry).trim();
        }
    }

    if (couponCode) {
        output.promocode = couponCode;
    }

    return output;
}

function validateRequiredIntakeFields(resolvedFields, intakeFields = []) {
    const missing = [];
    const invalid = [];

    for (const field of Array.isArray(intakeFields) ? intakeFields : []) {
        if (!field || typeof field !== 'object') continue;
        const type = String(field.type || 'text').toLowerCase();
        if (type === 'static') continue;

        const key = String(field.name || '');
        if (!key) continue;

        const label = String(field.title || field.label || key).replace(/<[^>]+>/g, '').trim() || key;
        const required = isIntakeFieldRequired(field);
        const val = resolvedFields[key];

        const isCheckbox = type === 'checkbox' || type === 'agreement' || type === 'terms';
        const isChecked = val === true || val === 1 || val === '1' || val === 'true';
        const strVal = val === undefined || val === null ? '' : String(val).trim();

        if (isCheckbox) {
            if (required && !isChecked) {
                missing.push(label);
            }
            continue;
        }

        if (!strVal) {
            if (required) {
                missing.push(label);
            }
            continue;
        }

        if ((type === 'digits' || type === 'number') && !/^-?\d+(?:\.\d+)?$/.test(strVal)) {
            invalid.push(`${label} must be numeric`);
        } else if (type === 'email' && !EMAIL_RE.test(strVal)) {
            invalid.push(`${label} must be a valid email`);
        } else if (type === 'select' || type === 'dropdown' || type === 'radio') {
            const allowed = parseAllowedFieldOptions(field.values);
            if (allowed.length > 0 && !allowed.includes(strVal)) {
                invalid.push(`${label} has an invalid selection`);
            }
        }
    }

    return { missing, invalid };
}

function evaluatePromoCode(promoInfo, basePrice, eventId = null) {
    if (!promoInfo || typeof promoInfo !== 'object') {
        return { valid: false, error: 'Invalid promo code' };
    }

    if (isFlagDisabled(promoInfo.is_active)) {
        return { valid: false, error: 'This promo code is inactive' };
    }

    const now = Date.now();
    const validFrom = promoInfo.valid_from || promoInfo.start_date || promoInfo.date_from;
    const validTo = promoInfo.valid_to || promoInfo.expire_date || promoInfo.end_date || promoInfo.date_to;
    if (validFrom && !Number.isNaN(Date.parse(validFrom)) && now < Date.parse(validFrom)) {
        return { valid: false, error: 'This promo code is not active yet' };
    }
    if (validTo && !Number.isNaN(Date.parse(validTo))) {
        const endDate = new Date(validTo);
        if (ISO_DATE_RE.test(String(validTo).trim())) {
            endDate.setUTCHours(23, 59, 59, 999);
        }
        if (now > endDate.getTime()) {
            return { valid: false, error: 'This promo code has expired' };
        }
    }

    const allowedServices = promoInfo.services || promoInfo.events || promoInfo.event_ids;
    if (eventId && Array.isArray(allowedServices) && allowedServices.length > 0) {
        const normalizedAllowed = allowedServices.map((id) => String(id));
        if (!normalizedAllowed.includes(String(eventId))) {
            return { valid: false, error: 'This promo code does not apply to the selected service' };
        }
    }

    const usageLimit = Number(promoInfo.usage_limit ?? promoInfo.max_usage ?? 0);
    const usedCount = Number(promoInfo.used_count ?? promoInfo.usage_count ?? 0);
    if (usageLimit > 0 && usedCount >= usageLimit) {
        return { valid: false, error: 'This promo code has reached its usage limit' };
    }

    const rawType = String(promoInfo.discount_type || promoInfo.type || '').toLowerCase();
    let discountType = 'fixed';
    let discountValue = 0;

    if (rawType.includes('percent') || rawType === '%' || promoInfo.percent !== undefined) {
        discountType = 'percentage';
        discountValue = parseFloat(
            promoInfo.discount ?? promoInfo.percent ?? promoInfo.value ?? promoInfo.amount ?? 0
        );
    } else if (rawType.includes('fix') || rawType.includes('amount') || promoInfo.discount !== undefined || promoInfo.amount !== undefined || promoInfo.value !== undefined) {
        discountType = 'fixed';
        discountValue = parseFloat(
            promoInfo.discount ?? promoInfo.amount ?? promoInfo.value ?? 0
        );
    }

    if (!Number.isFinite(discountValue) || discountValue < 0) {
        discountValue = 0;
    }

    const safeBase = Number.isFinite(basePrice) && basePrice >= 0 ? basePrice : 0;
    let discountAmount = 0;
    if (discountType === 'percentage') {
        const pct = Math.min(100, discountValue);
        discountAmount = Number(((safeBase * pct) / 100).toFixed(2));
    } else {
        discountAmount = Number(Math.min(safeBase, discountValue).toFixed(2));
    }

    const finalPrice = Number(Math.max(0, safeBase - discountAmount).toFixed(2));

    return {
        valid: true,
        discountType,
        discountValue,
        originalPrice: Number(safeBase.toFixed(2)),
        discountAmount,
        finalPrice
    };
}

function getMonthDateBounds(year, month) {
    const y = parseInt(year, 10);
    const m = parseInt(month, 10);
    if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
        return null;
    }
    const mm = String(m).padStart(2, '0');
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return {
        firstDay: `${y}-${mm}-01`,
        lastDay: `${y}-${mm}-${String(lastDay).padStart(2, '0')}`
    };
}

function extractSlotTimesForDate(matrix, dateStr) {
    if (!matrix || typeof matrix !== 'object') return [];
    const entry = matrix[dateStr];
    if (!entry) return [];
    if (Array.isArray(entry)) return entry;
    if (typeof entry === 'object') return Object.values(entry);
    return [];
}

function buildBookingAttemptKey(shop, prepared, paymentProvider, rawIdempotencyKey) {
    const shopLabel = shop || 'default';
    // Always bind the attempt key to the booking parameters (slot, email, provider, final price, voucher)
    // so changing voucher, slot, or payment provider can NEVER reuse a stale cached checkout session.
    const fingerprint = [
        shopLabel,
        prepared.eventId,
        prepared.unitId,
        prepared.date,
        prepared.time.slice(0, 5),
        prepared.clientData.email.toLowerCase(),
        prepared.isFree ? 'free' : paymentProvider,
        prepared.finalPrice.toFixed(2),
        prepared.couponCode.toLowerCase()
    ].join('|');
    const fpHash = crypto.createHash('sha256').update(fingerprint, 'utf8').digest('hex').slice(0, 24);

    if (typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim().length >= 8) {
        const cleaned = rawIdempotencyKey.trim().slice(0, 96);
        return `idemp:${shopLabel}:${fpHash}:${cleaned}`;
    }
    return `fp:${shopLabel}:${fpHash}`;
}

function isBookingTestMode(req) {
    return Boolean(
        process.env.BOOKING_TEST_MODE === 'true' ||
        req.body?.testMode === true ||
        req.body?.dryRun === true ||
        req.query?.testMode === 'true' ||
        req.query?.dryRun === 'true'
    );
}

function isPluginDisabledRpcError(err) {
    if (!err) return false;
    if (err.rpcCode === -32001) return true;
    return /plugin.*(disabled|not activated|not enabled)/i.test(String(err.message || ''));
}

async function confirmSimplyBookBooking(storeConfig, metadata, paymentKey, provider) {
    const { booking_id, booking_hash, client_email } = metadata || {};
    if (!booking_id || !booking_hash) {
        throw new Error('Missing booking_id or booking_hash in payment metadata');
    }

    const shopLabel = storeConfig?.shop || 'default';
    if (metadata?.shop && storeConfig?.shop) {
        const metaShop = normalizeShop(metadata.shop);
        if (metaShop && metaShop !== storeConfig.shop) {
            throw new Error(`Shop mismatch in payment metadata (${metaShop} !== ${storeConfig.shop})`);
        }
    }

    const scopedPaymentKey = paymentKey ? `${shopLabel}:${paymentKey}` : null;
    const bookingScopeKey = `${shopLabel}:booking:${booking_id}`;

    if (scopedPaymentKey && (await hasProcessedPayment(scopedPaymentKey))) {
        console.log(`[Payment:${shopLabel}] Payment ${scopedPaymentKey} already confirmed — skipping duplicate.`);
        return false;
    }

    if (!storeConfig?.simplybookApiSecret) {
        throw new Error('SimplyBook API Secret is not configured for this store');
    }

    // Atomically claim confirmation ownership BEFORE calling SimplyBook confirmBooking()
    // so concurrent webhook + return-URL requests can NEVER double-confirm.
    const claimed = await claimPaymentConfirmation(bookingScopeKey, {
        shop: shopLabel,
        bookingId: String(booking_id),
        provider: provider || ''
    });
    if (!claimed) {
        console.log(`[Payment:${shopLabel}] Booking ${booking_id} already confirmed/in-flight — skipping duplicate.`);
        return false;
    }

    console.log(`[Payment:${shopLabel}] Confirming booking ${booking_id} (client: ${client_email || 'unknown'})`);
    const sign = crypto
        .createHash('md5')
        .update(String(booking_id) + String(booking_hash) + String(storeConfig.simplybookApiSecret))
        .digest('hex');

    try {
        await callSimplyBook(storeConfig, 'confirmBooking', [booking_id, sign]);
    } catch (err) {
        // Release claim on transient RPC error so payment webhook retry can succeed
        await releasePaymentConfirmation(bookingScopeKey).catch(() => {});
        throw err;
    }

    if (scopedPaymentKey) {
        await markPaymentProcessed(scopedPaymentKey, {
            shop: shopLabel,
            bookingId: String(booking_id),
            provider: provider || ''
        });
    }
    console.log(`[Payment:${shopLabel}] Booking ${booking_id} confirmed.`);

    // Emit standalone consultation confirmation event to DataCX (non-blocking; package redemptions emit their own events)
    if (provider !== 'package_credit' && storeConfig?.shop) {
        (async () => {
            try {
                let sbDetails = null;
                try {
                    sbDetails = await callSimplyBook(storeConfig, 'getBookingDetails', [booking_id, sign], true);
                } catch {}
                const startDt = String(sbDetails?.start_date_time || sbDetails?.start_date || '').trim();
                const [bDate, bTime] = startDt.includes(' ')
                    ? [startDt.split(' ')[0], startDt.split(' ')[1]]
                    : [startDt.slice(0, 10) || null, null];
                await emitConsultationLifecycleEvent(storeConfig, {
                    shop: storeConfig.shop,
                    bookingId: String(booking_id),
                    bookingCode: sbDetails?.code || metadata?.booking_code || String(booking_id),
                    serviceId: sbDetails?.event_id ? String(sbDetails.event_id) : '',
                    serviceName: sbDetails?.event_name || sbDetails?.event || '',
                    serviceDuration: sbDetails?.duration ? Number(sbDetails.duration) : null,
                    providerId: sbDetails?.unit_id ? String(sbDetails.unit_id) : '',
                    providerName: sbDetails?.unit_name || sbDetails?.unit || '',
                    appointmentDate: bDate,
                    appointmentTime: bTime,
                    status: 'confirmed',
                    customerName: sbDetails?.client_name || sbDetails?.client || '',
                    customerEmail: sbDetails?.client_email || client_email || '',
                    customerPhone: sbDetails?.client_phone || '',
                    clientId: sbDetails?.client_id ? String(sbDetails.client_id) : '',
                    currency: storeConfig.currency || 'USD',
                    paymentMethod: provider || '',
                    paymentStatus: 'paid',
                    transactionId: paymentKey || ''
                }, 'booking_confirmed');
            } catch (e) {
                console.warn(`[DataCX:${shopLabel}] Consultation confirmation event warning:`, e.message);
            }
        })();
    }

    return true;
}

function extractCreatedBooking(rawResult) {
    if (!rawResult || typeof rawResult !== 'object') {
        throw new Error('SimplyBook returned an empty booking response.');
    }
    const primary = Array.isArray(rawResult.bookings) && rawResult.bookings.length > 0
        ? rawResult.bookings[0]
        : rawResult;

    const id = primary?.id !== undefined && primary?.id !== null ? String(primary.id).trim() : '';
    const hash = primary?.hash !== undefined && primary?.hash !== null ? String(primary.hash).trim() : '';
    const code = primary?.code !== undefined && primary?.code !== null ? String(primary.code).trim() : id;
    const isConfirmed = primary?.is_confirmed === true || primary?.is_confirmed === 1 || primary?.is_confirmed === '1';
    const requireConfirm = rawResult.require_confirm === true || rawResult.require_confirm === 1 || rawResult.require_confirm === '1';

    if (!id) {
        throw new Error('SimplyBook did not return a valid booking ID.');
    }

    return { id, hash, code, isConfirmed, requireConfirm };
}

async function cancelUnpaidBookingIfPending(storeConfig, { bookingId, bookingHash, attemptKey, reason = 'cancelled' }) {
    const shopLabel = storeConfig?.shop || 'default';
    if (!bookingId || !bookingHash) return { cancelled: false, alreadyConfirmed: false };

    const bookingScopeKey = `${shopLabel}:booking:${bookingId}`;
    if (await hasProcessedPayment(bookingScopeKey)) {
        console.log(`[Booking:${shopLabel}] Skipping cancel (${reason}) for booking ${bookingId} because payment is already confirmed.`);
        return { cancelled: false, alreadyConfirmed: true };
    }

    const cancelled = await cancelSimplyBookBooking(storeConfig, bookingId, bookingHash);
    if (attemptKey) {
        await releaseBookingAttempt(attemptKey).catch(() => {});
    }
    await releaseBookingAttemptByBookingId(shopLabel, bookingId).catch(() => {});
    return { cancelled, alreadyConfirmed: false };
}

async function cancelSimplyBookBooking(storeConfig, bookingId, bookingHash) {
    if (!bookingId || !bookingHash || !storeConfig?.simplybookApiSecret) {
        return false;
    }
    try {
        const sign = crypto
            .createHash('md5')
            .update(String(bookingId) + String(bookingHash) + String(storeConfig.simplybookApiSecret))
            .digest('hex');
        await callSimplyBook(storeConfig, 'cancelBooking', [bookingId, sign], true);
        console.log(`[Booking:${storeConfig?.shop || 'default'}] Cancelled orphaned pending booking ${bookingId}.`);
        return true;
    } catch (err) {
        console.error(`[Booking:${storeConfig?.shop || 'default'}] Failed to cancel orphaned booking ${bookingId}:`, err.message);
        return false;
    }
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

function issuePromoValidationToken({
    shop = '',
    clientEmail = '',
    serviceId = '',
    providerId = '',
    date = '',
    time = '',
    count = 1,
    couponCode = '',
    evaluation
}) {
    if (!evaluation || !evaluation.valid || !serviceId || !providerId || !date || !time || !couponCode) {
        return null;
    }
    return signToken(
        {
            kind: 'promo_validated',
            shop: String(shop || '').trim().toLowerCase(),
            clientEmail: String(clientEmail || '').trim().toLowerCase(),
            serviceId: String(serviceId).trim(),
            providerId: String(providerId).trim(),
            date: String(date).trim(),
            time: String(time).trim().slice(0, 5),
            count: Math.max(1, parseInt(count, 10) || 1),
            couponCode: String(evaluation.couponCode || couponCode).trim().toUpperCase(),
            couponTitle: String(evaluation.couponTitle || evaluation.couponCode || couponCode).trim(),
            source: String(evaluation.source || 'simplybook'),
            discountType: String(evaluation.discountType || 'fixed'),
            discountValue: Number(evaluation.discountValue || 0),
            originalPrice: Number(evaluation.originalPrice || 0),
            discountAmount: Number(evaluation.discountAmount || 0),
            finalPrice: Number(evaluation.finalPrice ?? evaluation.finalAmount ?? 0),
            currency: String(evaluation.currency || 'USD').toUpperCase()
        },
        10 * 60 // 10 minutes
    );
}

function verifyPromoValidationToken(token, {
    shop = '',
    clientEmails = [],
    serviceId = '',
    providerId = '',
    date = '',
    time = '',
    count = 1,
    couponCode = '',
    originalPrice = 0
} = {}) {
    if (!token || typeof token !== 'string') return null;
    const payload = verifyToken(token.trim());
    if (!payload || payload.kind !== 'promo_validated') return null;

    const normShop = String(shop || '').trim().toLowerCase();
    if (payload.shop !== normShop) return null;
    if (payload.serviceId !== String(serviceId || '').trim()) return null;
    if (payload.providerId !== String(providerId || '').trim()) return null;
    if (payload.date !== String(date || '').trim()) return null;
    if (payload.time !== String(time || '').trim().slice(0, 5)) return null;
    if (Number(payload.count) !== Math.max(1, parseInt(count, 10) || 1)) return null;
    if (payload.couponCode !== String(couponCode || '').trim().toUpperCase()) return null;
    if (Math.abs(Number(payload.originalPrice) - Number(originalPrice)) > 0.01) return null;

    const allowedEmails = (Array.isArray(clientEmails) ? clientEmails : [clientEmails])
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean);
    if (payload.clientEmail && allowedEmails.length > 0 && !allowedEmails.includes(payload.clientEmail)) {
        return null;
    }

    return {
        valid: true,
        couponCode: payload.couponCode,
        couponTitle: payload.couponTitle,
        source: payload.source,
        discountType: payload.discountType,
        discountValue: Number(payload.discountValue),
        originalPrice: Number(payload.originalPrice),
        discountAmount: Number(payload.discountAmount),
        finalPrice: Number(payload.finalPrice),
        currency: payload.currency
    };
}

async function prepareAndValidateBooking(storeConfig, body, { verifySlotAvailability = true, clientSession = null } = {}) {
    const eventId = body?.eventId !== undefined && body?.eventId !== null ? String(body.eventId).trim() : '';
    const unitId = body?.unitId !== undefined && body?.unitId !== null ? String(body.unitId).trim() : '';
    const date = typeof body?.date === 'string' ? body.date.trim() : '';
    const time = typeof body?.time === 'string' ? body.time.trim() : '';
    const couponCode = typeof body?.couponCode === 'string' ? body.couponCode.trim() : '';
    const clientData = body?.clientData && typeof body.clientData === 'object' ? body.clientData : {};
    const count = Math.max(1, parseInt(body?.count, 10) || 1);

    if (!eventId || !unitId || !date || !time) {
        const err = new Error('Missing required booking details (eventId, unitId, date, time).');
        err.statusCode = 400;
        throw err;
    }

    if (!ISO_DATE_RE.test(date)) {
        const err = new Error('Invalid date format. Expected YYYY-MM-DD.');
        err.statusCode = 400;
        throw err;
    }

    if (!clientData.name || !String(clientData.name).trim() || !clientData.email || !EMAIL_RE.test(String(clientData.email).trim())) {
        const err = new Error('A valid customer name and email are required.');
        err.statusCode = 400;
        throw err;
    }

    const [servicesResult, intakeResult] = await Promise.allSettled([
        callSimplyBook(storeConfig, 'getEventList'),
        callSimplyBook(storeConfig, 'getAdditionalFields', [eventId], true)
    ]);

    if (servicesResult.status === 'rejected') {
        throw servicesResult.reason;
    }

    let intakeFields = [];
    if (intakeResult.status === 'fulfilled') {
        const raw = intakeResult.value;
        intakeFields = raw ? (Array.isArray(raw) ? raw : Object.values(raw)) : [];
    } else if (!isPluginDisabledRpcError(intakeResult.reason)) {
        const err = new Error('Unable to verify required intake form fields right now. Please try again.');
        err.statusCode = 503;
        throw err;
    }

    const allServices = servicesResult.value || {};
    const selectedService = allServices[eventId] ||
        Object.values(allServices).find((s) => String(s?.id) === eventId);

    if (!selectedService) {
        const err = new Error(`Selected service (${eventId}) was not found in SimplyBook.`);
        err.statusCode = 404;
        throw err;
    }

    if (!isItemPublicAndActive(selectedService)) {
        const err = new Error('The selected service is currently unavailable or hidden.');
        err.statusCode = 400;
        throw err;
    }

    // Verify provider assignment when unit_map is defined
    const unitMap = selectedService.unit_map;
    if (unitMap && Object.keys(unitMap).length > 0 && !Object.prototype.hasOwnProperty.call(unitMap, unitId)) {
        const err = new Error('Selected provider is not assigned to this service.');
        err.statusCode = 400;
        throw err;
    }

    // Strict server-side price lookup — NEVER treat missing/invalid price as free
    const pricing = getAuthoritativeServicePricing(selectedService, storeConfig);
    if (!pricing.hasValidPrice) {
        const err = new Error('This service does not have a valid price configured in SimplyBook and cannot be booked online.');
        err.statusCode = 422;
        throw err;
    }

    const resolvedAdditionalFields = resolveDynamicAdditionalFields(
        body?.additionalFields,
        intakeFields,
        storeConfig.simplybookCountryFieldHash,
        couponCode
    );

    const { missing, invalid } = validateRequiredIntakeFields(resolvedAdditionalFields, intakeFields);
    if (missing.length > 0) {
        const err = new Error(`Please complete required intake fields: ${missing.join(', ')}`);
        err.statusCode = 400;
        err.code = 'MISSING_INTAKE_FIELDS';
        throw err;
    }
    if (invalid.length > 0) {
        const err = new Error(`Invalid intake form values: ${invalid.join('; ')}`);
        err.statusCode = 400;
        err.code = 'INVALID_INTAKE_FIELDS';
        throw err;
    }

    const originalPrice = Number((pricing.price * count).toFixed(2));
    let discountAmount = 0;
    let finalPrice = originalPrice;
    let promoDetails = null;

    if (couponCode) {
        // Reuse server-signed promo validation token from POST /validate-promo when exact slot,
        // service, provider, client, coupon, and price match — avoids creating a duplicate
        // temporary SimplyBook preview booking right before final checkout.
        let evaluation = verifyPromoValidationToken(body?.promoValidationToken, {
            shop: storeConfig?.shop || '',
            clientEmails: [clientSession?.email, clientData.email],
            serviceId: eventId,
            providerId: unitId,
            date,
            time,
            count,
            couponCode,
            originalPrice
        });

        if (!evaluation) {
            const startDateTime = `${date} ${time.length === 5 ? `${time}:00` : time}`;
            evaluation = await resolveAndValidateCoupon(storeConfig, callSimplyBook, {
                code: couponCode,
                targetType: 'consultation',
                serviceId: eventId,
                providerId: unitId,
                startDateTime,
                count,
                clientData: {
                    name: String(clientData.name).trim(),
                    email: String(clientData.email).trim(),
                    phone: clientData.phone ? String(clientData.phone).trim() : ''
                },
                clientPublicV2Token: clientSession?.publicV2Token || null,
                clientHash: clientSession?.clientHash || null,
                additionalFields: resolvedAdditionalFields,
                intakeFields,
                basePrice: originalPrice,
                currency: pricing.currency
            });
        }
        if (!evaluation.valid) {
            const err = new Error(evaluation.error || 'Invalid promo code');
            err.statusCode = evaluation.requireClientAuth ? 401 : 422;
            err.code = evaluation.code || 'INVALID_COUPON';
            if (evaluation.requireClientAuth) err.requireClientAuth = true;
            throw err;
        }
        discountAmount = evaluation.discountAmount;
        finalPrice = evaluation.finalPrice;
        promoDetails = {
            code: evaluation.couponCode || couponCode,
            title: evaluation.couponTitle || evaluation.couponCode || couponCode,
            source: evaluation.source || 'simplybook',
            discountType: evaluation.discountType,
            discountValue: evaluation.discountValue,
            discountAmount
        };
    }

    // Final live slot availability validation right before booking
    if (verifySlotAvailability) {
        const matrix = await callSimplyBook(storeConfig, 'getStartTimeMatrix', [
            date,
            date,
            eventId,
            unitId,
            count
        ]);
        const availableTimes = extractSlotTimesForDate(matrix, date);
        const normalizedTarget = time.length === 5 ? `${time}:00` : time;
        const matchesSlot = availableTimes.some((slot) => {
            const s = String(slot);
            return s === time || s === normalizedTarget || s.slice(0, 5) === time.slice(0, 5);
        });
        if (!matchesSlot) {
            const err = new Error('The selected time slot is no longer available. Please choose another time.');
            err.statusCode = 409;
            err.code = 'SLOT_UNAVAILABLE';
            throw err;
        }
    }

    return {
        eventId,
        unitId,
        date,
        time,
        count,
        couponCode,
        clientData: {
            name: String(clientData.name).trim(),
            email: String(clientData.email).trim(),
            phone: clientData.phone ? String(clientData.phone).trim() : ''
        },
        selectedService,
        displayTitle: selectedService.name || body?.serviceTitle || 'Consultation',
        additionalFields: resolvedAdditionalFields,
        currency: pricing.currency,
        originalPrice,
        discountAmount,
        finalPrice,
        isFree: finalPrice === 0,
        promoDetails
    };
}

function buildDryRunPayload(shop, prepared, providers) {
    const anyPaymentConfigured = Boolean(providers.stripe.configured || providers.paypal.configured);
    return {
        success: true,
        dryRun: true,
        testMode: true,
        bookingCreated: false,
        confirmed: false,
        shop,
        summary: {
            eventId: prepared.eventId,
            serviceTitle: prepared.displayTitle,
            duration: prepared.selectedService.duration || null,
            unitId: prepared.unitId,
            date: prepared.date,
            time: prepared.time,
            count: prepared.count,
            clientData: prepared.clientData,
            currency: prepared.currency,
            originalPrice: prepared.originalPrice.toFixed(2),
            discountAmount: prepared.discountAmount.toFixed(2),
            finalPrice: prepared.finalPrice.toFixed(2),
            isFree: prepared.isFree,
            promo: prepared.promoDetails
        },
        paymentStatus: {
            requiresPayment: !prepared.isFree,
            anyConfigured: anyPaymentConfigured,
            providers
        }
    };
}

router.get('/payment-methods-check', async (req, res) => {
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        const connectorProviders = getPaymentProvidersStatus(storeConfig);
        const clientSession = readClientSession(req, shop);

        let sbNativeProcs = [];
        let nativeInvoiceSupported = false;
        if (storeConfig?.simplybookWidgetApiKey) {
            try {
                let tok = clientSession?.publicV2Token || null;
                if (!tok) {
                    const pub = await getSimplyBookPublicV2Token(storeConfig);
                    if (pub?.ok && pub.token) {
                        tok = pub.token;
                        nativeInvoiceSupported = true;
                    }
                } else {
                    nativeInvoiceSupported = true;
                }
                if (tok) {
                    sbNativeProcs = await fetchSimplyBookPublicPaymentProcessors(storeConfig, tok);
                }
            } catch {}
        }

        const nativeStripe = sbNativeProcs.some((p) => p.name.toLowerCase().includes('stripe'));
        const nativePayPal = sbNativeProcs.some((p) => p.name.toLowerCase().includes('paypal'));
        const hasConnectorPayment = Boolean(connectorProviders.stripe?.configured || connectorProviders.paypal?.configured);
        const hasNativePayment = nativeInvoiceSupported && (nativeStripe || nativePayPal);

        // Prioritize the store's App Settings Stripe / PayPal credentials when configured
        // (Test/Sandbox during testing -> Live when keys are replaced in App Settings, zero code changes!)
        const providers = hasConnectorPayment
            ? connectorProviders
            : (hasNativePayment
                ? {
                    stripe: { configured: nativeStripe, mode: 'simplybook_native' },
                    paypal: { configured: nativePayPal, mode: 'simplybook_native' }
                }
                : connectorProviders);

        return res.json({
            success: true,
            shop,
            currency: storeConfig.currency,
            paymentSource: hasConnectorPayment ? 'app_settings' : (hasNativePayment ? 'simplybook_native' : 'none'),
            nativeInvoiceSupported: Boolean(nativeInvoiceSupported),
            simplybookNativeProcessors: sbNativeProcs.map((p) => p.name),
            anyConfigured: Boolean(providers.stripe.configured || providers.paypal.configured),
            testModeForced: process.env.BOOKING_TEST_MODE === 'true',
            providers
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/categories', async (req, res) => {
    try {
        const { storeConfig } = await resolveStoreContext(req);
        let rawCategories = null;
        let supported = true;

        try {
            rawCategories = await callSimplyBook(storeConfig, 'getCategoriesList', [true], true);
        } catch {
            supported = false;
            rawCategories = [];
        }

        const categories = normalizeCategoriesList(rawCategories, storeConfig.simplybookCompanyLogin);
        return res.json({
            success: true,
            supported,
            data: categories
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

function getTodayDateInTimezone(timezone) {
    const now = new Date();
    if (timezone) {
        try {
            const formatted = new Intl.DateTimeFormat('en-CA', {
                timeZone: timezone,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).format(now);
            if (ISO_DATE_RE.test(formatted)) return formatted;
        } catch {}
    }
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
}

function parsePaymentTimeoutMinutes(rawVal) {
    if (rawVal === null || rawVal === undefined) return null;
    const str = String(rawVal).trim();
    if (!str) return null;
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return null;
    // SimplyBook stores payment_timeout in seconds (e.g. 600 = 10 min) or minutes depending on plugin version
    if (num >= 180 || (num >= 60 && num % 60 === 0)) {
        return Math.max(1, Math.round(num / 60));
    }
    return Math.round(num);
}

async function fetchCompanyDetails(storeConfig) {
    const companyLogin = storeConfig?.simplybookCompanyLogin || '';
    const [infoRes, tzParamRes, timeoutRes, invoiceTimeoutRes] = await Promise.allSettled([
        callSimplyBook(storeConfig, 'getCompanyInfo', [], true),
        callSimplyBook(storeConfig, 'getCompanyParam', ['company_timezone'], true),
        callSimplyBook(storeConfig, 'getCompanyParam', ['payment_timeout'], true),
        callSimplyBook(storeConfig, 'getCompanyParam', ['invoice_timeout'], true)
    ]);

    const info = infoRes.status === 'fulfilled' && infoRes.value && typeof infoRes.value === 'object'
        ? infoRes.value
        : {};
    const tzParam = tzParamRes.status === 'fulfilled' && typeof tzParamRes.value === 'string'
        ? tzParamRes.value.trim()
        : '';

    const timezone = String(
        tzParam ||
        info.timezone ||
        info.company_timezone ||
        info.time_zone ||
        ''
    ).trim() || null;

    const paymentTimeoutMinutes =
        parsePaymentTimeoutMinutes(timeoutRes.status === 'fulfilled' ? timeoutRes.value : null) ||
        parsePaymentTimeoutMinutes(invoiceTimeoutRes.status === 'fulfilled' ? invoiceTimeoutRes.value : null) ||
        parsePaymentTimeoutMinutes(info.payment_timeout ?? info.invoice_timeout ?? null);

    return {
        companyLogin,
        companyName: info.name || info.company_name || companyLogin || null,
        timezone,
        currentDate: getTodayDateInTimezone(timezone),
        serverTimestamp: new Date().toISOString(),
        paymentTimeoutMinutes,
        portalUrl: companyLogin ? `https://${companyLogin}.simplybook.me/v2/` : null
    };
}

router.get('/company-info', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        const details = await fetchCompanyDetails(storeConfig);
        return res.json({
            success: true,
            shop,
            ...details
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

/**
 * Dry-run validation endpoint — NEVER creates any booking in SimplyBook (even for free services).
 */
router.post('/preview-booking', async (req, res) => {
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        const clientSession = readClientSession(req, shop);
        const prepared = await prepareAndValidateBooking(storeConfig, req.body, {
            verifySlotAvailability: true,
            clientSession
        });
        const providers = getPaymentProvidersStatus(storeConfig);
        return res.json(buildDryRunPayload(shop, prepared, providers));
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code || undefined,
            bookingCreated: false,
            error: error.message
        });
    }
});

router.post('/book', async (req, res) => {
    let attemptKey = null;
    let attemptClaimed = false;

    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        const providersStatus = getPaymentProvidersStatus(storeConfig);
        const clientSession = readClientSession(req, shop);

        // 1. Validate everything including final live slot availability
        const prepared = await prepareAndValidateBooking(storeConfig, req.body, {
            verifySlotAvailability: true,
            clientSession
        });
        const simplyBookClientData = buildSimplyBookAuthorizedClientData(
            storeConfig,
            clientSession,
            prepared.clientData
        );

        // 2. Test / Dry-Run Mode: NEVER create an actual booking (including free consultations!)
        if (isBookingTestMode(req)) {
            return res.json(buildDryRunPayload(shop, prepared, providersStatus));
        }

        // 3. Validate payment provider BEFORE claiming attempt or calling SimplyBook book()
        let provider = 'free';
        if (!prepared.isFree) {
            provider = String(req.body?.paymentProvider || 'stripe').toLowerCase().trim();
            if (provider !== 'stripe' && provider !== 'paypal') {
                return res.status(400).json({
                    success: false,
                    bookingCreated: false,
                    error: 'Unsupported paymentProvider. Use "stripe" or "paypal".'
                });
            }

            if (provider === 'stripe' && !providersStatus.stripe.configured) {
                return res.status(503).json({
                    success: false,
                    paymentPending: true,
                    bookingCreated: false,
                    error: 'Stripe payment gateway is not configured yet for this store. No booking was created.'
                });
            }
            if (provider === 'paypal' && !providersStatus.paypal.configured) {
                return res.status(503).json({
                    success: false,
                    paymentPending: true,
                    bookingCreated: false,
                    error: 'PayPal payment gateway is not configured yet for this store. No booking was created.'
                });
            }

            if (!storeConfig.bookingSuccessUrl || !storeConfig.bookingCancelUrl) {
                return res.status(503).json({
                    success: false,
                    bookingCreated: false,
                    error: 'Booking Success URL and Cancel URL are not configured for this store.'
                });
            }
        }

        // 4. Duplicate booking / double-submit protection
        const rawIdempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey;
        attemptKey = buildBookingAttemptKey(shop, prepared, provider, rawIdempotencyKey);
        const claim = await claimBookingAttempt(attemptKey, { shop: shop || 'default' });

        if (!claim.acquired && claim.existing) {
            if (claim.existing.status === 'completed' && claim.existing.response) {
                return res.json({
                    ...claim.existing.response,
                    duplicatePrevented: true
                });
            }
            if (claim.existing.status === 'failed_orphaned') {
                return res.status(409).json({
                    success: false,
                    code: 'BOOKING_CREATED',
                    bookingCreated: true,
                    bookingId: claim.existing.bookingId,
                    error: 'A pending booking was already created for this slot when payment failed. Please contact support before booking again.'
                });
            }
            return res.status(409).json({
                success: false,
                code: 'BOOKING_IN_PROGRESS',
                bookingCreated: false,
                error: 'A booking request for this slot is already in progress. Please wait a moment.'
            });
        }
        attemptClaimed = true;

        // 5. Free service or 100%-discounted booking (Live mode only — test mode returned above)
        if (prepared.isFree) {
            const rawBookingResult = await callSimplyBook(storeConfig, 'book', [
                prepared.eventId,
                prepared.unitId,
                prepared.date,
                prepared.time,
                simplyBookClientData,
                prepared.additionalFields,
                prepared.count
            ]);
            const bookingResult = extractCreatedBooking(rawBookingResult);

            if (!bookingResult.isConfirmed || bookingResult.requireConfirm) {
                try {
                    await confirmSimplyBookBooking(
                        storeConfig,
                        {
                            booking_id: bookingResult.id,
                            booking_hash: bookingResult.hash,
                            client_email: prepared.clientData.email,
                            shop: shop || ''
                        },
                        `free:${bookingResult.id}`,
                        'free'
                    );
                } catch (confirmErr) {
                    const cancelled = await cancelSimplyBookBooking(storeConfig, bookingResult.id, bookingResult.hash);
                    if (cancelled) {
                        await releaseBookingAttempt(attemptKey);
                        attemptClaimed = false;
                    } else {
                        await updateBookingAttempt(attemptKey, {
                            status: 'failed_orphaned',
                            bookingId: bookingResult.id
                        });
                    }
                    return res.status(502).json({
                        success: false,
                        code: 'CONFIRMATION_FAILED',
                        bookingCreated: !cancelled,
                        bookingCancelled: cancelled,
                        bookingId: bookingResult.id,
                        error: `Failed to confirm free booking: ${confirmErr.message}`
                    });
                }
            }

            const redirectUrl = storeConfig.bookingSuccessUrl
                ? appendQueryParam(storeConfig.bookingSuccessUrl, 'booking_code', bookingResult.code || bookingResult.id, true)
                : null;

            const freeResponse = {
                success: true,
                provider: 'free',
                confirmed: true,
                bookingCreated: true,
                bookingId: bookingResult.id,
                bookingCode: bookingResult.code || String(bookingResult.id),
                amount: '0.00',
                originalPrice: prepared.originalPrice.toFixed(2),
                discountAmount: prepared.discountAmount.toFixed(2),
                currency: prepared.currency,
                redirectUrl
            };

            await updateBookingAttempt(attemptKey, {
                status: 'completed',
                bookingId: bookingResult.id,
                response: freeResponse
            });

            return res.json(freeResponse);
        }

        // 6. Paid booking: create pending SimplyBook booking, then initialize Stripe/PayPal checkout
        const rawBookingResult = await callSimplyBook(storeConfig, 'book', [
            prepared.eventId,
            prepared.unitId,
            prepared.date,
            prepared.time,
            simplyBookClientData,
            prepared.additionalFields,
            prepared.count
        ]);
        const bookingResult = extractCreatedBooking(rawBookingResult);
        if (!bookingResult.hash) {
            await updateBookingAttempt(attemptKey, {
                status: 'failed_orphaned',
                bookingId: bookingResult.id
            });
            return res.status(502).json({
                success: false,
                code: 'BOOKING_HASH_MISSING',
                bookingCreated: true,
                bookingId: bookingResult.id,
                error: 'SimplyBook did not return a booking verification hash. Please contact support before retrying.'
            });
        }

        const bookingRef = bookingResult.code || bookingResult.id || 'Ref';
        const paymentAmount = prepared.finalPrice.toFixed(2);
        const baseUrl = PUBLIC_BASE_URL.replace(/\/$/, '');
        const successBaseUrl = storeConfig.bookingSuccessUrl;
        const cancelToken = signToken(
            {
                shop: shop || '',
                bookingId: String(bookingResult.id),
                bookingHash: String(bookingResult.hash),
                attemptKey,
                provider
            },
            4 * 60 * 60
        );
        const cancelCallbackUrl = `${baseUrl}/api/payment/cancel?token=${encodeURIComponent(cancelToken)}`;

        const paypalReturnUrl = shop
            ? `${baseUrl}/api/paypal/capture?shop=${encodeURIComponent(shop)}&attempt=${encodeURIComponent(attemptKey)}`
            : `${baseUrl}/api/paypal/capture?attempt=${encodeURIComponent(attemptKey)}`;

        const stripeSuccessUrl = shop
            ? `${baseUrl}/api/stripe/return?shop=${encodeURIComponent(shop)}&session_id={CHECKOUT_SESSION_ID}`
            : `${baseUrl}/api/stripe/return?session_id={CHECKOUT_SESSION_ID}`;

        let payment;
        try {
            payment = provider === 'paypal'
                ? await createPayPalOrder(storeConfig, {
                    amountValue: paymentAmount,
                    currency: prepared.currency,
                    title: prepared.displayTitle,
                    bookingRef,
                    clientName: prepared.clientData.name,
                    clientEmail: prepared.clientData.email,
                    bookingId: bookingResult.id,
                    bookingHash: bookingResult.hash,
                    shop,
                    returnUrl: paypalReturnUrl,
                    cancelUrl: cancelCallbackUrl
                })
                : await createStripeCheckoutSession(storeConfig, {
                    amountValue: paymentAmount,
                    currency: prepared.currency,
                    title: prepared.displayTitle,
                    bookingRef,
                    clientName: prepared.clientData.name,
                    clientEmail: prepared.clientData.email,
                    bookingId: bookingResult.id,
                    bookingHash: bookingResult.hash,
                    attemptKey,
                    shop,
                    successUrl: stripeSuccessUrl,
                    cancelUrl: cancelCallbackUrl
                });
        } catch (paymentErr) {
            console.error(`[Payment:${shop || 'default'}] Payment initialization failed after booking ${bookingResult.id}:`, paymentErr.message);
            const cancelled = await cancelSimplyBookBooking(storeConfig, bookingResult.id, bookingResult.hash);
            if (cancelled) {
                await releaseBookingAttempt(attemptKey);
                attemptClaimed = false;
            } else {
                await updateBookingAttempt(attemptKey, {
                    status: 'failed_orphaned',
                    bookingId: bookingResult.id
                });
            }
            return res.status(502).json({
                success: false,
                code: 'PAYMENT_INIT_FAILED',
                bookingCreated: !cancelled,
                bookingCancelled: cancelled,
                bookingId: bookingResult.id,
                bookingCode: bookingResult.code || String(bookingResult.id),
                error: cancelled
                    ? `Payment could not be initialized (${paymentErr.message}). The temporary reservation was cancelled so you can safely try again.`
                    : `Payment could not be initialized (${paymentErr.message}). The pending reservation (#${bookingRef}) could not be immediately cancelled via API and will auto-expire according to SimplyBook's unpaid payment timeout. Please wait or contact support before retrying.`
            });
        }

        const paidResponse = {
            success: true,
            bookingCreated: true,
            bookingId: bookingResult.id,
            bookingCode: bookingResult.code || String(bookingResult.id),
            amount: paymentAmount,
            originalPrice: prepared.originalPrice.toFixed(2),
            discountAmount: prepared.discountAmount.toFixed(2),
            currency: prepared.currency,
            ...payment
        };

        await updateBookingAttempt(attemptKey, {
            status: 'completed',
            bookingId: bookingResult.id,
            response: paidResponse
        });

        return res.json(paidResponse);
    } catch (error) {
        if (attemptClaimed && attemptKey) {
            await releaseBookingAttempt(attemptKey).catch(() => {});
        }
        console.error('Booking Error:', error.message);
        if (isClientAuthRequiredRpcError(error)) {
            return res.status(401).json({
                success: false,
                code: 'CLIENT_AUTH_REQUIRED',
                requireClientAuth: true,
                bookingCreated: false,
                error: 'Please sign in or create an account to continue to payment.'
            });
        }
        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code || undefined,
            bookingCreated: false,
            error: error.message
        });
    }
});

/**
 * Stripe Checkout return verification handler.
 * Verifies payment status directly with Stripe API, confirms SimplyBook booking
 * atomically (deduplicated with checkout.session.completed webhook), and redirects
 * to the store's Booking Success URL.
 */
async function handleStripeReturn(req, res) {
    const sessionId = typeof req.query.session_id === 'string' ? req.query.session_id.trim() : '';
    if (!sessionId) {
        return res.status(400).json({ success: false, error: 'Missing Stripe session_id' });
    }

    let storeConfig = null;
    try {
        ({ storeConfig } = await resolveStoreContext(req));
        const session = await retrieveStripeCheckoutSession(storeConfig, sessionId);
        const meta = session?.metadata || {};
        if (meta.shop && storeConfig?.shop && normalizeShop(meta.shop) !== storeConfig.shop) {
            return res.status(403).json({ success: false, error: 'Stripe session does not belong to this store.' });
        }
        const bookingRef = meta.booking_code || meta.booking_id || '';

        if (session.payment_status === 'paid') {
            if (meta.flow === 'package' && meta.purchase_id) {
                await activatePaidPackagePurchase(storeConfig, meta.purchase_id, {
                    paymentMethod: 'stripe',
                    transactionId: session.payment_intent || session.id,
                    paidAmount: session.amount_total !== undefined ? Number((session.amount_total / 100).toFixed(2)) : undefined
                });
                if (storeConfig.bookingSuccessUrl) {
                    let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'type', 'package', true);
                    target = appendQueryParam(target, 'purchase_id', meta.purchase_id, true);
                    target = appendQueryParam(target, 'session_id', session.id, true);
                    target = appendQueryParam(target, 'payment_status', 'paid', true);
                    return res.redirect(target);
                }
                return res.json({ success: true, flow: 'package', status: 'paid', purchaseId: meta.purchase_id, sessionId: session.id });
            }

            if (meta.flow === 'consultation_invoice' && meta.pay_ref) {
                const confirmed = await confirmConnectorConsultationInvoice(storeConfig, meta.pay_ref, {
                    paymentMethod: 'stripe',
                    transactionId: session.payment_intent || session.id,
                    paidAmount: session.amount_total !== undefined ? Number((session.amount_total / 100).toFixed(2)) : undefined,
                    fallbackMeta: meta
                });
                const code = confirmed.bookingCode || bookingRef;
                if (storeConfig.bookingSuccessUrl) {
                    let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'session_id', session.id, true);
                    if (code) target = appendQueryParam(target, 'booking_code', code, true);
                    target = appendQueryParam(target, 'payment_status', 'paid', true);
                    return res.redirect(target);
                }
                return res.json({ success: true, flow: 'consultation_invoice', status: 'paid', sessionId: session.id, bookingCode: code || null });
            }

            if (meta.booking_id && meta.booking_hash) {
                await confirmSimplyBookBooking(storeConfig, meta, `stripe:${session.id}`, 'stripe');
            }
            if (storeConfig.bookingSuccessUrl) {
                let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'session_id', session.id, true);
                if (bookingRef) target = appendQueryParam(target, 'booking_code', bookingRef, true);
                target = appendQueryParam(target, 'payment_status', 'paid', true);
                return res.redirect(target);
            }
            return res.json({ success: true, status: 'paid', sessionId: session.id, bookingCode: bookingRef || null });
        }

        // Async payment (e.g. bank transfer) not yet settled — do NOT cancel; webhook will confirm/fail later
        if (session.status === 'complete' && session.payment_status === 'unpaid') {
            if (storeConfig.bookingSuccessUrl) {
                let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'session_id', session.id, true);
                if (meta.flow === 'package' && meta.purchase_id) {
                    target = appendQueryParam(target, 'type', 'package', true);
                    target = appendQueryParam(target, 'purchase_id', meta.purchase_id, true);
                } else if (bookingRef) {
                    target = appendQueryParam(target, 'booking_code', bookingRef, true);
                }
                target = appendQueryParam(target, 'payment_status', 'pending', true);
                return res.redirect(target);
            }
            return res.json({ success: true, status: 'pending', sessionId: session.id });
        }

        // Self-healing cleanup if session already expired before webhook arrived
        if (session.status === 'expired' && session.payment_status === 'unpaid') {
            if (meta.flow === 'package' && meta.purchase_id) {
                await cancelPendingPackagePurchase(storeConfig, meta.purchase_id, {
                    attemptKey: meta.attempt_key || null,
                    reason: 'stripe_session_expired'
                });
            } else if (meta.flow === 'consultation_invoice' && meta.pay_ref) {
                await cancelConnectorConsultationInvoice(storeConfig, meta.pay_ref);
            } else if (meta.booking_id && meta.booking_hash) {
                await cancelUnpaidBookingIfPending(storeConfig, {
                    bookingId: meta.booking_id,
                    bookingHash: meta.booking_hash,
                    attemptKey: meta.attempt_key || null,
                    reason: 'stripe_return_expired'
                });
            }
        }

        if (storeConfig.bookingCancelUrl) {
            return res.redirect(appendQueryParam(storeConfig.bookingCancelUrl, 'payment_error', 'stripe_incomplete', true));
        }
        return res.status(400).json({ success: false, error: `Stripe session not paid (status: ${session.payment_status})` });
    } catch (error) {
        console.error('[Stripe Return] Verification error:', error.message);
        if (storeConfig?.bookingCancelUrl) {
            return res.redirect(appendQueryParam(storeConfig.bookingCancelUrl, 'payment_error', 'stripe_verify_failed', true));
        }
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
}

router.get('/stripe/return', handleStripeReturn);
paymentCallbacksRouter.get('/stripe/return', handleStripeReturn);

/**
 * Signed cancel callback from Stripe/PayPal checkout.
 * Cancels the unpaid pending SimplyBook booking and releases the idempotency lock
 * so the slot is immediately freed and the customer can retry cleanly.
 */
async function handlePaymentCancel(req, res) {
    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const payload = token ? verifyToken(token) : null;

    if (!payload || (
        payload.flow === 'package'
            ? !payload.purchaseId
            : (payload.flow === 'consultation_invoice' ? !payload.payRef : (!payload.bookingId || !payload.bookingHash))
    )) {
        return res.status(400).json({ success: false, error: 'Invalid or expired payment cancel token' });
    }

    try {
        const shop = payload.shop ? normalizeShop(payload.shop) : null;
        const storeConfig = await getStoreSettings(shop, { allowEnvFallback: !shop });

        if (payload.flow === 'consultation_invoice') {
            const consRes = await cancelConnectorConsultationInvoice(storeConfig, payload.payRef);
            if (consRes.alreadyConfirmed && storeConfig.bookingSuccessUrl) {
                return res.redirect(appendQueryParam(storeConfig.bookingSuccessUrl, 'booking_code', consRes.bookingCode || payload.bookingId || '', true));
            }
            if (storeConfig.bookingCancelUrl) {
                let redirectUrl = appendQueryParam(storeConfig.bookingCancelUrl, 'cancelled', '1', true);
                redirectUrl = appendQueryParam(redirectUrl, 'provider', payload.provider || 'payment', true);
                return res.redirect(redirectUrl);
            }
            return res.json({ success: true, cancelled: consRes.cancelled, invoiceId: payload.invoiceId });
        }

        if (payload.flow === 'package') {
            const pkgRes = await cancelPendingPackagePurchase(storeConfig, payload.purchaseId, {
                attemptKey: payload.attemptKey || null,
                reason: `${payload.provider || 'payment'}_user_cancel`
            });
            if (pkgRes.alreadyActive && storeConfig.bookingSuccessUrl) {
                return res.redirect(appendQueryParam(
                    appendQueryParam(storeConfig.bookingSuccessUrl, 'type', 'package', true),
                    'purchase_id',
                    payload.purchaseId,
                    true
                ));
            }
            if (storeConfig.bookingCancelUrl) {
                let redirectUrl = appendQueryParam(storeConfig.bookingCancelUrl, 'cancelled', '1', true);
                redirectUrl = appendQueryParam(redirectUrl, 'type', 'package', true);
                redirectUrl = appendQueryParam(redirectUrl, 'provider', payload.provider || 'payment', true);
                return res.redirect(redirectUrl);
            }
            return res.json({ success: true, cancelled: pkgRes.cancelled, purchaseId: payload.purchaseId });
        }

        const result = await cancelUnpaidBookingIfPending(storeConfig, {
            bookingId: payload.bookingId,
            bookingHash: payload.bookingHash,
            attemptKey: payload.attemptKey || null,
            reason: `${payload.provider || 'payment'}_user_cancel`
        });

        if (result.alreadyConfirmed && storeConfig.bookingSuccessUrl) {
            return res.redirect(appendQueryParam(storeConfig.bookingSuccessUrl, 'booking_id', payload.bookingId, true));
        }

        if (storeConfig.bookingCancelUrl) {
            const redirectUrl = appendQueryParam(
                appendQueryParam(storeConfig.bookingCancelUrl, 'cancelled', '1', true),
                'provider',
                payload.provider || 'payment',
                true
            );
            return res.redirect(redirectUrl);
        }

        return res.json({
            success: true,
            cancelled: result.cancelled,
            bookingId: payload.bookingId
        });
    } catch (error) {
        console.error('[Payment Cancel] Error:', error.message);
        return res.status(500).json({ success: false, error: 'Failed to process payment cancellation' });
    }
}

router.get('/payment/cancel', handlePaymentCancel);
paymentCallbacksRouter.get('/payment/cancel', handlePaymentCancel);

async function handlePayPalCapture(req, res) {
    const orderId = req.query.token || req.query.orderId || req.body?.orderId;
    const attemptKey = typeof req.query.attempt === 'string' ? req.query.attempt : null;
    if (!orderId) {
        return res.status(400).json({ success: false, error: 'Missing PayPal orderId/token' });
    }

    let storeConfig = null;
    try {
        ({ storeConfig } = await resolveStoreContext(req));

        let captureData;
        try {
            captureData = await capturePayPalOrder(storeConfig, orderId);
        } catch (capErr) {
            const details = capErr?.response?.data?.details;
            const alreadyCaptured = Array.isArray(details) && details.some((d) => d?.issue === 'ORDER_ALREADY_CAPTURED');
            if (alreadyCaptured) {
                captureData = await getPayPalOrder(storeConfig, orderId);
            } else {
                throw capErr;
            }
        }

        const unit = captureData.purchase_units?.[0];
        const capture = unit?.payments?.captures?.[0];
        const captureStatus = String(capture?.status || captureData.status || '').toUpperCase();
        const customId = capture?.custom_id || unit?.custom_id;
        const metadata = parsePayPalCustomId(customId);
        const bookingRef = unit?.reference_id || metadata?.booking_id || '';

        // Pending eCheck / review capture: do NOT confirm yet and do NOT cancel — wait for webhook
        if (captureStatus === 'PENDING') {
            if (req.method === 'GET' && storeConfig.bookingSuccessUrl) {
                let redirectUrl = appendQueryParam(storeConfig.bookingSuccessUrl, 'paypal_order_id', orderId, true);
                if (bookingRef) redirectUrl = appendQueryParam(redirectUrl, 'booking_code', bookingRef, true);
                redirectUrl = appendQueryParam(redirectUrl, 'payment_status', 'pending', true);
                return res.redirect(redirectUrl);
            }
            return res.json({
                success: true,
                status: 'PENDING',
                confirmed: false,
                orderId,
                bookingId: metadata?.booking_id || null
            });
        }

        if (captureData.status !== 'COMPLETED' || captureStatus !== 'COMPLETED') {
            if (metadata?.flow === 'package' && metadata?.purchase_id) {
                await cancelPendingPackagePurchase(storeConfig, metadata.purchase_id, {
                    attemptKey,
                    reason: `paypal_status_${captureStatus || captureData.status}`
                });
            } else if (metadata?.flow === 'consultation_invoice' && metadata?.pay_ref) {
                await cancelConnectorConsultationInvoice(storeConfig, metadata.pay_ref);
            } else if (metadata?.booking_id && metadata?.booking_hash) {
                await cancelUnpaidBookingIfPending(storeConfig, {
                    bookingId: metadata.booking_id,
                    bookingHash: metadata.booking_hash,
                    attemptKey,
                    reason: `paypal_status_${captureStatus || captureData.status}`
                });
            }
            if (req.method === 'GET' && storeConfig.bookingCancelUrl) {
                return res.redirect(appendQueryParam(storeConfig.bookingCancelUrl, 'payment_error', 'paypal_incomplete', true));
            }
            return res.status(400).json({
                success: false,
                error: `PayPal capture not completed (status: ${captureStatus || captureData.status})`
            });
        }

        if (metadata?.flow === 'package' && metadata?.purchase_id) {
            if (metadata.shop && storeConfig?.shop && normalizeShop(metadata.shop) !== storeConfig.shop) {
                return res.status(403).json({ success: false, error: 'PayPal order does not belong to this store.' });
            }
            const paidVal = capture?.amount?.value !== undefined ? Number(capture.amount.value) : undefined;
            await activatePaidPackagePurchase(storeConfig, metadata.purchase_id, {
                paymentMethod: 'paypal',
                transactionId: capture?.id || orderId,
                paidAmount: paidVal
            });
            if (req.method === 'GET') {
                let redirectUrl = appendQueryParam(storeConfig.bookingSuccessUrl, 'type', 'package', true);
                redirectUrl = appendQueryParam(redirectUrl, 'purchase_id', metadata.purchase_id, true);
                redirectUrl = appendQueryParam(redirectUrl, 'paypal_order_id', orderId, true);
                redirectUrl = appendQueryParam(redirectUrl, 'payment_status', 'paid', true);
                return res.redirect(redirectUrl);
            }
            return res.json({ success: true, flow: 'package', status: 'COMPLETED', activated: true, purchaseId: metadata.purchase_id, orderId });
        }

        if (metadata?.flow === 'consultation_invoice' && metadata?.pay_ref) {
            if (metadata.shop && storeConfig?.shop && normalizeShop(metadata.shop) !== storeConfig.shop) {
                return res.status(403).json({ success: false, error: 'PayPal order does not belong to this store.' });
            }
            const paidVal = capture?.amount?.value !== undefined ? Number(capture.amount.value) : undefined;
            const confirmed = await confirmConnectorConsultationInvoice(storeConfig, metadata.pay_ref, {
                paymentMethod: 'paypal',
                transactionId: capture?.id || orderId,
                paidAmount: paidVal,
                fallbackMeta: metadata
            });
            const code = confirmed.bookingCode || bookingRef;
            if (req.method === 'GET' && storeConfig.bookingSuccessUrl) {
                let redirectUrl = appendQueryParam(storeConfig.bookingSuccessUrl, 'paypal_order_id', orderId, true);
                if (code) redirectUrl = appendQueryParam(redirectUrl, 'booking_code', code, true);
                redirectUrl = appendQueryParam(redirectUrl, 'payment_status', 'paid', true);
                return res.redirect(redirectUrl);
            }
            return res.json({ success: true, flow: 'consultation_invoice', status: 'COMPLETED', confirmed: true, orderId, bookingCode: code || null });
        }

        if (metadata) {
            await confirmSimplyBookBooking(storeConfig, metadata, `paypal:${capture?.id || orderId}`, 'paypal');
        }

        if (req.method === 'GET') {
            let redirectUrl = appendQueryParam(storeConfig.bookingSuccessUrl, 'paypal_order_id', orderId, true);
            if (bookingRef) {
                redirectUrl = appendQueryParam(redirectUrl, 'booking_code', bookingRef, true);
            }
            redirectUrl = appendQueryParam(redirectUrl, 'payment_status', 'paid', true);
            return res.redirect(redirectUrl);
        }

        return res.json({
            success: true,
            status: 'COMPLETED',
            confirmed: true,
            orderId,
            bookingId: metadata?.booking_id || null,
            bookingCode: bookingRef || null
        });
    } catch (error) {
        console.error('[PayPal] Capture error:', error.response?.data || error.message);
        if (storeConfig) {
            try {
                const orderInfo = await getPayPalOrder(storeConfig, orderId);
                const unit = orderInfo?.purchase_units?.[0];
                const cap = unit?.payments?.captures?.[0];
                const capStatus = String(cap?.status || '').toUpperCase();
                const meta = parsePayPalCustomId(cap?.custom_id || unit?.custom_id);
                const bookingRef = unit?.reference_id || meta?.booking_id || '';

                // Self-healing recovery: if PayPal actually captured the payment before our request timed out, confirm instead of cancelling!
                if (orderInfo?.status === 'COMPLETED' && capStatus === 'COMPLETED') {
                    if (meta?.flow === 'package' && meta?.purchase_id) {
                        await activatePaidPackagePurchase(storeConfig, meta.purchase_id, {
                            paymentMethod: 'paypal',
                            transactionId: cap?.id || orderId
                        });
                        if (req.method === 'GET' && storeConfig.bookingSuccessUrl) {
                            let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'type', 'package', true);
                            target = appendQueryParam(target, 'purchase_id', meta.purchase_id, true);
                            target = appendQueryParam(target, 'paypal_order_id', orderId, true);
                            target = appendQueryParam(target, 'payment_status', 'paid', true);
                            return res.redirect(target);
                        }
                        return res.json({ success: true, flow: 'package', status: 'COMPLETED', activated: true, recovered: true, orderId });
                    }
                    if (meta?.flow === 'consultation_invoice' && meta?.pay_ref) {
                        const confirmed = await confirmConnectorConsultationInvoice(storeConfig, meta.pay_ref, {
                            paymentMethod: 'paypal',
                            transactionId: cap?.id || orderId,
                            fallbackMeta: meta
                        });
                        const code = confirmed.bookingCode || bookingRef;
                        if (req.method === 'GET' && storeConfig.bookingSuccessUrl) {
                            let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'paypal_order_id', orderId, true);
                            if (code) target = appendQueryParam(target, 'booking_code', code, true);
                            target = appendQueryParam(target, 'payment_status', 'paid', true);
                            return res.redirect(target);
                        }
                        return res.json({ success: true, flow: 'consultation_invoice', status: 'COMPLETED', confirmed: true, recovered: true, orderId });
                    }
                    if (meta) {
                        await confirmSimplyBookBooking(storeConfig, meta, `paypal:${cap?.id || orderId}`, 'paypal');
                    }
                    if (req.method === 'GET' && storeConfig.bookingSuccessUrl) {
                        let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'paypal_order_id', orderId, true);
                        if (bookingRef) target = appendQueryParam(target, 'booking_code', bookingRef, true);
                        target = appendQueryParam(target, 'payment_status', 'paid', true);
                        return res.redirect(target);
                    }
                    return res.json({ success: true, status: 'COMPLETED', confirmed: true, recovered: true, orderId });
                }

                if (capStatus === 'PENDING') {
                    if (req.method === 'GET' && storeConfig.bookingSuccessUrl) {
                        let target = appendQueryParam(storeConfig.bookingSuccessUrl, 'paypal_order_id', orderId, true);
                        if (bookingRef) target = appendQueryParam(target, 'booking_code', bookingRef, true);
                        target = appendQueryParam(target, 'payment_status', 'pending', true);
                        return res.redirect(target);
                    }
                    return res.json({ success: true, status: 'PENDING', confirmed: false, orderId });
                }

                if (meta?.flow === 'package' && meta?.purchase_id) {
                    await cancelPendingPackagePurchase(storeConfig, meta.purchase_id, {
                        attemptKey,
                        reason: 'paypal_capture_failed'
                    });
                } else if (meta?.flow === 'consultation_invoice' && meta?.pay_ref) {
                    await cancelConnectorConsultationInvoice(storeConfig, meta.pay_ref);
                } else if (meta?.booking_id && meta?.booking_hash) {
                    await cancelUnpaidBookingIfPending(storeConfig, {
                        bookingId: meta.booking_id,
                        bookingHash: meta.booking_hash,
                        attemptKey,
                        reason: 'paypal_capture_failed'
                    });
                }
            } catch {}
            if (req.method === 'GET' && storeConfig.bookingCancelUrl) {
                return res.redirect(appendQueryParam(storeConfig.bookingCancelUrl, 'payment_error', 'paypal_failed', true));
            }
        }
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
}

router.get('/paypal/capture', handlePayPalCapture);
router.post('/paypal/capture', handlePayPalCapture);
paymentCallbacksRouter.get('/paypal/capture', handlePayPalCapture);
paymentCallbacksRouter.post('/paypal/capture', handlePayPalCapture);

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
        const resource = event.resource || {};
        const metadata = parsePayPalCustomId(resource.custom_id);

        if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
            if (metadata?.flow === 'package' && metadata?.purchase_id) {
                if (metadata.shop && storeConfig?.shop && normalizeShop(metadata.shop) !== storeConfig.shop) {
                    throw new Error(`Shop mismatch in PayPal package webhook (${metadata.shop} !== ${storeConfig.shop})`);
                }
                const paidVal = resource?.amount?.value !== undefined ? Number(resource.amount.value) : undefined;
                await activatePaidPackagePurchase(storeConfig, metadata.purchase_id, {
                    paymentMethod: 'paypal',
                    transactionId: resource.id || event.id,
                    paidAmount: paidVal
                });
            } else if (metadata?.flow === 'consultation_invoice' && metadata?.pay_ref) {
                if (metadata.shop && storeConfig?.shop && normalizeShop(metadata.shop) !== storeConfig.shop) {
                    throw new Error(`Shop mismatch in PayPal consultation webhook (${metadata.shop} !== ${storeConfig.shop})`);
                }
                const paidVal = resource?.amount?.value !== undefined ? Number(resource.amount.value) : undefined;
                await confirmConnectorConsultationInvoice(storeConfig, metadata.pay_ref, {
                    paymentMethod: 'paypal',
                    transactionId: resource.id || event.id,
                    paidAmount: paidVal,
                    fallbackMeta: metadata
                });
            } else if (metadata) {
                await confirmSimplyBookBooking(storeConfig, metadata, `paypal:${resource.id || event.id}`, 'paypal');
            } else {
                console.warn('[PayPal Webhook] PAYMENT.CAPTURE.COMPLETED missing custom_id metadata');
            }
        } else if (
            event.event_type === 'PAYMENT.CAPTURE.DENIED' ||
            event.event_type === 'PAYMENT.CAPTURE.DECLINED'
        ) {
            if (metadata?.flow === 'package' && metadata?.purchase_id) {
                await cancelPendingPackagePurchase(storeConfig, metadata.purchase_id, {
                    reason: event.event_type
                });
            } else if (metadata?.flow === 'consultation_invoice' && metadata?.pay_ref) {
                await cancelConnectorConsultationInvoice(storeConfig, metadata.pay_ref);
            } else if (metadata?.booking_id && metadata?.booking_hash) {
                await cancelUnpaidBookingIfPending(storeConfig, {
                    bookingId: metadata.booking_id,
                    bookingHash: metadata.booking_hash,
                    reason: event.event_type
                });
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
paymentCallbacksRouter.post('/webhook/paypal/:shop', handlePayPalWebhook);
paymentCallbacksRouter.post('/webhook/paypal', handlePayPalWebhook);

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
        const session = event.data?.object || {};
        const meta = session.metadata || {};

        if ((event.type === 'checkout.session.completed' && session.payment_status === 'paid') || event.type === 'checkout.session.async_payment_succeeded') {
            if (meta.flow === 'package' && meta.purchase_id) {
                if (meta.shop && storeConfig?.shop && normalizeShop(meta.shop) !== storeConfig.shop) {
                    throw new Error(`Shop mismatch in Stripe package webhook (${meta.shop} !== ${storeConfig.shop})`);
                }
                await activatePaidPackagePurchase(storeConfig, meta.purchase_id, {
                    paymentMethod: 'stripe',
                    transactionId: session.payment_intent || session.id,
                    paidAmount: session.amount_total !== undefined ? Number((session.amount_total / 100).toFixed(2)) : undefined
                });
            } else if (meta.flow === 'consultation_invoice' && meta.pay_ref) {
                if (meta.shop && storeConfig?.shop && normalizeShop(meta.shop) !== storeConfig.shop) {
                    throw new Error(`Shop mismatch in Stripe consultation webhook (${meta.shop} !== ${storeConfig.shop})`);
                }
                await confirmConnectorConsultationInvoice(storeConfig, meta.pay_ref, {
                    paymentMethod: 'stripe',
                    transactionId: session.payment_intent || session.id,
                    paidAmount: session.amount_total !== undefined ? Number((session.amount_total / 100).toFixed(2)) : undefined,
                    fallbackMeta: meta
                });
            } else {
                await confirmSimplyBookBooking(storeConfig, meta, `stripe:${session.id}`, 'stripe');
            }
        } else if (
            event.type === 'checkout.session.expired' ||
            event.type === 'checkout.session.async_payment_failed'
        ) {
            if (meta.flow === 'package' && meta.purchase_id) {
                await cancelPendingPackagePurchase(storeConfig, meta.purchase_id, {
                    attemptKey: meta.attempt_key || null,
                    reason: event.type
                });
            } else if (meta.flow === 'consultation_invoice' && meta.pay_ref) {
                await cancelConnectorConsultationInvoice(storeConfig, meta.pay_ref);
            } else if (meta.booking_id && meta.booking_hash) {
                await cancelUnpaidBookingIfPending(storeConfig, {
                    bookingId: meta.booking_id,
                    bookingHash: meta.booking_hash,
                    attemptKey: meta.attempt_key || null,
                    reason: event.type
                });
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
        const includeInactive = req.query.includeInactive === 'true';

        const [services, locations, categoriesRes] = await Promise.allSettled([
            callSimplyBook(storeConfig, 'getEventList'),
            callSimplyBook(storeConfig, 'getLocationList', [], true),
            callSimplyBook(storeConfig, 'getCategoriesList', [true], true)
        ]);

        if (services.status === 'rejected') {
            throw services.reason;
        }

        const companyLogin = storeConfig.simplybookCompanyLogin;
        const servicesData = services.value || {};
        const locArray = (locations.status === 'fulfilled' && locations.value)
            ? (Array.isArray(locations.value) ? locations.value : Object.values(locations.value))
            : [];

        const locationMap = {};
        locArray
            .filter((loc) => loc?.id)
            .forEach((loc) => { locationMap[String(loc.id)] = loc; });

        const categories = categoriesRes.status === 'fulfilled'
            ? normalizeCategoriesList(categoriesRes.value, companyLogin)
            : [];
        const categoryMap = Object.fromEntries(categories.map((c) => [c.id, c]));

        const serviceEntries = (Array.isArray(servicesData)
            ? servicesData.map((s, i) => [String(s?.id ?? i), s])
            : Object.entries(servicesData)
        ).filter(([, svc]) => includeInactive || isItemPublicAndActive(svc));

        const enrichedServices = Object.fromEntries(serviceEntries.map(([key, svc]) => {
            const locId = String(svc.location_id || svc.location || '');
            const matchedLoc = locationMap[locId] || null;
            const catIds = Array.isArray(svc.categories) ? svc.categories.map(String) : [];
            const matchedCats = catIds.map((id) => categoryMap[id]).filter(Boolean);
            const pricing = getAuthoritativeServicePricing(svc, storeConfig);

            const normalizedLoc = matchedLoc
                ? {
                    id: String(matchedLoc.id),
                    name: matchedLoc.name || '',
                    address: matchedLoc.address || '',
                    city: matchedLoc.city || '',
                    country: matchedLoc.country || '',
                    zip: matchedLoc.zip || matchedLoc.postal_code || ''
                }
                : null;

            return [key, {
                ...svc,
                _location: normalizedLoc,
                _imageUrl: buildSimplyBookImageUrl(companyLogin, svc.picture_path),
                _categories: matchedCats,
                _sessionType: detectSessionType(svc, matchedCats, normalizedLoc),
                _isPackage: detectIsPackage(svc, matchedCats),
                _itemType: 'service',
                _bookable: pricing.hasValidPrice,
                _price: pricing.price,
                _currency: pricing.currency,
                _hasValidPrice: pricing.hasValidPrice,
                _isFree: pricing.isFree
            }];
        }));

        res.json({
            success: true,
            currency: storeConfig.currency,
            categories,
            data: enrichedServices
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/performers', async (req, res) => {
    try {
        const { storeConfig } = await resolveStoreContext(req);
        const { serviceId } = req.query;
        const allPerformers = await callSimplyBook(storeConfig, 'getUnitList');
        const companyLogin = storeConfig.simplybookCompanyLogin;

        const enrichPerformers = (mapObj) =>
            Object.fromEntries(
                Object.entries(mapObj || {}).map(([id, unit]) => [
                    id,
                    {
                        ...unit,
                        _imageUrl: buildSimplyBookImageUrl(companyLogin, unit?.picture_path)
                    }
                ])
            );

        if (!serviceId) {
            return res.json({ success: true, data: enrichPerformers(allPerformers) });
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

        return res.json({ success: true, data: enrichPerformers(filteredPerformers) });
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
        const { year, month, unitId, eventId, count } = req.query;
        if (!year || !month || !unitId) {
            return res.status(400).json({ error: 'Missing params' });
        }
        const { storeConfig } = await resolveStoreContext(req);

        // When eventId is supplied, merge monthly getStartTimeMatrix to flag fully booked days
        if (eventId) {
            const bounds = getMonthDateBounds(year, month);
            if (!bounds) {
                return res.status(400).json({ error: 'Invalid year or month' });
            }

            const [calRes, matrixRes] = await Promise.allSettled([
                callSimplyBook(storeConfig, 'getWorkCalendar', [year, month, unitId]),
                callSimplyBook(storeConfig, 'getStartTimeMatrix', [
                    bounds.firstDay,
                    bounds.lastDay,
                    eventId,
                    unitId,
                    parseInt(count, 10) || 1
                ], true)
            ]);

            if (calRes.status === 'rejected') {
                throw calRes.reason;
            }

            const rawCalendar = calRes.value || {};
            const matrix = matrixRes.status === 'fulfilled' && matrixRes.value ? matrixRes.value : null;
            const enrichedCalendar = {};
            const slotsByDate = {};

            for (const [dateKey, dayInfo] of Object.entries(rawCalendar)) {
                const isDayOff =
                    dayInfo?.is_day_off === true ||
                    dayInfo?.is_day_off === 1 ||
                    dayInfo?.is_day_off === '1';

                if (matrix) {
                    const times = extractSlotTimesForDate(matrix, dateKey);
                    slotsByDate[dateKey] = times;
                    const availableCount = isDayOff ? 0 : times.length;
                    enrichedCalendar[dateKey] = {
                        ...dayInfo,
                        is_day_off: isDayOff ? '1' : '0',
                        available_slots_count: availableCount,
                        is_fully_booked: !isDayOff && availableCount === 0,
                        is_available: !isDayOff && availableCount > 0
                    };
                } else {
                    enrichedCalendar[dateKey] = {
                        ...dayInfo,
                        is_day_off: isDayOff ? '1' : '0',
                        available_slots_count: null,
                        is_fully_booked: false,
                        is_available: !isDayOff
                    };
                }
            }

            return res.json({
                success: true,
                slotChecked: Boolean(matrix),
                data: enrichedCalendar,
                slotsByDate: matrix ? slotsByDate : undefined
            });
        }

        const calendar = await callSimplyBook(storeConfig, 'getWorkCalendar', [year, month, unitId]);
        return res.json({ success: true, slotChecked: false, data: calendar });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.get('/slots', async (req, res) => {
    try {
        const { date, fromDate, toDate, eventId, unitId, count } = req.query;
        const start = fromDate || date;
        const end = toDate || date;
        if (!start || !end || !eventId || !unitId) {
            return res.status(400).json({ error: 'Missing params' });
        }
        const { storeConfig } = await resolveStoreContext(req);
        const matrix = await callSimplyBook(storeConfig, 'getStartTimeMatrix', [
            start,
            end,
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
        fieldsArray.sort((a, b) => Number(a?.pos ?? 0) - Number(b?.pos ?? 0));
        return res.json({ success: true, data: fieldsArray });
    } catch (error) {
        console.error('Error fetching intake forms:', error.message);
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

// =========================================================================
// Client Authentication (SimplyBook Client Login + Shopify Customer Sync)
// =========================================================================

router.get('/client/session', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        const session = readClientSession(req, shop);
        const [clientLoginRequired, companyDetails] = await Promise.all([
            isClientLoginRequired(storeConfig, callSimplyBook),
            fetchCompanyDetails(storeConfig).catch(() => ({ companyName: storeConfig.simplybookCompanyLogin || '' }))
        ]);

        return res.json({
            success: true,
            authenticated: Boolean(session?.clientId),
            hasPublicV2Session: Boolean(session?.publicV2Token),
            publicV2Error: session?.publicV2Token ? null : (session?.publicV2Error || null),
            clientLoginRequired,
            companyName: companyDetails.companyName || storeConfig.simplybookCompanyLogin || '',
            shopifyLoggedInCustomerId: req.shopifyProxy?.loggedInCustomerId || null,
            multipassEnabled: Boolean(storeConfig.shopifyMultipassSecret),
            client: session
                ? {
                    clientId: session.clientId,
                    name: session.name,
                    email: session.email,
                    phone: session.phone,
                    shopifyCustomerId: session.shopifyCustomerId || req.shopifyProxy?.loggedInCustomerId || null
                }
                : null
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
});

router.post('/client/login', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        const { email, password, rememberMe = false, returnTo = '' } = req.body || {};

        const sbClient = await loginSimplyBookClient(storeConfig, callSimplyBook, { email, password });

        // Link/ensure corresponding Shopify customer record without storing/syncing passwords
        const shopifySync = shop
            ? await findOrCreateShopifyCustomer(shop, {
                name: sbClient.name,
                email: sbClient.email,
                phone: sbClient.phone
            })
            : { synced: false, customer: null, reason: 'no_shop_context' };

        const shopifyCustomerId = shopifySync.customer?.id || req.shopifyProxy?.loggedInCustomerId || null;

        const issued = issueClientSession(res, {
            shop,
            clientId: sbClient.clientId,
            clientHash: sbClient.clientHash,
            publicV2Token: sbClient.publicV2Token || null,
            publicV2Error: sbClient.publicV2Error || null,
            name: sbClient.name,
            email: sbClient.email,
            phone: sbClient.phone,
            shopifyCustomerId,
            rememberMe: Boolean(rememberMe)
        });

        const multipassUrl = buildShopifyMultipassUrl(storeConfig, {
            email: sbClient.email,
            name: sbClient.name,
            returnTo
        });

        return res.json({
            success: true,
            authenticated: true,
            hasPublicV2Session: Boolean(sbClient.publicV2Token),
            publicV2Error: sbClient.publicV2Token ? null : (sbClient.publicV2Error || null),
            clientSessionToken: issued.token,
            rememberMe: issued.rememberMe,
            client: issued.client,
            shopifyCustomer: {
                synced: Boolean(shopifySync.synced),
                created: Boolean(shopifySync.created),
                customerId: shopifyCustomerId,
                reason: shopifySync.reason || null,
                multipassUrl: multipassUrl || null
            }
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code || 'CLIENT_LOGIN_FAILED',
            error: error.message
        });
    }
});

router.post('/client/register', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { shop, storeConfig } = await resolveStoreContext(req);
        const {
            name,
            email,
            phone,
            password,
            acceptTerms,
            acceptCancellation,
            subscribeMarketing = false,
            rememberMe = true,
            returnTo = ''
        } = req.body || {};

        const sbClient = await registerSimplyBookClient(storeConfig, callSimplyBook, {
            name,
            email,
            phone,
            password,
            acceptTerms: Boolean(acceptTerms),
            acceptCancellation: Boolean(acceptCancellation),
            subscribeMarketing: Boolean(subscribeMarketing)
        });

        // Create or link Shopify customer via Admin API (deduplicated by email, zero password sync)
        const shopifySync = shop
            ? await findOrCreateShopifyCustomer(shop, {
                name: sbClient.name || name,
                email: sbClient.email || email,
                phone: sbClient.phone || phone,
                subscribeMarketing: Boolean(subscribeMarketing)
            })
            : { synced: false, customer: null, reason: 'no_shop_context' };

        const shopifyCustomerId = shopifySync.customer?.id || req.shopifyProxy?.loggedInCustomerId || null;

        const issued = issueClientSession(res, {
            shop,
            clientId: sbClient.clientId,
            clientHash: sbClient.clientHash,
            publicV2Token: sbClient.publicV2Token || null,
            publicV2Error: sbClient.publicV2Error || null,
            name: sbClient.name || name,
            email: sbClient.email || email,
            phone: sbClient.phone || phone,
            shopifyCustomerId,
            rememberMe: Boolean(rememberMe)
        });

        const multipassUrl = buildShopifyMultipassUrl(storeConfig, {
            email: issued.client.email,
            name: issued.client.name,
            returnTo
        });

        return res.json({
            success: true,
            authenticated: true,
            registered: true,
            hasPublicV2Session: Boolean(sbClient.publicV2Token),
            publicV2Error: sbClient.publicV2Token ? null : (sbClient.publicV2Error || null),
            clientSessionToken: issued.token,
            rememberMe: issued.rememberMe,
            client: issued.client,
            shopifyCustomer: {
                synced: Boolean(shopifySync.synced),
                created: Boolean(shopifySync.created),
                customerId: shopifyCustomerId,
                reason: shopifySync.reason || null,
                multipassUrl: multipassUrl || null
            }
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code || 'CLIENT_REGISTER_FAILED',
            error: error.message
        });
    }
});

router.post('/client/remind-password', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { storeConfig } = await resolveStoreContext(req);
        const result = await remindSimplyBookClientPassword(storeConfig, callSimplyBook, {
            email: req.body?.email
        });
        return res.json({
            success: true,
            sent: true,
            email: result.email,
            message: `Password recovery instructions have been sent to ${result.email}.`
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.message
        });
    }
});

router.post('/client/logout', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    clearClientSessionCookie(res);
    return res.json({ success: true, authenticated: false });
});

async function handleValidatePromo(req, res) {
    res.set('Cache-Control', 'no-store');
    try {
        const src = req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : req.query;
        const code = typeof src.code === 'string' ? src.code.trim() : '';
        const serviceId = src.serviceId || src.eventId || null;
        const providerId = src.unitId || src.providerId || null;
        const date = typeof src.date === 'string' ? src.date.trim() : '';
        const time = typeof src.time === 'string' ? src.time.trim() : '';
        const rawAdditionalFields = src.additionalFields || null;
        if (!code) {
            return res.status(400).json({ success: false, error: 'Missing promo code' });
        }

        const { shop, storeConfig } = await resolveStoreContext(req);
        const clientSession = readClientSession(req, shop);

        let basePrice = 0;
        let currency = storeConfig.currency || 'EUR';
        let intakeFields = [];
        if (serviceId) {
            const [servicesRes, intakeRes] = await Promise.allSettled([
                callSimplyBook(storeConfig, 'getEventList'),
                callSimplyBook(storeConfig, 'getAdditionalFields', [serviceId], true)
            ]);
            if (servicesRes.status === 'fulfilled' && servicesRes.value) {
                const allServices = servicesRes.value;
                const selectedService = allServices[serviceId] ||
                    Object.values(allServices).find((s) => String(s?.id) === String(serviceId));
                if (selectedService) {
                    const pricing = getAuthoritativeServicePricing(selectedService, storeConfig);
                    if (!pricing.hasValidPrice) {
                        return res.status(422).json({
                            success: false,
                            error: 'Selected service does not have a valid price configured.'
                        });
                    }
                    basePrice = pricing.price;
                    currency = pricing.currency;
                }
            }
            if (intakeRes.status === 'fulfilled' && intakeRes.value) {
                const raw = intakeRes.value;
                intakeFields = Array.isArray(raw) ? raw : Object.values(raw);
            }
        }

        const resolvedAdditionalFields = rawAdditionalFields
            ? resolveDynamicAdditionalFields(rawAdditionalFields, intakeFields, storeConfig.simplybookCountryFieldHash, '')
            : {};

        const startDateTime = date && time ? `${date} ${time.length === 5 ? `${time}:00` : time}` : null;
        const evaluation = await resolveAndValidateCoupon(storeConfig, callSimplyBook, {
            code,
            targetType: 'consultation',
            serviceId,
            providerId,
            startDateTime,
            count: 1,
            clientData: clientSession ? { name: clientSession.name, email: clientSession.email, phone: clientSession.phone } : null,
            clientPublicV2Token: clientSession?.publicV2Token || null,
            clientHash: clientSession?.clientHash || null,
            additionalFields: resolvedAdditionalFields,
            intakeFields,
            basePrice,
            currency
        });
        if (!evaluation.valid) {
            return res.json({
                success: false,
                code: evaluation.code || undefined,
                requireClientAuth: evaluation.requireClientAuth ? true : undefined,
                error: evaluation.error
            });
        }

        const promoValidationToken = issuePromoValidationToken({
            shop: storeConfig?.shop || shop || '',
            clientEmail: clientSession?.email || '',
            serviceId,
            providerId,
            date,
            time,
            count: 1,
            couponCode: code,
            evaluation
        });

        return res.json({
            success: true,
            data: evaluation.raw || null,
            promoValidationToken: promoValidationToken || undefined,
            discount: {
                code: evaluation.couponCode || code,
                title: evaluation.couponTitle || evaluation.couponCode || code,
                source: evaluation.source || 'simplybook',
                discountType: evaluation.discountType,
                discountValue: evaluation.discountValue,
                originalPrice: evaluation.originalPrice.toFixed(2),
                discountAmount: evaluation.discountAmount.toFixed(2),
                finalPrice: evaluation.finalPrice.toFixed(2),
                currency: evaluation.currency
            }
        });
    } catch (error) {
        console.error('Error validating promo code:', error.message);
        res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
}

router.get('/validate-promo', handleValidatePromo);
router.post('/validate-promo', handleValidatePromo);

module.exports = {
    bookingRouter: router,
    paymentCallbacksRouter,
    stripeWebhookHandler,
    rpcDeps: {
        resolveStoreContext,
        callSimplyBook,
        fetchCompanyDetails,
        resolveDynamicAdditionalFields,
        validateRequiredIntakeFields,
        extractSlotTimesForDate,
        extractCreatedBooking,
        confirmSimplyBookBooking,
        cancelSimplyBookBooking,
        isPluginDisabledRpcError
    },
    _helpers: {
        isItemPublicAndActive,
        buildSimplyBookImageUrl,
        normalizeCategoriesList,
        detectSessionType,
        detectIsPackage,
        getAuthoritativeServicePricing,
        isIntakeFieldRequired,
        resolveDynamicAdditionalFields,
        validateRequiredIntakeFields,
        evaluatePromoCode,
        getMonthDateBounds,
        buildBookingAttemptKey,
        extractCreatedBooking
    }
};
