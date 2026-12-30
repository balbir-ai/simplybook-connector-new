const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Brief per-store cache of RPC methods that returned -32601 (Method not found) or -32001 (Plugin disabled)
// so repeated lookups avoid retrying unsupported SimplyBook RPC methods on every request.
const unsupportedRpcMethodCache = new Map();
const UNSUPPORTED_TTL_MS = 5 * 60 * 1000;

function isFlagDisabled(val) {
    return val === false || val === 0 || val === '0' || val === 'false';
}

function isFlagEnabled(val) {
    return val === true || val === 1 || val === '1' || val === 'true';
}

function getMethodCacheKey(storeConfig, method) {
    return `${storeConfig?.shop || storeConfig?.simplybookCompanyLogin || 'default'}:${method}`;
}

function isMethodCachedUnsupported(storeConfig, method) {
    const key = getMethodCacheKey(storeConfig, method);
    const exp = unsupportedRpcMethodCache.get(key);
    if (!exp) return false;
    if (Date.now() > exp) {
        unsupportedRpcMethodCache.delete(key);
        return false;
    }
    return true;
}

function markMethodUnsupported(storeConfig, method, err) {
    const code = err?.rpcCode;
    const msg = String(err?.message || '');
    if (
        code === -32601 ||
        code === -32001 ||
        /method not found|plugin.*(disabled|not activated|not enabled)/i.test(msg)
    ) {
        unsupportedRpcMethodCache.set(getMethodCacheKey(storeConfig, method), Date.now() + UNSUPPORTED_TTL_MS);
    }
}

function clearCouponMethodCache() {
    unsupportedRpcMethodCache.clear();
}

function extractPromoObjectFromList(listRaw, targetCodeUpper) {
    if (!listRaw) return null;
    const items = Array.isArray(listRaw)
        ? listRaw
        : (typeof listRaw === 'object' ? Object.values(listRaw) : []);

    for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const candidates = [item.code, item.promo_code, item.promocode, item.coupon_code];
        for (const c of candidates) {
            if (c && String(c).trim().toUpperCase() === targetCodeUpper) {
                return item;
            }
        }
    }
    return null;
}

function isNonEmptyPromoObject(val) {
    if (!val || typeof val !== 'object') return false;
    if (Array.isArray(val)) return val.length > 0 && typeof val[0] === 'object' && val[0] !== null;
    return Object.keys(val).length > 0;
}

/**
 * Queries SimplyBook's official public JSON-RPC promotion/coupon APIs directly.
 * SimplyBook is the single source of truth — zero connector-managed coupons or manual duplicates.
 * Uses only the store's Company Login + API Key (no SimplyBook Admin Login/Password required).
 */
async function lookupSimplyBookPublicPromo(storeConfig, callSimplyBookRpc, code, { diagnostics = false } = {}) {
    const trimmed = String(code || '').trim();
    const upper = trimmed.toUpperCase();
    const trace = [];

    if (!trimmed || typeof callSimplyBookRpc !== 'function') {
        return { promo: null, method: null, trace };
    }

    const attempts = [
        { method: 'getPluginPromoInfoByCode', params: [trimmed], isList: false },
        { method: 'getPromocodeInfo', params: [trimmed], isList: false },
        { method: 'getPromotionList', params: [false, true, null], isList: true },
        { method: 'getPromotionList', params: [{}, 0, 100], isList: true },
        { method: 'getPromotionInstanceList', params: ['discount', true], isList: true },
        { method: 'getPromotionInstanceList', params: [null, true], isList: true }
    ];

    for (const attempt of attempts) {
        const cacheTag = `${attempt.method}:${attempt.params.length}`;
        if (!diagnostics && isMethodCachedUnsupported(storeConfig, cacheTag)) {
            trace.push({ method: attempt.method, status: 'skipped_cached_unsupported' });
            continue;
        }
        try {
            const raw = await callSimplyBookRpc(storeConfig, attempt.method, attempt.params, true);
            let matched = null;
            if (attempt.isList) {
                matched = extractPromoObjectFromList(raw, upper);
            } else if (isNonEmptyPromoObject(raw)) {
                matched = Array.isArray(raw) ? raw[0] : raw;
            }

            if (matched) {
                trace.push({ method: attempt.method, status: 'matched' });
                return { promo: matched, method: attempt.method, trace };
            }
            trace.push({ method: attempt.method, status: 'not_found' });
        } catch (err) {
            markMethodUnsupported(storeConfig, cacheTag, err);
            trace.push({
                method: attempt.method,
                status: 'error',
                rpcCode: err?.rpcCode ?? null,
                error: err?.message || 'RPC call failed'
            });
        }
    }

    return { promo: null, method: null, trace };
}

function normalizeIdArray(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val.map((v) => String(v?.id ?? v).trim()).filter(Boolean);
    if (typeof val === 'string') {
        return val.split(',').map((v) => v.trim()).filter(Boolean);
    }
    if (typeof val === 'object') {
        return Object.values(val).map((v) => String(v?.id ?? v).trim()).filter(Boolean);
    }
    return [];
}

/**
 * Evaluates a SimplyBook promotion/coupon object against a consultation or package order.
 */
function evaluateNormalizedCoupon(rawCoupon, {
    rawCode = '',
    targetType = 'consultation',
    serviceId = null,
    packageId = null,
    basePrice = 0,
    taxAmount = 0,
    currency = 'USD'
} = {}) {
    if (!rawCoupon || typeof rawCoupon !== 'object') {
        return { valid: false, error: 'Invalid promo code' };
    }

    if (isFlagDisabled(rawCoupon.is_active) || isFlagDisabled(rawCoupon.isActive)) {
        return { valid: false, error: 'This promo code is inactive' };
    }
    if (isFlagEnabled(rawCoupon.is_used) || isFlagEnabled(rawCoupon.is_expired)) {
        return { valid: false, error: 'This promo code has already been used or expired' };
    }
    if (rawCoupon.status && ['inactive', 'disabled', 'expired', 'used', 'cancelled'].includes(String(rawCoupon.status).toLowerCase())) {
        return { valid: false, error: 'This promo code is no longer active' };
    }

    const now = Date.now();
    const validFrom = rawCoupon.valid_from ?? rawCoupon.start_date ?? rawCoupon.date_from ?? null;
    const validTo = rawCoupon.valid_to ?? rawCoupon.expired_date ?? rawCoupon.expire_date ?? rawCoupon.end_date ?? rawCoupon.date_to ?? null;

    if (validFrom && !Number.isNaN(Date.parse(validFrom))) {
        const startDate = new Date(validFrom);
        if (ISO_DATE_RE.test(String(validFrom).trim())) {
            startDate.setUTCHours(0, 0, 0, 0);
        }
        if (now < startDate.getTime()) {
            return { valid: false, error: 'This promo code is not active yet' };
        }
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

    // Service eligibility
    const allowedServices = normalizeIdArray(
        rawCoupon.service_ids ?? rawCoupon.services ?? rawCoupon.events ?? rawCoupon.event_ids
    );
    if (targetType === 'consultation' && serviceId && allowedServices.length > 0) {
        if (!allowedServices.includes(String(serviceId))) {
            return { valid: false, error: 'This promo code does not apply to the selected service' };
        }
    }

    // Package eligibility
    const allowedPackages = normalizeIdArray(
        rawCoupon.package_ids ?? rawCoupon.packages
    );
    if (targetType === 'package' && packageId && allowedPackages.length > 0) {
        if (!allowedPackages.includes(String(packageId))) {
            return { valid: false, error: 'This promo code does not apply to the selected package' };
        }
    }

    // Usage limits
    const usageLimit = Number(rawCoupon.usage_limit ?? rawCoupon.max_usage ?? 0);
    const usedCount = Number(rawCoupon.used_count ?? rawCoupon.usage_count ?? 0);
    if (usageLimit > 0 && usedCount >= usageLimit) {
        return { valid: false, error: 'This promo code has reached its usage limit' };
    }

    // Minimum order amount
    const safeBase = Number.isFinite(Number(basePrice)) && Number(basePrice) >= 0 ? Number(basePrice) : 0;
    const safeTax = Number.isFinite(Number(taxAmount)) && Number(taxAmount) >= 0 ? Number(taxAmount) : 0;
    const minAmount = Number(rawCoupon.min_amount ?? 0);
    if (minAmount > 0 && safeBase < minAmount) {
        return { valid: false, error: `This promo code requires a minimum amount of ${currency} ${minAmount.toFixed(2)}` };
    }

    const rawType = String(rawCoupon.discount_type ?? rawCoupon.type ?? '').toLowerCase();
    const isPercent = rawType.includes('percent') || rawType === '%' || rawCoupon.percent !== undefined;
    const discountType = isPercent ? 'percentage' : 'fixed';
    let discountValue = parseFloat(
        rawCoupon.discount ??
        rawCoupon.percent ??
        rawCoupon.amount ??
        rawCoupon.value ??
        (String(rawCoupon.promotion_type || '').toLowerCase() === 'gift_card' ? rawCoupon.price : 0) ??
        0
    );
    if (!Number.isFinite(discountValue) || discountValue < 0) {
        discountValue = 0;
    }

    const discountAmount = isPercent
        ? Number(((safeBase * Math.min(100, discountValue)) / 100).toFixed(2))
        : Number(Math.min(safeBase, discountValue).toFixed(2));

    const finalAmount = Number(Math.max(0, safeBase + safeTax - discountAmount).toFixed(2));
    const resolvedCode = String(rawCoupon.code || rawCoupon.promo_code || rawCode || '').trim();
    const resolvedTitle = String(
        rawCoupon.title || rawCoupon.name || rawCoupon.description || resolvedCode
    ).trim();

    return {
        valid: true,
        source: 'simplybook',
        couponApplied: true,
        couponCode: resolvedCode,
        couponTitle: resolvedTitle,
        discountType,
        discountValue,
        originalPrice: Number(safeBase.toFixed(2)),
        taxAmount: Number(safeTax.toFixed(2)),
        discountAmount,
        finalAmount,
        finalPrice: finalAmount,
        currency: String(currency || 'USD').toUpperCase(),
        raw: rawCoupon
    };
}

/**
 * Validates a coupon strictly and exclusively through SimplyBook APIs.
 * No connector-managed coupon fallback — SimplyBook is the single source of truth.
 */
async function resolveAndValidateCoupon(storeConfig, callSimplyBookRpc, {
    code,
    targetType = 'consultation',
    serviceId = null,
    packageId = null,
    startDateTime = null,
    count = 1,
    clientData = null,
    basePrice = 0,
    taxAmount = 0,
    currency = 'USD',
    diagnostics = false
} = {}) {
    const trimmed = String(code || '').trim();
    if (!trimmed) {
        return { valid: false, error: 'Missing promo code', ...(diagnostics ? { trace: [] } : {}) };
    }

    const sbLookup = await lookupSimplyBookPublicPromo(storeConfig, callSimplyBookRpc, trimmed, { diagnostics });
    if (!sbLookup.promo) {
        return {
            valid: false,
            error: 'Invalid promo code',
            ...(diagnostics ? { trace: sbLookup.trace } : {})
        };
    }

    // For consultation bookings with a concrete slot, also run SimplyBook's native validatePromoCode
    // when available so SimplyBook enforces its own client/date/usage constraints directly.
    if (
        targetType === 'consultation' &&
        startDateTime &&
        serviceId &&
        typeof callSimplyBookRpc === 'function' &&
        (diagnostics || !isMethodCachedUnsupported(storeConfig, 'validatePromoCode:5'))
    ) {
        try {
            const ok = await callSimplyBookRpc(
                storeConfig,
                'validatePromoCode',
                [trimmed, startDateTime, Number(serviceId) || serviceId, count || 1, clientData || {}],
                true
            );
            if (ok === false) {
                return {
                    valid: false,
                    error: 'This promo code is not valid for the selected appointment.',
                    ...(diagnostics ? { trace: [...sbLookup.trace, { method: 'validatePromoCode', status: 'rejected' }] } : {})
                };
            }
            if (diagnostics) sbLookup.trace.push({ method: 'validatePromoCode', status: 'valid' });
        } catch (err) {
            const msg = String(err?.message || '');
            const hasRpcCode = err?.rpcCode !== undefined && err?.rpcCode !== null;
            const isUnsupported =
                !hasRpcCode ||
                err.rpcCode === -32601 ||
                err.rpcCode === -32001 ||
                /method not found|plugin.*(disabled|not activated|not enabled)/i.test(msg);
            if (isUnsupported) {
                markMethodUnsupported(storeConfig, 'validatePromoCode:5', err);
                if (diagnostics) sbLookup.trace.push({ method: 'validatePromoCode', status: 'unsupported', error: msg });
            } else {
                // SimplyBook JSON-RPC explicitly rejected the promo code (e.g. -32033 invalid, -32034 usage limit, expired)
                return {
                    valid: false,
                    error: msg.replace(/^API Error \[validatePromoCode\]:\s*/i, '') || 'Invalid promo code',
                    ...(diagnostics ? { trace: [...sbLookup.trace, { method: 'validatePromoCode', status: 'error', error: msg }] } : {})
                };
            }
        }
    }

    const evaluation = evaluateNormalizedCoupon(sbLookup.promo, {
        rawCode: trimmed,
        targetType,
        serviceId,
        packageId,
        basePrice,
        taxAmount,
        currency
    });

    if (diagnostics) {
        evaluation.simplybookMethod = sbLookup.method;
        evaluation.trace = sbLookup.trace;
    }
    return evaluation;
}

module.exports = {
    lookupSimplyBookPublicPromo,
    evaluateNormalizedCoupon,
    resolveAndValidateCoupon,
    clearCouponMethodCache
};
