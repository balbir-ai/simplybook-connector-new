const axios = require('axios');

const SIMPLYBOOK_REST_V2_URL = 'https://user-api-v2.simplybook.me';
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

function extractV2PromoError(err, fallback = 'Invalid promo code') {
    const d = err?.response?.data;
    if (d && typeof d === 'object') {
        const nested = typeof d.data === 'object' && d.data
            ? Object.values(d.data).flat().filter(Boolean).join('; ')
            : '';
        const msg = [d.message || d.error, nested].filter(Boolean).join(': ').trim();
        if (msg) return msg;
    }
    return err?.message || fallback;
}

function formatIntakeFieldsForV2(resolvedFields = {}, intakeFields = []) {
    const metaByName = {};
    for (const f of Array.isArray(intakeFields) ? intakeFields : []) {
        if (f?.name) metaByName[String(f.name)] = f;
    }
    const out = [];
    for (const [key, val] of Object.entries(resolvedFields || {})) {
        if (key === 'promocode' || val === undefined || val === null || val === '') continue;
        const meta = metaByName[key];
        const entry = { field: key, value: val };
        if (meta?.id !== undefined && meta?.id !== null && Number.isFinite(Number(meta.id))) {
            entry.id = Number(meta.id);
        }
        out.push(entry);
    }
    return out;
}

/**
 * Validates a promo/coupon code directly against SimplyBook's native Coupons & Gift Cards
 * discount engine via Public REST API v2 (`POST /public/invoice/promotion/id/{invoiceId}`).
 * Enforces ALL actual SimplyBook rules (active status, expiry, usage limits, client type,
 * service/package restrictions, booking restrictions, taxes, and exact discount amount),
 * then IMMEDIATELY removes the promo and draft line in `finally` so zero bookings/slots
 * are held and promo usage count is never consumed during preview/validation.
 */
async function validateCouponViaPublicV2Invoice(storeConfig, clientPublicV2Token, {
    code,
    targetType = 'consultation',
    packageId = null,
    startDate = null,
    serviceId = null,
    providerId = null,
    startDateTime = null,
    count = 1,
    clientHash = null,
    additionalFields = {},
    intakeFields = [],
    basePrice = 0,
    taxAmount = 0,
    currency = 'USD'
} = {}) {
    const company = String(storeConfig?.simplybookCompanyLogin || '').trim();
    const trimmed = String(code || '').trim();
    if (!company || !clientPublicV2Token || !trimmed) {
        return { attempted: false, valid: false, error: 'Missing SimplyBook client session or promo code.' };
    }

    const canTestPackage = targetType === 'package' && Boolean(packageId);
    const canTestConsultation = targetType === 'consultation' && Boolean(serviceId && providerId && startDateTime);
    if (!canTestPackage && !canTestConsultation) {
        return { attempted: false, valid: false, error: 'Missing order context for SimplyBook coupon validation.' };
    }

    const makeHeaders = (tok) => ({
        'X-Company-Login': company,
        'X-Token': tok,
        'Content-Type': 'application/json',
        Accept: 'application/json'
    });

    let activeToken = clientPublicV2Token;
    let invoiceId = null;
    let lineId = null;
    let previewBookingIds = [];
    let appliedPromoInstanceId = null;
    let result = null;
    let cleanupSummary = {
        bookingsCreated: 0,
        bookingsCancelled: 0,
        released: true,
        cleanupError: null
    };

    try {
        // 1. Create temporary draft 'new' invoice for the authenticated client
        const invRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice`,
            {
                terms: {
                    simplybook_terms: true,
                    user_terms: true,
                    cancellation_terms: true
                }
            },
            { headers: makeHeaders(activeToken), timeout: 12000 }
        );
        invoiceId = invRes.data?.id ? String(invRes.data.id) : null;
        if (invRes.data?.token) activeToken = invRes.data.token;
        if (!invoiceId) {
            result = { attempted: true, valid: false, error: 'Could not initialize SimplyBook draft invoice for promo validation.' };
            return result;
        }

        // 2. Attach either the package or consultation line to the draft invoice
        let prePromoInvoice = null;
        if (canTestPackage) {
            const safeStart = ISO_DATE_RE.test(String(startDate || ''))
                ? String(startDate)
                : new Date().toISOString().slice(0, 10);
            const addRes = await axios.post(
                `${SIMPLYBOOK_REST_V2_URL}/public/invoice/add-package/id/${encodeURIComponent(invoiceId)}`,
                {
                    package_id: Number(packageId) || packageId,
                    start_date: safeStart
                },
                { headers: makeHeaders(activeToken), timeout: 12000 }
            );
            prePromoInvoice = addRes.data;
            const lines = Array.isArray(prePromoInvoice?.lines) ? prePromoInvoice.lines : [];
            const pkgLine = lines.find((l) => l && (l.package_id !== undefined || l.type === 'package')) || lines[0];
            if (pkgLine?.id) lineId = String(pkgLine.id);
        } else {
            const normalizedDt = String(startDateTime).trim();
            const bookRes = await axios.post(
                `${SIMPLYBOOK_REST_V2_URL}/public/booking/item`,
                {
                    invoice_id: Number(invoiceId) || invoiceId,
                    service_id: Number(serviceId) || serviceId,
                    provider_id: Number(providerId) || providerId,
                    start_datetime: normalizedDt,
                    count: Math.max(1, parseInt(count, 10) || 1),
                    is_confirmed: false,
                    additional_fields: formatIntakeFieldsForV2(additionalFields, intakeFields),
                    terms: {
                        simplybook_terms: true,
                        user_terms: true,
                        cancellation_terms: true
                    }
                },
                { headers: makeHeaders(activeToken), timeout: 15000 }
            );
            if (bookRes.data?.token) activeToken = bookRes.data.token;
            const bookingsArr = Array.isArray(bookRes.data?.bookings) ? bookRes.data.bookings : [];
            const ids = bookingsArr
                .map((b) => (b && b.id !== undefined && b.id !== null ? String(b.id).trim() : ''))
                .filter(Boolean);
            if (ids.length > 0) {
                previewBookingIds = ids;
            } else if (bookRes.data?.id !== undefined && bookRes.data?.id !== null) {
                previewBookingIds = [String(bookRes.data.id).trim()];
            }
            if (bookRes.data?.invoice) {
                prePromoInvoice = bookRes.data.invoice;
            } else {
                const invFetch = await axios.get(
                    `${SIMPLYBOOK_REST_V2_URL}/public/invoice/item/id/${encodeURIComponent(invoiceId)}`,
                    { headers: makeHeaders(activeToken), timeout: 10000 }
                ).catch(() => null);
                prePromoInvoice = invFetch?.data || null;
            }
            const lines = Array.isArray(prePromoInvoice?.lines) ? prePromoInvoice.lines : [];
            if (lines[0]?.id) lineId = String(lines[0].id);
        }

        const preAmount = Number(prePromoInvoice?.amount ?? basePrice ?? 0);
        const preLines = Array.isArray(prePromoInvoice?.lines) ? prePromoInvoice.lines : [];
        const preLinePrice = Number(preLines[0]?.price ?? basePrice ?? preAmount ?? 0);

        // 3. Apply the promo code via SimplyBook's native discount engine!
        let promoInv;
        try {
            const promoRes = await axios.post(
                `${SIMPLYBOOK_REST_V2_URL}/public/invoice/promotion/id/${encodeURIComponent(invoiceId)}`,
                { code: trimmed },
                { headers: makeHeaders(activeToken), timeout: 12000 }
            );
            promoInv = promoRes.data;
        } catch (promoErr) {
            const status = promoErr?.response?.status;
            const msg = extractV2PromoError(promoErr, 'Invalid promo code');
            if (status === 401) {
                result = {
                    attempted: true,
                    valid: false,
                    code: 'CLIENT_AUTH_REQUIRED',
                    requireClientAuth: true,
                    error: 'Your session has expired. Please sign in again to validate your promo code.'
                };
                return result;
            }
            result = {
                attempted: true,
                valid: false,
                error: msg || 'Invalid promo code'
            };
            return result;
        }

        const promoInst = Array.isArray(promoInv?.promotion_instances) && promoInv.promotion_instances.length
            ? promoInv.promotion_instances[0]
            : null;
        if (promoInst?.id) appliedPromoInstanceId = String(promoInst.id);

        const promoDef = promoInst?.promotion || {};
        const taxSum = Array.isArray(promoInv?.taxes)
            ? promoInv.taxes.reduce((s, t) => s + Number(t?.amount || 0), 0)
            : Number(taxAmount || 0);
        const postAmount = Number(promoInv?.amount ?? 0);
        const safeOrig = Number.isFinite(preLinePrice) && preLinePrice > 0 ? preLinePrice : Number(basePrice || preAmount || 0);
        const rawDiscount = promoInv?.discount !== undefined && promoInv?.discount !== null
            ? Math.abs(Number(promoInv.discount))
            : Math.max(0, Number((safeOrig + taxSum - postAmount).toFixed(2)));
        const discountAmount = Number((Number.isFinite(rawDiscount) ? rawDiscount : 0).toFixed(2));
        const finalAmount = Number(Math.max(0, Number.isFinite(postAmount) ? postAmount : (safeOrig + taxSum - discountAmount)).toFixed(2));

        const rawType = String(promoDef.discount_type || '').toLowerCase();
        const discountType = rawType.includes('percent') ? 'percentage' : 'fixed';
        const discountValue = Number(promoDef.discount ?? discountAmount);
        const resolvedCode = String(promoInst?.code || trimmed).trim();
        const resolvedTitle = String(promoDef.name || promoInst?.name || resolvedCode).trim();
        const resolvedCurrency = String(promoInv?.currency || currency || 'USD').toUpperCase();

        result = {
            attempted: true,
            valid: true,
            source: 'simplybook_public_v2',
            couponApplied: true,
            couponCode: resolvedCode,
            couponTitle: resolvedTitle,
            discountType,
            discountValue: Number.isFinite(discountValue) ? discountValue : discountAmount,
            originalPrice: Number(safeOrig.toFixed(2)),
            taxAmount: Number(taxSum.toFixed(2)),
            discountAmount,
            finalAmount,
            finalPrice: finalAmount,
            currency: resolvedCurrency,
            raw: promoInst || promoInv
        };
    } catch (err) {
        const status = err?.response?.status;
        if (status === 401) {
            result = {
                attempted: true,
                valid: false,
                code: 'CLIENT_AUTH_REQUIRED',
                requireClientAuth: true,
                error: 'Please sign in again to validate your promo code.'
            };
        } else {
            result = {
                attempted: true,
                valid: false,
                error: extractV2PromoError(err, 'Unable to validate promo code right now.')
            };
        }
    } finally {
        // 1. ALWAYS remove applied promo from draft invoice first so coupon usage count is never consumed during preview
        if (invoiceId && appliedPromoInstanceId) {
            await axios.delete(
                `${SIMPLYBOOK_REST_V2_URL}/public/invoice/promotion/id/${encodeURIComponent(invoiceId)}/instance-id/${encodeURIComponent(appliedPromoInstanceId)}`,
                { headers: makeHeaders(activeToken), timeout: 8000 }
            ).catch((e) => {
                console.warn(`[CouponV2:${company}] Failed to remove preview promo instance ${appliedPromoInstanceId}:`, extractV2PromoError(e));
            });
        }

        // 2. For consultations: UNCONDITIONALLY cancel every temporary preview booking via DELETE /public/booking/item/id/{id}.
        //    CRITICAL: NEVER call DELETE /public/invoice/line/id/{id} before cancelling the booking — in SimplyBook,
        //    removing an invoice line detaches the booking from the unpaid invoice WITHOUT cancelling it, leaving an
        //    orphaned Active booking that blocks the selected time slot!
        if (previewBookingIds.length > 0) {
            cleanupSummary.bookingsCreated = previewBookingIds.length;
            let cancelledCount = 0;
            const cancelErrors = [];

            for (const bId of previewBookingIds) {
                let cancelled = false;
                const cancelReason = 'Promo code validation preview cleanup';

                try {
                    const delRes = await axios.delete(
                        `${SIMPLYBOOK_REST_V2_URL}/public/booking/item/id/${encodeURIComponent(bId)}`,
                        {
                            headers: makeHeaders(activeToken),
                            params: { reason: cancelReason },
                            timeout: 10000
                        }
                    );
                    const st = String(delRes?.data?.status || '').toLowerCase();
                    if (!st || st === 'cancelled' || st === 'canceled') {
                        cancelled = true;
                    }
                } catch (delErr) {
                    const stCode = delErr?.response?.status;
                    if (stCode === 404) {
                        cancelled = true;
                    } else {
                        // Retry with clientHash query param if available
                        if (!cancelled && clientHash) {
                            try {
                                const retryRes = await axios.delete(
                                    `${SIMPLYBOOK_REST_V2_URL}/public/booking/item/id/${encodeURIComponent(bId)}`,
                                    {
                                        headers: makeHeaders(activeToken),
                                        params: { reason: cancelReason, hash: String(clientHash) },
                                        timeout: 10000
                                    }
                                );
                                const st = String(retryRes?.data?.status || '').toLowerCase();
                                if (!st || st === 'cancelled' || st === 'canceled') {
                                    cancelled = true;
                                }
                            } catch (retryErr) {
                                if (retryErr?.response?.status === 404) cancelled = true;
                            }
                        }

                        // Optional Admin REST v2 fallback if configured on this store
                        if (!cancelled && storeConfig?.simplybookAdminLogin && storeConfig?.simplybookAdminPassword) {
                            try {
                                const adminAuthRes = await axios.post(
                                    `${SIMPLYBOOK_REST_V2_URL}/admin/auth`,
                                    {
                                        company,
                                        login: String(storeConfig.simplybookAdminLogin).trim(),
                                        password: String(storeConfig.simplybookAdminPassword).trim()
                                    },
                                    { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 8000 }
                                );
                                const adminTok = adminAuthRes?.data?.token || adminAuthRes?.data?.access_token;
                                if (adminTok) {
                                    await axios.delete(
                                        `${SIMPLYBOOK_REST_V2_URL}/admin/bookings/${encodeURIComponent(bId)}`,
                                        { headers: makeHeaders(adminTok), timeout: 10000 }
                                    );
                                    cancelled = true;
                                }
                            } catch {}
                        }

                        if (!cancelled) {
                            const msg = extractV2PromoError(delErr, `HTTP ${stCode || 'error'}`);
                            cancelErrors.push(`booking ${bId}: ${msg}`);
                            console.error(`[CouponV2:${company}] CRITICAL: Failed to cancel preview booking ${bId} (HTTP ${stCode}):`, msg);
                        }
                    }
                }

                if (cancelled) cancelledCount += 1;
            }

            cleanupSummary.bookingsCancelled = cancelledCount;
            cleanupSummary.released = cancelledCount === previewBookingIds.length;
            if (cancelErrors.length > 0) {
                cleanupSummary.cleanupError = cancelErrors.join('; ');
            }
        } else if (canTestPackage && invoiceId && lineId) {
            // 3. For packages (no booking created): delete the temporary package line from the draft invoice
            await axios.delete(
                `${SIMPLYBOOK_REST_V2_URL}/public/invoice/line/id/${encodeURIComponent(invoiceId)}`,
                { headers: makeHeaders(activeToken), params: { invoice_line_id: Number(lineId) || lineId }, timeout: 8000 }
            ).catch(() => {});
        }
    }

    if (previewBookingIds.length > 0 && !cleanupSummary.released) {
        return {
            attempted: true,
            valid: false,
            code: 'PREVIEW_RELEASE_FAILED',
            previewCleanup: cleanupSummary,
            error: 'Could not release the temporary promo preview reservation in SimplyBook. Please check your cancellation settings or choose another slot.'
        };
    }

    if (result) {
        result.previewCleanup = cleanupSummary;
        return result;
    }
    return {
        attempted: true,
        valid: false,
        previewCleanup: cleanupSummary,
        error: 'Unable to validate promo code right now.'
    };
}

/**
 * Validates a coupon strictly and exclusively through SimplyBook APIs.
 * Prefers SimplyBook Public REST API v2 (`POST /public/invoice/promotion/id/{id}`) which
 * supports SimplyBook's modern Coupons & Gift Cards custom feature natively, with legacy
 * JSON-RPC fallback for older accounts. No connector-managed coupons.
 */
async function resolveAndValidateCoupon(storeConfig, callSimplyBookRpc, {
    code,
    targetType = 'consultation',
    serviceId = null,
    providerId = null,
    packageId = null,
    startDate = null,
    startDateTime = null,
    count = 1,
    clientData = null,
    clientPublicV2Token = null,
    clientHash = null,
    additionalFields = {},
    intakeFields = [],
    basePrice = 0,
    taxAmount = 0,
    currency = 'USD',
    diagnostics = false
} = {}) {
    const trimmed = String(code || '').trim();
    if (!trimmed) {
        return { valid: false, error: 'Missing promo code', ...(diagnostics ? { trace: [] } : {}) };
    }

    // 1. Primary: Native SimplyBook Public REST API v2 Coupons & Gift Cards validation
    if (clientPublicV2Token) {
        const v2Result = await validateCouponViaPublicV2Invoice(storeConfig, clientPublicV2Token, {
            code: trimmed,
            targetType,
            packageId,
            startDate,
            serviceId,
            providerId,
            startDateTime,
            count,
            clientHash,
            additionalFields,
            intakeFields,
            basePrice,
            taxAmount,
            currency
        });
        if (v2Result.attempted) {
            return v2Result;
        }
    }

    // 2. Fallback: Legacy SimplyBook Public JSON-RPC promo lookup (for accounts using legacy promo plugin)
    const sbLookup = await lookupSimplyBookPublicPromo(storeConfig, callSimplyBookRpc, trimmed, { diagnostics });
    if (!sbLookup.promo) {
        // When Smart Widget / Public REST v2 is configured, modern SimplyBook Coupons & Gift Cards
        // require a signed-in client session to evaluate rules against a SimplyBook draft invoice.
        if (!clientPublicV2Token && storeConfig?.simplybookWidgetApiKey) {
            return {
                valid: false,
                code: 'CLIENT_AUTH_REQUIRED',
                requireClientAuth: true,
                error: 'Please sign in to apply and validate your promo code.',
                ...(diagnostics ? { trace: sbLookup.trace } : {})
            };
        }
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
    validateCouponViaPublicV2Invoice,
    evaluateNormalizedCoupon,
    resolveAndValidateCoupon,
    clearCouponMethodCache
};
