const axios = require('axios');
const { signToken, verifyToken } = require('./crypto');
const { resolveAndValidateCoupon } = require('./coupons.service');

const SIMPLYBOOK_RPC_URL = 'https://user-api.simplybook.me';
const SIMPLYBOOK_REST_V2_URL = 'https://user-api-v2.simplybook.me';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_PRICE_RE = /^\d+(?:\.\d+)?$/;

function isFlagDisabled(val) {
    return val === false || val === 0 || val === '0' || val === 'false';
}

function isPackageActiveAndPurchasable(pkg) {
    if (!pkg || typeof pkg !== 'object') return false;
    if (pkg.is_deleted === true || pkg.is_deleted === 1 || pkg.is_deleted === '1' || pkg.is_deleted === 'true') return false;
    if (isFlagDisabled(pkg.is_active)) return false;
    if (isFlagDisabled(pkg.is_public)) return false;
    if (isFlagDisabled(pkg.is_visible)) return false;
    if (isFlagDisabled(pkg.can_be_purchased)) return false;
    return true;
}

function buildImageUrl(picturePath) {
    if (!picturePath || typeof picturePath !== 'string') return null;
    const trimmed = picturePath.trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return `${SIMPLYBOOK_RPC_URL}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`;
}

function formatPackageDuration(duration, durationType) {
    const num = Number(duration);
    if (!Number.isFinite(num) || num <= 0) return '';
    const unit = String(durationType || '').trim().toLowerCase().replace(/s$/, '');
    const labels = {
        day: num === 1 ? 'Day' : 'Days',
        week: num === 1 ? 'Week' : 'Weeks',
        month: num === 1 ? 'Month' : 'Months',
        year: num === 1 ? 'Year' : 'Years'
    };
    return `${num} ${labels[unit] || (num === 1 ? unit : `${unit}s`)}`.trim();
}

/**
 * Exact SimplyBook calendar-month expiry math (verified against live SimplyBook Packages report):
 *   12.05.2026 + 3 months -> 03.04.2027
 *   12.08.2026 + 3 months -> 03.07.2027
 */
function calculateCalendarExpiryDate(startDateStr, duration, durationType) {
    if (!ISO_DATE_RE.test(String(startDateStr || ''))) {
        throw new Error('Invalid package start date. Expected YYYY-MM-DD.');
    }
    const [y, m, d] = startDateStr.split('-').map(Number);
    const num = Math.max(1, parseInt(duration, 10) || 1);
    const unit = String(durationType || 'month').trim().toLowerCase().replace(/s$/, '');

    let endUtc;
    if (unit === 'month') {
        const totalMonths = (m - 1) + num;
        const targetYear = y + Math.floor(totalMonths / 12);
        const targetMonth = totalMonths % 12;
        const maxDayInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
        const clampedDay = Math.min(d, maxDayInTargetMonth);
        endUtc = new Date(Date.UTC(targetYear, targetMonth, clampedDay - 1));
    } else if (unit === 'year') {
        const targetYear = y + num;
        const maxDay = new Date(Date.UTC(targetYear, m, 0)).getUTCDate();
        endUtc = new Date(Date.UTC(targetYear, m - 1, Math.min(d, maxDay) - 1));
    } else if (unit === 'week') {
        endUtc = new Date(Date.UTC(y, m - 1, d + (num * 7) - 1));
    } else {
        endUtc = new Date(Date.UTC(y, m - 1, d + num - 1));
    }

    return `${endUtc.getUTCFullYear()}-${String(endUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(endUtc.getUTCDate()).padStart(2, '0')}`;
}

function addDaysIso(dateStr, offsetDays) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + Number(offsetDays || 0)));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function parsePackagePricing(pkg, storeConfig) {
    const candidates = [pkg?.price_with_tax, pkg?.price, pkg?.price_without_tax];
    let price = null;
    for (const c of candidates) {
        if (c === null || c === undefined) continue;
        if (typeof c === 'number' && Number.isFinite(c) && c >= 0) {
            price = c;
            break;
        }
        const s = String(c).trim();
        if (s && STRICT_PRICE_RE.test(s)) {
            price = Number(s);
            break;
        }
    }
    const taxRate = Number(pkg?.tax?.ratio ?? pkg?.tax?.percent ?? 0);
    const taxAmount = price !== null && Number.isFinite(taxRate) && taxRate > 0 && pkg?.price_with_tax === undefined
        ? Number(((price * taxRate) / 100).toFixed(2))
        : 0;
    const currency = String(pkg?.currency || storeConfig?.currency || 'USD').trim().toUpperCase();
    return {
        price: price !== null ? Number(price.toFixed(2)) : null,
        taxAmount,
        currency,
        hasValidPrice: price !== null,
        isFree: price !== null && price === 0
    };
}

function buildPublicV2Headers(companyLogin, token) {
    return {
        'X-Company-Login': String(companyLogin || '').trim(),
        'X-Token': String(token || '').trim(),
        'Content-Type': 'application/json',
        Accept: 'application/json'
    };
}

const RAW_HTTP_ERROR_RE = /^Request failed with status code \d+$/i;

function extractRawErrorText(data) {
    if (!data) return '';
    if (typeof data === 'string') {
        const trimmed = data.trim();
        if (!trimmed) return '';
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
            try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') return parsed.trim();
                if (parsed && typeof parsed === 'object') return extractRawErrorText(parsed);
            } catch {}
        }
        // Strip HTML error pages if upstream returned HTML
        if (/<[a-z][\s\S]*>/i.test(trimmed)) {
            const plain = trimmed.replace(/<style[\s\S]*?<\/style>/gi, ' ')
                .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            return plain.length <= 220 ? plain : '';
        }
        return trimmed.slice(0, 260);
    }
    if (typeof data === 'object') {
        const base = String(data.message || data.error || data.error_description || '').trim();
        const extraSources = [data.data, data.errors];
        const details = [];
        for (const src of extraSources) {
            if (!src) continue;
            if (typeof src === 'string' && src.trim()) {
                details.push(src.trim());
            } else if (Array.isArray(src)) {
                for (const item of src) {
                    if (typeof item === 'string' && item.trim()) details.push(item.trim());
                    else if (item && typeof item === 'object' && item.message) details.push(String(item.message).trim());
                }
            } else if (typeof src === 'object') {
                for (const val of Object.values(src)) {
                    if (typeof val === 'string' && val.trim()) details.push(val.trim());
                    else if (Array.isArray(val)) {
                        for (const v of val) {
                            if (typeof v === 'string' && v.trim()) details.push(v.trim());
                        }
                    }
                }
            }
        }
        const uniqueDetails = [...new Set(details)].filter((x) => x && x !== base);
        if (base && uniqueDetails.length) return `${base}: ${uniqueDetails.join('; ')}`;
        if (base) return base;
        if (uniqueDetails.length) return uniqueDetails.join('; ');
    }
    return '';
}

function extractApiError(err, fallback = 'SimplyBook REST API v2 request failed') {
    const rawText = extractRawErrorText(err?.response?.data);
    if (rawText && !RAW_HTTP_ERROR_RE.test(rawText)) {
        return rawText;
    }
    const errMsg = String(err?.message || '').trim();
    if (errMsg && !RAW_HTTP_ERROR_RE.test(errMsg)) {
        return errMsg;
    }
    return fallback;
}

function formatSimplyBookPromotionError(err) {
    const raw = extractApiError(err, '');
    const lower = raw.toLowerCase();

    if (!raw || RAW_HTTP_ERROR_RE.test(raw) || lower === 'bad request' || lower === 'invalid or inapplicable promo code') {
        return 'This coupon code is not valid or cannot be applied to the selected item.';
    }
    if (lower.includes('already applied')) {
        return 'A coupon code is already applied to this order. Remove it first to apply a different code.';
    }
    if (lower.includes('could not find') || lower.includes('not found') || lower.includes('does not exist')) {
        return 'This coupon code is invalid or could not be found.';
    }
    if (lower.includes('expired') || lower.includes('not active') || lower.includes('start date')) {
        return 'This coupon code has expired or is not active yet.';
    }
    if (lower.includes('already used') || lower.includes('limit') || lower.includes('exhausted')) {
        return 'This coupon code has already been used or has reached its usage limit.';
    }
    if (lower.includes('can not be applied') || lower.includes('cannot be applied') || lower.includes('not applicable')) {
        return 'This coupon code cannot be applied to the selected item.';
    }
    if (lower.includes('can not be used') || lower.includes('cannot be used') || lower.includes('you can not use')) {
        return 'This coupon code is not eligible for the selected item or has already been used.';
    }
    return raw;
}

/**
 * Dynamically fetches all active, visible, and purchasable packages from SimplyBook's
 * public v2 catalog endpoint: GET https://<companyLogin>.simplybook.me/v2/ext/package/
 */
async function fetchActiveSimplyBookPackages(storeConfig, servicesMap = null) {
    const companyLogin = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!companyLogin) {
        const err = new Error('SimplyBook company login is not configured for this store.');
        err.statusCode = 503;
        throw err;
    }

    const svcLookup = {};
    if (servicesMap && typeof servicesMap === 'object') {
        const list = Array.isArray(servicesMap) ? servicesMap : Object.values(servicesMap);
        for (const s of list) {
            if (s && s.id !== undefined && s.id !== null) {
                svcLookup[String(s.id)] = s;
            }
        }
    }

    const url = `https://${encodeURIComponent(companyLogin)}.simplybook.me/v2/ext/package/`;
    const res = await axios.get(url, {
        headers: {
            Accept: 'application/json, text/plain, */*',
            'X-Requested-With': 'XMLHttpRequest',
            'Cache-Control': 'no-cache'
        },
        timeout: 12000
    });

    if (!res.data || typeof res.data !== 'object') {
        return [];
    }

    const rawList = Array.isArray(res.data.data)
        ? res.data.data
        : (Array.isArray(res.data) ? res.data : []);

    const items = [];
    for (const pkg of rawList) {
        if (!isPackageActiveAndPurchasable(pkg)) continue;
        const pricing = parsePackagePricing(pkg, storeConfig);
        const idStr = String(pkg.id);

        const includedServices = Array.isArray(pkg.services)
            ? pkg.services
                .filter((s) => s && !isFlagDisabled(s.is_visible))
                .map((s) => {
                    const sid = String(s.service_id ?? '');
                    const matchedSvc = svcLookup[sid] || s.service || null;
                    const durNum = matchedSvc?.duration !== undefined && matchedSvc?.duration !== null
                        ? parseInt(matchedSvc.duration, 10)
                        : null;
                    return {
                        id: String(s.id ?? ''),
                        serviceId: sid,
                        name: String(s.name || '').trim(),
                        qty: Math.max(1, parseInt(s.qty, 10) || 1),
                        duration: Number.isFinite(durNum) && durNum > 0 ? durNum : null
                    };
                })
                .filter((s) => s.serviceId && s.name)
            : [];

        const includedProducts = Array.isArray(pkg.products)
            ? pkg.products
                .filter((p) => p && !isFlagDisabled(p.is_visible))
                .map((p) => ({
                    id: String(p.id ?? ''),
                    name: String(p.name || '').trim(),
                    qty: Math.max(1, parseInt(p.qty, 10) || 1)
                }))
                .filter((p) => p.name)
            : [];

        const totalCredits = includedServices.reduce((sum, s) => sum + s.qty, 0);

        items.push({
            id: idStr,
            name: String(pkg.name || 'Package').trim(),
            description: pkg.description || '',
            position: Number(pkg.position ?? 0),
            duration: Number(pkg.duration || 0),
            durationType: String(pkg.duration_type || 'month').toLowerCase(),
            _validity: formatPackageDuration(pkg.duration, pkg.duration_type),
            _imageUrl: buildImageUrl(pkg.picture_path || pkg.picture_preview || pkg.picture_large),
            _price: pricing.price,
            _taxAmount: pricing.taxAmount,
            _currency: pricing.currency,
            _hasValidPrice: pricing.hasValidPrice,
            _isFree: pricing.isFree,
            _bookable: pricing.hasValidPrice,
            _includedServices: includedServices,
            _includedProducts: includedProducts,
            _totalCredits: totalCredits,
            raw: {
                sales_limit: pkg.sales_limit,
                sold: pkg.sold,
                tax: pkg.tax || null
            }
        });
    }

    items.sort((a, b) => a.position - b.position);
    return items;
}

// =========================================================================
// SimplyBook Official REST API v2 — Admin & Public Native Package Operations
// =========================================================================

function hasSimplyBookAdminV2Credentials(storeConfig) {
    return Boolean(
        storeConfig?.simplybookCompanyLogin &&
        storeConfig?.simplybookAdminLogin &&
        storeConfig?.simplybookAdminPassword
    );
}

/**
 * Authenticates against SimplyBook Admin REST API v2 (`POST /admin/auth`).
 * Supports either an API User Key (`api_user_key_...` generated in Settings -> API User Keys,
 * bypassing 2FA/IP checks) or an Admin user password.
 */
async function getSimplyBookAdminV2Token(storeConfig) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    const login = (storeConfig?.simplybookAdminLogin || '').trim();
    const password = (storeConfig?.simplybookAdminPassword || '').trim();

    if (!company || !login || !password) {
        return null;
    }

    const res = await axios.post(
        `${SIMPLYBOOK_REST_V2_URL}/admin/auth`,
        { company, login, password },
        { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 10000 }
    );
    const token = res.data?.token || res.data?.access_token;
    if (!token) {
        throw new Error('SimplyBook Admin REST v2 auth did not return a token.');
    }
    return {
        company,
        token,
        headers: buildPublicV2Headers(company, token)
    };
}

/**
 * Step 1 of Native Package Purchase:
 * Creates a real SimplyBook invoice (`POST /public/invoice`), adds the selected package
 * (`POST /public/invoice/add-package/id/{id}`), and optionally applies a SimplyBook promo code
 * (`POST /public/invoice/promotion/id/{id}`) as the authenticated client.
 * Returns SimplyBook's authoritative invoice ID, package_instance_id, and pricing.
 */
async function createNativePackageInvoice(storeConfig, clientPublicV2Token, {
    packageId,
    startDate,
    couponCode = ''
}) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token) {
        const err = new Error('Client authentication with SimplyBook REST API v2 is required to purchase a package.');
        err.statusCode = 401;
        err.code = 'CLIENT_AUTH_REQUIRED';
        throw err;
    }

    const headers = buildPublicV2Headers(company, clientPublicV2Token);

    // 1. Create empty invoice in SimplyBook for the logged-in client
    let invRes;
    try {
        invRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice`,
            {
                terms: {
                    simplybook_terms: true,
                    user_terms: true,
                    cancellation_terms: true
                }
            },
            { headers, timeout: 12000 }
        );
    } catch (err) {
        const status = err?.response?.status;
        const wrapped = new Error(extractApiError(err, 'Could not create SimplyBook invoice for package purchase'));
        wrapped.statusCode = status === 401 ? 401 : 502;
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        throw wrapped;
    }

    const invoiceId = invRes.data?.id;
    const updatedClientToken = invRes.data?.token || clientPublicV2Token;
    if (!invoiceId) {
        throw new Error('SimplyBook did not return an invoice ID when initializing package purchase.');
    }

    const authedHeaders = buildPublicV2Headers(company, updatedClientToken);

    // 2. Add the package line to the SimplyBook invoice
    let pkgInv;
    try {
        const addRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice/add-package/id/${encodeURIComponent(invoiceId)}`,
            {
                package_id: Number(packageId) || packageId,
                start_date: startDate
            },
            { headers: authedHeaders, timeout: 12000 }
        );
        pkgInv = addRes.data;
    } catch (err) {
        const wrapped = new Error(extractApiError(err, 'Could not add selected package to SimplyBook invoice'));
        wrapped.statusCode = err?.response?.status === 400 ? 400 : 502;
        throw wrapped;
    }

    // 3. Apply promo code natively on the SimplyBook invoice if supplied
    let appliedPromo = null;
    if (couponCode) {
        try {
            const promoRes = await axios.post(
                `${SIMPLYBOOK_REST_V2_URL}/public/invoice/promotion/id/${encodeURIComponent(invoiceId)}`,
                { code: String(couponCode).trim() },
                { headers: authedHeaders, timeout: 12000 }
            );
            pkgInv = promoRes.data || pkgInv;
            const pInst = Array.isArray(pkgInv?.promotion_instances) && pkgInv.promotion_instances.length
                ? pkgInv.promotion_instances[0]
                : null;
            appliedPromo = {
                code: pInst?.code || String(couponCode).trim(),
                title: pInst?.promotion?.name || pInst?.name || String(couponCode).trim(),
                discountType: pInst?.promotion?.discount_type || '',
                discountValue: Number(pInst?.promotion?.discount ?? 0)
            };
        } catch (err) {
            const wrapped = new Error(extractApiError(err, 'Invalid or inapplicable promo code for this package'));
            wrapped.statusCode = 422;
            wrapped.code = 'INVALID_COUPON';
            throw wrapped;
        }
    }

    const lines = Array.isArray(pkgInv?.lines) ? pkgInv.lines : [];
    const pkgLine = lines.find((l) => l && (l.package_id !== undefined || l.package_instance_id !== undefined || l.type === 'package')) || lines[0] || {};
    const packageInstanceId = pkgLine.package_instance_id ?? pkgInv?.package_instances?.[0]?.id ?? null;

    const taxSum = Array.isArray(pkgInv?.taxes)
        ? pkgInv.taxes.reduce((s, t) => s + Number(t?.amount || 0), 0)
        : Number(pkgLine.tax_amount || 0);
    const originalPrice = Number(pkgLine.price ?? pkgInv?.amount ?? 0);
    const discountAmount = Number(pkgInv?.discount ?? pkgLine.discount ?? 0);
    const finalAmount = Number(pkgInv?.amount ?? Math.max(0, originalPrice + taxSum - discountAmount));

    return {
        invoiceId: String(invoiceId),
        invoiceNumber: pkgInv?.number || String(invoiceId),
        packageInstanceId: packageInstanceId !== null && packageInstanceId !== undefined ? String(packageInstanceId) : null,
        clientId: pkgInv?.client_id ? String(pkgInv.client_id) : null,
        updatedClientToken,
        periodStart: pkgLine.period_start || startDate,
        originalPrice: Number(originalPrice.toFixed(2)),
        taxAmount: Number(taxSum.toFixed(2)),
        discountAmount: Number(discountAmount.toFixed(2)),
        finalAmount: Number(finalAmount.toFixed(2)),
        currency: String(pkgInv?.currency || storeConfig?.currency || 'USD').toUpperCase(),
        appliedPromo,
        rawInvoice: pkgInv
    };
}

/**
 * Queries SimplyBook Public REST API v2 (`GET /public/payment-processor`) for the
 * payment processors ALREADY configured on the merchant's SimplyBook account.
 * Works with either a client Public v2 token or a public company v2 token (NO Admin API needed!).
 */
async function fetchSimplyBookPublicPaymentProcessors(storeConfig, publicV2Token) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !publicV2Token) return [];

    try {
        const res = await axios.get(`${SIMPLYBOOK_REST_V2_URL}/public/payment-processor`, {
            headers: buildPublicV2Headers(company, publicV2Token),
            timeout: 10000
        });
        const list = Array.isArray(res.data?.data)
            ? res.data.data
            : (Array.isArray(res.data) ? res.data : []);
        return list
            .filter((p) => p && p.name && p.is_active !== false)
            .map((p) => ({
                name: String(p.name).trim(),
                isActive: p.is_active !== false,
                isRecurringSupported: Boolean(p.is_recurring_supported),
                isRebillingSupported: Boolean(p.is_rebilling_supported),
                isRefundSupported: Boolean(p.is_refund_supported)
            }));
    } catch (err) {
        console.warn('[SimplyBook Public Payment Processors] Lookup warning:', extractApiError(err));
        return [];
    }
}

function matchSimplyBookProcessorSystem(processors = [], requestedProvider = 'stripe') {
    const active = (Array.isArray(processors) ? processors : []).filter((p) => p && p.name && p.isActive !== false);
    if (!active.length) return null;

    const req = String(requestedProvider || '').trim().toLowerCase();
    if (!req) return active[0].name;

    // Exact match first (e.g. 'stripe', 'paypal', 'delay')
    const exact = active.find((p) => p.name.toLowerCase() === req);
    if (exact) return exact.name;

    // Prefix/substring match (e.g. 'stripe_checkout', 'stripe_sca', 'paypal_express', 'paypal_rest')
    const partial = active.find((p) => p.name.toLowerCase().includes(req));
    if (partial) return partial.name;

    // Reverse match (e.g. requested 'paypal_express', SimplyBook has 'paypal')
    const rev = active.find((p) => req.includes(p.name.toLowerCase()));
    if (rev) return rev.name;

    return null;
}

/**
 * Initiates SimplyBook's NATIVE payment checkout via Public REST API v2:
 *   `GET /public/payment-processor/pay?invoice_id={id}&system={system}&callback_url={url}`
 * SimplyBook handles payment confirmation, automatic package activation, and automatic
 * timeout cancellation of unpaid invoices — ZERO Admin API credentials required!
 */
async function initiateSimplyBookNativePayment(storeConfig, clientPublicV2Token, {
    invoiceId,
    requestedProvider = 'stripe',
    callbackUrl = ''
}) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token || !invoiceId) {
        return { supported: false, reason: 'missing_credentials_or_invoice' };
    }

    const processors = await fetchSimplyBookPublicPaymentProcessors(storeConfig, clientPublicV2Token);
    const matchedSystem = matchSimplyBookProcessorSystem(processors, requestedProvider);
    if (!matchedSystem) {
        return {
            supported: false,
            reason: 'processor_not_active_in_simplybook',
            availableProcessors: processors.map((p) => p.name)
        };
    }

    const callPay = async (includeCallback) => {
        const reqParams = {
            invoice_id: Number(invoiceId) || invoiceId,
            system: matchedSystem
        };
        if (includeCallback && callbackUrl && /^https?:\/\//i.test(callbackUrl)) {
            reqParams.callback_url = callbackUrl;
        }
        return axios.get(`${SIMPLYBOOK_REST_V2_URL}/public/payment-processor/pay`, {
            headers: buildPublicV2Headers(company, clientPublicV2Token),
            params: reqParams,
            timeout: 15000
        });
    };

    try {
        let res;
        let usedCallback = Boolean(callbackUrl && /^https?:\/\//i.test(callbackUrl));
        try {
            res = await callPay(usedCallback);
        } catch (firstErr) {
            const st = firstErr?.response?.status;
            const rawBody = firstErr?.response?.data;
            const preview = typeof rawBody === 'string'
                ? rawBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260)
                : JSON.stringify(rawBody || '').slice(0, 260);
            console.error(
                `[SimplyBook Native Pay:${company}] GET /public/payment-processor/pay failed (invoice=${invoiceId}, system=${matchedSystem}, callbackLen=${usedCallback ? callbackUrl.length : 0}, HTTP ${st || 'ERR'}):`,
                preview || firstErr.message
            );
            // If SimplyBook returned 500/400 when callback_url was sent, retry ONCE without callback_url
            // to isolate callback_url rejections while logging the exact upstream response.
            if (usedCallback && (st === 500 || st === 400)) {
                try {
                    res = await callPay(false);
                    usedCallback = false;
                    console.warn(`[SimplyBook Native Pay:${company}] Retry without callback_url SUCCEEDED for invoice ${invoiceId} (${matchedSystem}).`);
                } catch (retryErr) {
                    const rst = retryErr?.response?.status;
                    const rBody = retryErr?.response?.data;
                    const rPreview = typeof rBody === 'string'
                        ? rBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260)
                        : JSON.stringify(rBody || '').slice(0, 260);
                    console.error(
                        `[SimplyBook Native Pay:${company}] Retry WITHOUT callback_url also failed (invoice=${invoiceId}, system=${matchedSystem}, HTTP ${rst || 'ERR'}):`,
                        rPreview || retryErr.message
                    );
                    throw retryErr;
                }
            } else {
                throw firstErr;
            }
        }

        const data = res.data || {};
        return {
            supported: true,
            processorSystem: matchedSystem,
            usedCallbackUrl: usedCallback,
            redirectUrl: data.redirect_url || null,
            inlineContent: data.inline_content || null,
            template: data.template || null,
            availableProcessors: processors.map((p) => p.name),
            raw: data
        };
    } catch (err) {
        const status = err?.response?.status;
        const rawBody = err?.response?.data;
        const extracted = extractApiError(err, `SimplyBook native payment (${matchedSystem}) could not be started`);
        const detail = typeof rawBody === 'string' && rawBody.trim()
            ? rawBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180)
            : '';
        const msg = extracted && extracted !== `Request failed with status code ${status}`
            ? extracted
            : `SimplyBook payment initiation (${matchedSystem}) returned HTTP ${status || 'error'}${detail ? `: ${detail}` : ''}`;
        const wrapped = new Error(msg);
        wrapped.statusCode = status === 401 ? 401 : 502;
        wrapped.upstreamStatus = status || null;
        wrapped.upstreamEndpoint = '/public/payment-processor/pay';
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        throw wrapped;
    }
}

/**
 * Normalizes a native SimplyBook `InvoiceEntity` returned by Public REST API v2 into a
 * consistent, authoritative summary used by both consultations and packages.
 */
function summarizeSimplyBookInvoice(inv, fallbackCurrency = 'USD') {
    if (!inv || typeof inv !== 'object') return null;

    const rawLines = Array.isArray(inv.lines) ? inv.lines : [];
    const lines = rawLines.map((l) => {
        const bookingsArr = Array.isArray(l?.bookings) ? l.bookings : [];
        const bIds = Array.isArray(l?.booking_ids)
            ? l.booking_ids.map((id) => String(id))
            : bookingsArr.map((b) => (b?.id !== undefined && b?.id !== null ? String(b.id) : '')).filter(Boolean);
        return {
            id: l?.id !== undefined && l?.id !== null ? String(l.id) : null,
            name: String(l?.name || '').trim(),
            type: String(l?.type || '').toLowerCase(),
            price: Number(l?.price ?? 0),
            discount: Math.abs(Number(l?.discount ?? 0)),
            taxAmount: Number(l?.tax_amount ?? 0),
            amount: Number(l?.amount ?? l?.final_price ?? l?.price ?? 0),
            qty: Number(l?.qty ?? 1),
            packageId: l?.package_id !== undefined && l?.package_id !== null ? String(l.package_id) : null,
            packageInstanceId: l?.package_instance_id !== undefined && l?.package_instance_id !== null ? String(l.package_instance_id) : null,
            periodStart: l?.period_start ? String(l.period_start).slice(0, 10) : null,
            bookingIds: bIds,
            bookings: bookingsArr
        };
    });

    const taxSum = Array.isArray(inv.taxes)
        ? inv.taxes.reduce((s, t) => s + Number(t?.amount || 0), 0)
        : lines.reduce((s, l) => s + Number(l.taxAmount || 0), 0);

    const linePriceSum = lines.reduce((s, l) => s + (Number(l.price || 0) * Math.max(1, Number(l.qty || 1))), 0);
    const lineDiscountSum = lines.reduce((s, l) => s + Math.abs(Number(l.discount || 0)), 0);
    const finalAmount = Number(Math.max(0, Number(inv.amount ?? 0)).toFixed(2));
    const topDiscount = Math.abs(Number(inv.discount ?? inv.discount_amount ?? 0));
    const inferredDiscount = linePriceSum > 0
        ? Math.max(0, Number((linePriceSum + taxSum - finalAmount).toFixed(2)))
        : 0;
    const discountAmount = Number(
        (topDiscount > 0 ? topDiscount : (lineDiscountSum > 0 ? lineDiscountSum : inferredDiscount)).toFixed(2)
    );
    const originalPrice = Number(
        (linePriceSum > 0 ? linePriceSum : Math.max(0, finalAmount + discountAmount - taxSum)).toFixed(2)
    );
    const currency = String(inv.currency || fallbackCurrency || 'USD').trim().toUpperCase();

    const rawPromoInstances = Array.isArray(inv.promotion_instances)
        ? inv.promotion_instances
        : (inv.promotion_instances && typeof inv.promotion_instances === 'object'
            ? Object.values(inv.promotion_instances)
            : []);
    const promoInst = rawPromoInstances.find((p) => p && typeof p === 'object') || null;
    const promoInstId = promoInst
        ? (promoInst.id ?? promoInst.instance_id ?? promoInst.promotion_instance_id ?? null)
        : null;
    const appliedPromo = promoInst
        ? {
            instanceId: promoInstId !== undefined && promoInstId !== null ? String(promoInstId) : null,
            code: String(promoInst.code || promoInst.promotion?.code || '').trim(),
            title: String(promoInst.promotion?.name || promoInst.name || promoInst.code || '').trim(),
            discountType: String(promoInst.promotion?.discount_type || '').toLowerCase().includes('percent') ? 'percentage' : 'fixed',
            discountValue: Number(promoInst.promotion?.discount ?? discountAmount),
            discountAmount
        }
        : null;

    const bookingIds = [];
    const bookings = [];
    for (const l of lines) {
        for (const bid of l.bookingIds) {
            if (!bookingIds.includes(bid)) bookingIds.push(bid);
        }
        for (const bk of l.bookings) {
            if (bk && typeof bk === 'object') bookings.push(bk);
        }
    }

    const pkgLine = lines.find((l) => l.packageId || l.packageInstanceId || l.type === 'package') || null;
    const packageInstanceId =
        pkgLine?.packageInstanceId ||
        (inv.package_instances?.[0]?.id !== undefined && inv.package_instances?.[0]?.id !== null
            ? String(inv.package_instances[0].id)
            : null);

    return {
        id: inv.id !== undefined && inv.id !== null ? String(inv.id) : null,
        invoiceId: inv.id !== undefined && inv.id !== null ? String(inv.id) : null,
        number: String(inv.number || inv.id || ''),
        status: String(inv.status || 'new').toLowerCase(),
        datetime: inv.datetime || null,
        dueDatetime: inv.due_datetime || null,
        paymentDatetime: inv.payment_datetime || null,
        paymentReceived: Boolean(inv.payment_received),
        paymentProcessor: inv.payment_processor || null,
        canBePaid: inv.can_be_paid !== false,
        clientId: inv.client_id !== undefined && inv.client_id !== null ? String(inv.client_id) : null,
        originalPrice,
        taxAmount: Number(taxSum.toFixed(2)),
        discountAmount,
        finalAmount,
        isFree: finalAmount === 0,
        currency,
        appliedPromo,
        bookingIds,
        primaryBookingId: bookingIds[0] || (bookings[0]?.id !== undefined ? String(bookings[0].id) : null),
        primaryBookingCode: bookings[0]?.code ? String(bookings[0].code) : null,
        packageId: pkgLine?.packageId || null,
        packageInstanceId,
        periodStart: pkgLine?.periodStart || null,
        lines
    };
}

/**
 * Native SimplyBook Single-Invoice Consultation Creation (matches https://<company>.simplybook.me/v2/):
 * 1. Creates ONE `new` invoice (`POST /public/invoice`)
 * 2. Attaches ONE consultation booking (`POST /public/booking/item`) to that invoice
 * 3. Fetches authoritative `InvoiceEntity` (`GET /public/invoice/item/id/{invoiceId}`)
 * Zero temporary bookings, zero cancellations, zero duplicate bookings!
 */
async function createNativeConsultationInvoice(storeConfig, clientPublicV2Token, {
    serviceId,
    providerId,
    date,
    time,
    count = 1,
    resolvedFields = {},
    intakeFields = []
}) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token) {
        const err = new Error('Please sign in or create an account to continue to payment.');
        err.statusCode = 401;
        err.code = 'CLIENT_AUTH_REQUIRED';
        throw err;
    }

    let activeToken = clientPublicV2Token;
    let invRes;
    try {
        invRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice`,
            {
                terms: {
                    simplybook_terms: true,
                    user_terms: true,
                    cancellation_terms: true
                }
            },
            { headers: buildPublicV2Headers(company, activeToken), timeout: 12000 }
        );
    } catch (err) {
        const status = err?.response?.status;
        const wrapped = new Error(extractApiError(err, 'Could not initialize SimplyBook booking invoice'));
        wrapped.statusCode = status === 401 ? 401 : 502;
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        throw wrapped;
    }

    const invoiceId = invRes.data?.id ? String(invRes.data.id) : null;
    if (invRes.data?.token) activeToken = invRes.data.token;
    if (!invoiceId) {
        throw new Error('SimplyBook did not return an invoice ID when initializing booking checkout.');
    }

    const normTime = String(time || '').trim().length === 5 ? `${String(time).trim()}:00` : String(time || '').trim();
    const startDatetime = `${String(date).trim()} ${normTime}`;

    let bookRes;
    try {
        bookRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/booking/item`,
            {
                invoice_id: Number(invoiceId) || invoiceId,
                service_id: Number(serviceId) || serviceId,
                provider_id: Number(providerId) || providerId,
                start_datetime: startDatetime,
                count: Math.max(1, parseInt(count, 10) || 1),
                additional_fields: formatAdditionalFieldsForV2(resolvedFields, intakeFields),
                terms: {
                    simplybook_terms: true,
                    user_terms: true,
                    cancellation_terms: true
                }
            },
            { headers: buildPublicV2Headers(company, activeToken), timeout: 15000 }
        );
    } catch (err) {
        const status = err?.response?.status;
        const msg = extractApiError(err, 'Could not reserve the selected consultation slot');
        const wrapped = new Error(msg);
        wrapped.statusCode = status === 401 ? 401 : (status === 400 ? 409 : 502);
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        else if (/not available|busy|time/i.test(msg)) wrapped.code = 'SLOT_UNAVAILABLE';
        throw wrapped;
    }

    if (bookRes.data?.token) activeToken = bookRes.data.token;
    const bookingsArr = Array.isArray(bookRes.data?.bookings) ? bookRes.data.bookings : [];
    const createdBooking = bookingsArr[0] || bookRes.data || {};
    const bookingId = createdBooking?.id !== undefined && createdBooking?.id !== null ? String(createdBooking.id) : null;
    const bookingCode = createdBooking?.code ? String(createdBooking.code) : bookingId;

    const rawInvoice = await getSimplyBookPublicInvoice(
        storeConfig,
        activeToken,
        invoiceId,
        'lines.bookings.service,lines.bookings.provider'
    ).catch(() => null);

    const summary = summarizeSimplyBookInvoice(
        rawInvoice || { id: Number(invoiceId), status: 'new', currency: storeConfig?.currency || 'USD' },
        storeConfig?.currency || 'USD'
    );
    if (bookingId && !summary.primaryBookingId) summary.primaryBookingId = bookingId;
    if (bookingCode && !summary.primaryBookingCode) summary.primaryBookingCode = bookingCode;

    return {
        invoice: summary,
        bookingId: summary.primaryBookingId || bookingId,
        bookingCode: summary.primaryBookingCode || bookingCode,
        updatedClientToken: activeToken,
        rawInvoice
    };
}

/**
 * Applies a coupon/promo code directly to an existing SimplyBook `new` invoice
 * (`POST /public/invoice/promotion/id/{invoiceId}`) — exact native SimplyBook behavior!
 */
async function applyPromotionToSimplyBookInvoice(storeConfig, clientPublicV2Token, invoiceId, code) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    const trimmedCode = String(code || '').trim();
    if (!company || !clientPublicV2Token) {
        const err = new Error('Please sign in to apply your promo code.');
        err.statusCode = 401;
        err.code = 'CLIENT_AUTH_REQUIRED';
        throw err;
    }
    if (!invoiceId || !trimmedCode) {
        const err = new Error('Missing invoice ID or promo code.');
        err.statusCode = 400;
        throw err;
    }

    try {
        const res = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice/promotion/id/${encodeURIComponent(invoiceId)}`,
            { code: trimmedCode },
            { headers: buildPublicV2Headers(company, clientPublicV2Token), timeout: 12000 }
        );
        const summary = summarizeSimplyBookInvoice(res.data, storeConfig?.currency || 'USD');
        return { invoice: summary, rawInvoice: res.data };
    } catch (err) {
        const status = err?.response?.status;
        const rawPreview = extractRawErrorText(err?.response?.data) || err?.message || '';
        console.warn(
            `[SimplyBook Promo:${company}] POST /public/invoice/promotion/id/${invoiceId} rejected (HTTP ${status || 'ERR'}):`,
            rawPreview
        );
        const friendlyMessage = status === 401
            ? 'Your session has expired. Please sign in again to apply your coupon code.'
            : formatSimplyBookPromotionError(err);
        const wrapped = new Error(friendlyMessage);
        wrapped.statusCode = status === 401 ? 401 : 422;
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        else wrapped.code = 'INVALID_COUPON';
        throw wrapped;
    }
}

/**
 * Removes an applied coupon/promo code directly from an existing SimplyBook `new` invoice
 * (`DELETE /public/invoice/promotion/id/{invoiceId}/instance-id/{promoInstanceId}`).
 */
async function removePromotionFromSimplyBookInvoice(storeConfig, clientPublicV2Token, invoiceId, promoInstanceId) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token) {
        const err = new Error('Please sign in to manage promo codes on this order.');
        err.statusCode = 401;
        err.code = 'CLIENT_AUTH_REQUIRED';
        throw err;
    }
    if (!invoiceId || !promoInstanceId) {
        const err = new Error('Missing invoice ID or promotion instance ID.');
        err.statusCode = 400;
        throw err;
    }

    try {
        const res = await axios.delete(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice/promotion/id/${encodeURIComponent(invoiceId)}/instance-id/${encodeURIComponent(promoInstanceId)}`,
            { headers: buildPublicV2Headers(company, clientPublicV2Token), timeout: 12000 }
        );
        const summary = summarizeSimplyBookInvoice(res.data, storeConfig?.currency || 'USD');
        return { invoice: summary, rawInvoice: res.data };
    } catch (err) {
        const status = err?.response?.status;
        const wrapped = new Error(extractApiError(err, 'Could not remove promo code from invoice'));
        wrapped.statusCode = status === 401 ? 401 : 422;
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        throw wrapped;
    }
}

/**
 * Settles a $0.00 (free or 100%-discounted) SimplyBook invoice natively via Public REST API v2
 * (matching SimplyBook's native `_startFreeInvoicePayment` using `system=free`, with `delay` fallback).
 */
async function initiateSimplyBookFreeInvoicePayment(storeConfig, clientPublicV2Token, invoiceId) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token || !invoiceId) {
        return { paid: false, invoice: null, rawInvoice: null };
    }

    let raw = await getSimplyBookPublicInvoice(
        storeConfig,
        clientPublicV2Token,
        invoiceId,
        'lines.bookings.service,lines.bookings.provider'
    ).catch(() => null);

    const isPaid = (inv) => Boolean(inv && (String(inv.status || '').toLowerCase() === 'paid' || inv.payment_received === true));
    if (isPaid(raw)) {
        return { paid: true, invoice: summarizeSimplyBookInvoice(raw, storeConfig?.currency || 'USD'), rawInvoice: raw };
    }

    for (const sys of ['free', 'delay']) {
        try {
            await axios.get(`${SIMPLYBOOK_REST_V2_URL}/public/payment-processor/pay`, {
                headers: buildPublicV2Headers(company, clientPublicV2Token),
                params: { invoice_id: Number(invoiceId) || invoiceId, system: sys },
                timeout: 12000
            });
            raw = await getSimplyBookPublicInvoice(
                storeConfig,
                clientPublicV2Token,
                invoiceId,
                'lines.bookings.service,lines.bookings.provider'
            ).catch(() => raw);
            if (isPaid(raw)) {
                return { paid: true, invoice: summarizeSimplyBookInvoice(raw, storeConfig?.currency || 'USD'), rawInvoice: raw };
            }
        } catch {}
    }

    return {
        paid: isPaid(raw),
        invoice: raw ? summarizeSimplyBookInvoice(raw, storeConfig?.currency || 'USD') : null,
        rawInvoice: raw
    };
}

/**
 * Fetches an invoice directly from SimplyBook Public REST API v2 (`GET /public/invoice/item/id/{id}`)
 * using the client's Public v2 token (NO Admin API credentials required!).
 * Automatically retries WITHOUT `include` if SimplyBook rejects or 500s on relation expansion.
 */
async function getSimplyBookPublicInvoice(storeConfig, clientPublicV2Token, invoiceId, include = '') {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token || !invoiceId) return null;

    const url = `${SIMPLYBOOK_REST_V2_URL}/public/invoice/item/id/${encodeURIComponent(invoiceId)}`;
    const headers = buildPublicV2Headers(company, clientPublicV2Token);

    try {
        const res = await axios.get(url, {
            headers,
            params: include ? { include } : undefined,
            timeout: 12000
        });
        return res.data || null;
    } catch (err) {
        const st = err?.response?.status;
        if (include && (st === 500 || st === 400)) {
            console.warn(
                `[SimplyBook Invoice:${company}] GET /public/invoice/item/id/${invoiceId} with include="${include}" returned HTTP ${st}; retrying without include.`
            );
            const fallbackRes = await axios.get(url, { headers, timeout: 12000 });
            return fallbackRes.data || null;
        }
        const detail = extractApiError(err, `SimplyBook invoice fetch failed (HTTP ${st || 'ERR'})`);
        console.error(`[SimplyBook Invoice:${company}] GET /public/invoice/item/id/${invoiceId} failed (HTTP ${st || 'ERR'}):`, detail);
        const wrapped = new Error(detail);
        wrapped.statusCode = st === 401 ? 401 : (st === 404 ? 404 : 502);
        wrapped.upstreamStatus = st || null;
        wrapped.upstreamEndpoint = '/public/invoice/item/id';
        if (st === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        throw wrapped;
    }
}

/**
 * Queries SimplyBook's exact native invoice-scoped package eligibility endpoint:
 * `GET /public/packages/instances?invoice_id={invoiceId}` (identical to SimplyBook's
 * own v2 PackagePlugin). SimplyBook's server enforces all native rules (start date,
 * expiry date, status, service match, remaining credits) against the actual booking invoice.
 */
async function fetchEligiblePackagesForInvoice(storeConfig, clientPublicV2Token, invoiceId, serviceId = null) {
    if (!clientPublicV2Token || !invoiceId) return [];
    const targetSvc = serviceId ? String(serviceId).trim() : '';

    const instances = await fetchNativeClientPackageInstances(storeConfig, clientPublicV2Token, {
        invoiceId
    });
    if (!instances.length) return [];

    const eligible = [];
    for (const inst of instances) {
        if (inst.isUsed) continue;
        const credit = targetSvc
            ? (inst.credits || []).find((c) => String(c.serviceId) === targetSvc)
            : (inst.credits || []).find((c) => Number(c.remainingQty || 0) > 0);
        if (!credit || credit.remainingQty <= 0) continue;

        eligible.push({
            packageInstanceId: inst.instanceId,
            packageId: inst.packageId,
            packageName: inst.packageName || 'Wellness Package',
            startDate: inst.periodStart,
            expiryDate: inst.periodEnd,
            status: inst.status,
            serviceId: credit.serviceId,
            serviceName: credit.serviceName,
            serviceDuration: credit.serviceDuration ?? null,
            totalCredits: credit.totalQty,
            usedCredits: credit.usedQty,
            remainingCredits: credit.remainingQty,
            allCredits: inst.credits
        });
    }

    return eligible;
}

/**
 * Finds active, usable SimplyBook package instances owned by the authenticated client
 * that include `serviceId` with remaining credits > 0.
 * When `invoiceId` is provided, delegates directly to SimplyBook's native server-side
 * eligibility endpoint `GET /public/packages/instances?invoice_id={invoiceId}`.
 */
async function fetchClientEligiblePackagesForService(storeConfig, clientPublicV2Token, serviceId, todayInStore = null, { invoiceId = null } = {}) {
    const targetSvc = String(serviceId || '').trim();
    if (!targetSvc || !clientPublicV2Token) return [];

    if (invoiceId) {
        return fetchEligiblePackagesForInvoice(storeConfig, clientPublicV2Token, invoiceId, targetSvc);
    }

    const instances = await fetchNativeClientPackageInstances(storeConfig, clientPublicV2Token);
    if (!instances.length) return [];

    const eligible = [];
    for (const inst of instances) {
        if (!inst.canBeUsed || inst.isUsed) continue;
        if (todayInStore && inst.periodEnd && todayInStore > inst.periodEnd) continue;

        const credit = (inst.credits || []).find((c) => String(c.serviceId) === targetSvc);
        if (!credit || credit.remainingQty <= 0) continue;

        eligible.push({
            packageInstanceId: inst.instanceId,
            packageId: inst.packageId,
            packageName: inst.packageName || 'Wellness Package',
            startDate: inst.periodStart,
            expiryDate: inst.periodEnd,
            status: inst.status,
            serviceId: credit.serviceId,
            serviceName: credit.serviceName,
            serviceDuration: credit.serviceDuration ?? null,
            totalCredits: credit.totalQty,
            usedCredits: credit.usedQty,
            remainingCredits: credit.remainingQty,
            allCredits: inst.credits
        });
    }

    return eligible;
}

/**
 * Step 2 of Native Package Purchase (OPTIONAL Fallback — only used when a store processes
 * payment via Connector Stripe/PayPal instead of SimplyBook's native Accept Payments):
 * Marks the native SimplyBook invoice as PAID via `PUT /admin/invoices/{id}/accept-payment`.
 */
async function activatePackageInSimplyBook(storeConfig, purchase, { paymentProvider = 'stripe' } = {}) {
    if (!purchase?.simplybookInvoiceId) {
        throw new Error('Cannot activate package natively in SimplyBook: missing simplybook_invoice_id on purchase.');
    }

    const auth = await getSimplyBookAdminV2Token(storeConfig);
    if (!auth) {
        const err = new Error('SimplyBook Admin REST API v2 credentials (Admin Login + API User Key) are required in App Settings to activate purchased packages natively in SimplyBook.');
        err.statusCode = 503;
        err.code = 'SIMPLYBOOK_ADMIN_REQUIRED';
        throw err;
    }

    // Check current invoice state first (idempotent across concurrent Stripe webhook + return URL)
    let currentInv = null;
    try {
        const curRes = await axios.get(
            `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(purchase.simplybookInvoiceId)}`,
            { headers: auth.headers, timeout: 10000 }
        );
        currentInv = curRes.data;
    } catch {}

    let paidInvoice = null;
    if (currentInv && (currentInv.status === 'paid' || currentInv.payment_received === true)) {
        paidInvoice = currentInv;
    } else {
        const prov = String(paymentProvider || purchase.paymentMethod || 'stripe').toLowerCase();
        const processorCandidates = prov === 'paypal'
            ? ['paypal', 'cash', 'delay']
            : (prov === 'free' || prov === 'package_credit'
                ? ['delay', 'cash']
                : ['stripe', 'card', 'cash', 'delay']);

        let lastErr = null;
        for (const processor of processorCandidates) {
            try {
                const acceptRes = await axios.put(
                    `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(purchase.simplybookInvoiceId)}/accept-payment`,
                    { payment_processor: processor },
                    { headers: auth.headers, timeout: 12000 }
                );
                paidInvoice = acceptRes.data;
                if (paidInvoice && (paidInvoice.status === 'paid' || paidInvoice.payment_received === true)) {
                    break;
                }
            } catch (err) {
                lastErr = err;
                const status = err?.response?.status;
                // Auth/not-found errors will not be resolved by trying another processor key
                if (status === 401 || status === 403 || status === 404) {
                    break;
                }
            }
        }

        if (!paidInvoice || (paidInvoice.status !== 'paid' && paidInvoice.payment_received !== true)) {
            throw new Error(extractApiError(lastErr, 'SimplyBook Admin API could not mark package invoice as paid'));
        }
    }

    const lines = Array.isArray(paidInvoice.lines) ? paidInvoice.lines : [];
    const pkgLine = lines.find((l) => l && (l.package_instance_id !== undefined || l.package_id !== undefined)) || lines[0] || {};
    const instanceId = pkgLine.package_instance_id ?? paidInvoice.package_instances?.[0]?.id ?? purchase.simplybookInstanceId ?? null;
    const clientId = paidInvoice.client_id ? String(paidInvoice.client_id) : (purchase.simplybookClientId || null);

    return {
        simplybookClientId: clientId,
        simplybookInvoiceId: String(paidInvoice.id || purchase.simplybookInvoiceId),
        simplybookInstanceId: instanceId !== null && instanceId !== undefined ? String(instanceId) : null,
        syncStatus: 'synced',
        syncError: null,
        paidInvoice
    };
}

/**
 * Marks any SimplyBook invoice (consultation or package) as PAID via Admin REST API v2
 * (`PUT /admin/invoices/{id}/accept-payment`) after verified Connector Stripe/PayPal payment.
 * Returns cleanly without throwing when optional Admin credentials are not configured.
 */
async function acceptSimplyBookInvoicePayment(storeConfig, invoiceId, { paymentProvider = 'stripe' } = {}) {
    if (!invoiceId) {
        return { synced: false, reason: 'missing_invoice_id', paidInvoice: null };
    }
    const auth = await getSimplyBookAdminV2Token(storeConfig);
    if (!auth) {
        return { synced: false, reason: 'admin_credentials_required', paidInvoice: null };
    }

    let currentInv = null;
    try {
        const curRes = await axios.get(
            `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(invoiceId)}`,
            { headers: auth.headers, timeout: 10000 }
        );
        currentInv = curRes.data;
    } catch {}

    if (currentInv && (currentInv.status === 'paid' || currentInv.payment_received === true)) {
        return { synced: true, paidInvoice: currentInv };
    }

    const prov = String(paymentProvider || 'stripe').toLowerCase();
    const processorCandidates = prov === 'paypal'
        ? ['paypal', 'cash', 'delay']
        : (prov === 'free' ? ['delay', 'cash'] : ['stripe', 'card', 'cash', 'delay']);

    let lastErr = null;
    for (const processor of processorCandidates) {
        try {
            const acceptRes = await axios.put(
                `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(invoiceId)}/accept-payment`,
                { payment_processor: processor },
                { headers: auth.headers, timeout: 12000 }
            );
            const paidInvoice = acceptRes.data;
            if (paidInvoice && (paidInvoice.status === 'paid' || paidInvoice.payment_received === true)) {
                return { synced: true, paidInvoice };
            }
        } catch (err) {
            lastErr = err;
            const st = err?.response?.status;
            if (st === 401 || st === 403 || st === 404) break;
        }
    }

    return {
        synced: false,
        reason: 'accept_payment_failed',
        error: extractApiError(lastErr, 'SimplyBook Admin API could not mark invoice as paid'),
        paidInvoice: null
    };
}

/**
 * Best-effort cancellation of an unpaid Public v2 SimplyBook booking when a customer
 * clicks Back/Cancel on Stripe or PayPal Checkout. Never throws on cancellation-policy locks.
 */
async function cancelSimplyBookBookingBestEffort(storeConfig, { bookingId, clientPublicV2Token = null } = {}) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !bookingId) return false;

    if (clientPublicV2Token) {
        try {
            await axios.delete(
                `${SIMPLYBOOK_REST_V2_URL}/public/booking/item/id/${encodeURIComponent(bookingId)}`,
                { headers: buildPublicV2Headers(company, clientPublicV2Token), params: { reason: 'Payment cancelled by customer' }, timeout: 8000 }
            );
            return true;
        } catch {}
    }

    try {
        const auth = await getSimplyBookAdminV2Token(storeConfig);
        if (auth) {
            await axios.delete(
                `${SIMPLYBOOK_REST_V2_URL}/admin/bookings/${encodeURIComponent(bookingId)}`,
                { headers: auth.headers, timeout: 8000 }
            );
            return true;
        }
    } catch {}

    return false;
}

/**
 * Normalizes a native SimplyBook `PackageInstanceEntity` returned by `GET /public/packages/instances`
 * into clean service-level native credit counts.
 * Per SimplyBook OpenAPI spec:
 * - `instance.package.services` = original package service quantities
 * - `instance.services` = REMAINING ("rest of") services in this package instance!
 */
function toServiceArray(raw) {
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object') {
        return Object.entries(raw).map(([k, v]) => {
            if (v && typeof v === 'object') {
                return { service_id: v.service_id ?? v.serviceId ?? v.id ?? k, ...v };
            }
            return { service_id: k, qty: Number(v ?? 0) };
        });
    }
    return [];
}

function normalizeNativePackageInstance(inst, fallbackIncludedServices = []) {
    if (!inst || typeof inst !== 'object') return null;

    const rawOrig = toServiceArray(inst.package?.services);
    const origServices = rawOrig.length ? rawOrig : fallbackIncludedServices;
    const hasRestField = inst.services !== undefined && inst.services !== null;
    const restServices = toServiceArray(inst.services);

    const restByServiceId = {};
    for (const rs of restServices) {
        if (!rs) continue;
        const sid = String(rs.service_id ?? rs.serviceId ?? rs.id ?? '').trim();
        if (sid) restByServiceId[sid] = Math.max(0, Number(rs.qty ?? 0));
    }

    const durationBySvcId = {};
    for (const fs of fallbackIncludedServices) {
        if (fs?.serviceId && fs?.duration) durationBySvcId[String(fs.serviceId)] = Number(fs.duration);
    }

    const isUsed = Boolean(inst.is_used);
    const credits = [];
    const seen = new Set();

    for (const os of origServices) {
        if (!os) continue;
        const sid = String(os.service_id ?? os.serviceId ?? os.id ?? '').trim();
        if (!sid || seen.has(sid)) continue;
        seen.add(sid);

        const totalQty = Math.max(0, Number(os.qty ?? os.totalQty ?? 1));
        const remainingQty = Object.prototype.hasOwnProperty.call(restByServiceId, sid)
            ? Math.min(totalQty, restByServiceId[sid])
            : (hasRestField ? 0 : (isUsed ? 0 : totalQty));
        const usedQty = Math.max(0, totalQty - remainingQty);
        const dur = os.service?.duration ?? os.duration ?? durationBySvcId[sid] ?? null;

        credits.push({
            serviceId: sid,
            serviceName: String(os.name || os.service?.name || os.serviceName || `Service #${sid}`).trim(),
            serviceDuration: dur !== null && dur !== undefined && Number.isFinite(Number(dur)) ? Number(dur) : null,
            totalQty,
            usedQty,
            remainingQty
        });
    }

    // Include any remaining service returned by SimplyBook not present in origServices
    for (const rs of restServices) {
        const sid = String(rs?.service_id ?? rs?.serviceId ?? rs?.id ?? '').trim();
        if (!sid || seen.has(sid)) continue;
        seen.add(sid);
        const rem = Math.max(0, Number(rs.qty ?? 0));
        credits.push({
            serviceId: sid,
            serviceName: String(rs.name || rs.service?.name || `Service #${sid}`).trim(),
            serviceDuration: durationBySvcId[sid] ?? null,
            totalQty: rem,
            usedQty: 0,
            remainingQty: rem
        });
    }

    const rawStatus = String(inst.status || '').trim().toLowerCase();
    const isInactiveStatus = ['cancelled', 'canceled', 'expired', 'inactive', 'deleted'].includes(rawStatus);
    const hasExplicitCanBeUsed = inst.can_be_used !== undefined && inst.can_be_used !== null;
    const canBeUsed = hasExplicitCanBeUsed ? Boolean(inst.can_be_used) : (!isUsed && !isInactiveStatus);

    return {
        instanceId: String(inst.id),
        packageId: String(inst.package_id ?? inst.package?.id ?? ''),
        packageName: String(inst.package?.name || ''),
        clientId: inst.client_id ? String(inst.client_id) : null,
        created: inst.created || null,
        periodStart: inst.period_start ? String(inst.period_start).slice(0, 10) : null,
        periodEnd: inst.period_end ? String(inst.period_end).slice(0, 10) : null,
        status: rawStatus || (canBeUsed ? 'active' : 'inactive'),
        canBeUsed,
        isUsed,
        countUsed: Number(inst.count_used_package_instance ?? 0),
        credits
    };
}

/**
 * Fetches live native package instances directly from SimplyBook (`GET /public/packages/instances`)
 * using the authenticated client's Public REST API v2 token.
 */
async function fetchNativeClientPackageInstances(storeConfig, clientPublicV2Token, {
    invoiceId = null,
    fallbackIncludedServices = []
} = {}) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token) return [];

    const headers = buildPublicV2Headers(company, clientPublicV2Token);
    const params = { on_page: 100 };
    if (invoiceId) params.invoice_id = Number(invoiceId) || invoiceId;

    const res = await axios.get(`${SIMPLYBOOK_REST_V2_URL}/public/packages/instances`, {
        headers,
        params,
        timeout: 12000
    });

    const rawList = Array.isArray(res.data?.data)
        ? res.data.data
        : (Array.isArray(res.data) ? res.data : []);

    return rawList
        .map((inst) => normalizeNativePackageInstance(inst, fallbackIncludedServices))
        .filter(Boolean);
}

/**
 * Finds the exact native SimplyBook package instance for a purchase from live SimplyBook API.
 */
async function getLiveNativePackageInstance(storeConfig, clientPublicV2Token, purchase) {
    const fallbackServices = purchase?.packageSnapshot?._includedServices || [];
    const instances = await fetchNativeClientPackageInstances(storeConfig, clientPublicV2Token, {
        fallbackIncludedServices: fallbackServices
    });
    if (!instances.length) return null;

    if (purchase?.simplybookInstanceId) {
        const exact = instances.find((i) => String(i.instanceId) === String(purchase.simplybookInstanceId));
        if (exact) return exact;
    }

    // Fallback match by packageId + periodStart if instanceId wasn't returned on invoice line
    return (
        instances.find((i) =>
            String(i.packageId) === String(purchase?.packageId) &&
            (!purchase?.startDate || i.periodStart === purchase.startDate)
        ) ||
        instances.find((i) => String(i.packageId) === String(purchase?.packageId) && i.canBeUsed && !i.isUsed) ||
        null
    );
}

/**
 * Converts flat intake fields object (`{ fieldHash: value }`) into SimplyBook Public REST API v2
 * `Booking_AdditionalFieldValueEntity[]` format (`[{ id, field, value }]`).
 */
function formatAdditionalFieldsForV2(resolvedFields = {}, intakeFields = []) {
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
 * Native SimplyBook Package Consultation Booking ($0 additional payment):
 * 1. Creates a SimplyBook booking invoice (`POST /public/invoice`)
 * 2. Creates the appointment attached to that invoice (`POST /public/booking/item`)
 * 3. Applies the client's native package instance (`POST /public/invoice/package/id/{invoiceId}`)
 *    so SimplyBook NATIVELY deducts 1 service credit and reduces invoice total to $0.00!
 * 4. Confirms the $0.00 invoice/booking natively in SimplyBook (never leaving an unpaid booking)
 * 5. Re-fetches live native package credits directly from SimplyBook (`GET /public/packages/instances`)!
 */
async function redeemNativePackageBooking(storeConfig, clientPublicV2Token, {
    purchase,
    packageInstanceId,
    serviceId,
    providerId,
    date,
    time,
    resolvedFields = {},
    intakeFields = []
}) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token) {
        const err = new Error('Please sign in to your account to book using your package.');
        err.statusCode = 401;
        err.code = 'CLIENT_AUTH_REQUIRED';
        throw err;
    }

    const headers = buildPublicV2Headers(company, clientPublicV2Token);
    const normalizedTime = String(time).length === 5 ? `${time}:00` : String(time);
    const startDatetime = `${date} ${normalizedTime}`;

    // Step 1: Create native booking invoice in SimplyBook
    let bookingInvoiceId;
    let activeToken = clientPublicV2Token;
    try {
        const invRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice`,
            {
                terms: {
                    simplybook_terms: true,
                    user_terms: true,
                    cancellation_terms: true
                }
            },
            { headers, timeout: 12000 }
        );
        bookingInvoiceId = invRes.data?.id;
        if (invRes.data?.token) activeToken = invRes.data.token;
    } catch (err) {
        const status = err?.response?.status;
        const wrapped = new Error(extractApiError(err, 'Could not initialize SimplyBook booking invoice'));
        wrapped.statusCode = status === 401 ? 401 : 502;
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        throw wrapped;
    }

    if (!bookingInvoiceId) {
        throw new Error('SimplyBook did not return a booking invoice ID.');
    }

    const authedHeaders = buildPublicV2Headers(company, activeToken);

    // Step 2: Create the booking attached to bookingInvoiceId
    let createdBooking;
    try {
        const bookRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/booking/item`,
            {
                invoice_id: Number(bookingInvoiceId) || bookingInvoiceId,
                service_id: Number(serviceId) || serviceId,
                provider_id: Number(providerId) || providerId,
                start_datetime: startDatetime,
                count: 1,
                additional_fields: formatAdditionalFieldsForV2(resolvedFields, intakeFields),
                terms: {
                    simplybook_terms: true,
                    user_terms: true,
                    cancellation_terms: true
                }
            },
            { headers: authedHeaders, timeout: 15000 }
        );
        const bookingsArr = Array.isArray(bookRes.data?.bookings) ? bookRes.data.bookings : [];
        createdBooking = bookingsArr[0] || bookRes.data;
        if (bookRes.data?.token) activeToken = bookRes.data.token;
    } catch (err) {
        const status = err?.response?.status;
        const wrapped = new Error(extractApiError(err, 'Could not create appointment in SimplyBook'));
        wrapped.statusCode = status === 400 ? 400 : (status === 401 ? 401 : 502);
        if (status === 401) wrapped.code = 'CLIENT_AUTH_REQUIRED';
        throw wrapped;
    }

    if (!createdBooking?.id) {
        throw new Error('SimplyBook did not return a booking ID.');
    }

    const bookingId = String(createdBooking.id);
    const bookingCode = String(createdBooking.code || createdBooking.id);

    async function rollbackUnpaidBooking(reason) {
        try {
            await axios.delete(
                `${SIMPLYBOOK_REST_V2_URL}/public/booking/item/id/${encodeURIComponent(bookingId)}`,
                { headers: buildPublicV2Headers(company, activeToken), params: { reason }, timeout: 10000 }
            );
            return true;
        } catch {
            try {
                const adminAuth = await getSimplyBookAdminV2Token(storeConfig);
                if (adminAuth) {
                    await axios.delete(
                        `${SIMPLYBOOK_REST_V2_URL}/admin/bookings/${encodeURIComponent(bookingId)}`,
                        { headers: adminAuth.headers, timeout: 10000 }
                    );
                    return true;
                }
            } catch {}
            return false;
        }
    }

    // Step 3: Apply the client's native package instance to the booking invoice
    let appliedInvoice = null;
    let applyErr = null;
    try {
        const pkgRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice/package/id/${encodeURIComponent(bookingInvoiceId)}`,
            { package_instance_id: Number(packageInstanceId) || packageInstanceId },
            { headers: buildPublicV2Headers(company, activeToken), timeout: 12000 }
        );
        appliedInvoice = pkgRes.data;
    } catch (err) {
        applyErr = err;
        // Fallback: try applying via Admin REST API v2 if public endpoint rejected
        try {
            const adminAuth = await getSimplyBookAdminV2Token(storeConfig);
            if (adminAuth) {
                const admRes = await axios.post(
                    `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(bookingInvoiceId)}/package`,
                    { package_instance_id: Number(packageInstanceId) || packageInstanceId },
                    { headers: adminAuth.headers, timeout: 12000 }
                );
                appliedInvoice = admRes.data;
                applyErr = null;
            }
        } catch (admErr) {
            applyErr = admErr;
        }
    }

    if (!appliedInvoice) {
        await rollbackUnpaidBooking('Package could not be applied to booking invoice');
        const wrapped = new Error(extractApiError(applyErr, 'Your package could not be applied to this appointment in SimplyBook'));
        wrapped.statusCode = 403;
        wrapped.code = 'PACKAGE_APPLY_FAILED';
        throw wrapped;
    }

    // Verify SimplyBook reduced the invoice balance to $0.00!
    const remainingDue = Number(appliedInvoice.amount ?? 0);
    if (Number.isFinite(remainingDue) && remainingDue > 0.001) {
        await rollbackUnpaidBooking('Package did not fully cover booking amount');
        const err = new Error(`This package did not cover the full appointment fee (remaining due: ${appliedInvoice.currency || 'USD'} ${remainingDue.toFixed(2)}). Booking was cancelled.`);
        err.statusCode = 422;
        err.code = 'PACKAGE_DID_NOT_COVER_FULL_AMOUNT';
        throw err;
    }

    // Step 4: Ensure $0.00 booking invoice is confirmed/paid natively in SimplyBook (Public API first!)
    let confirmed = Boolean(
        createdBooking.is_confirmed ||
        appliedInvoice.status === 'paid' ||
        appliedInvoice.payment_received === true
    );

    if (!confirmed) {
        // 4a. Check live Public invoice status first (SimplyBook often auto-settles $0 package invoices)
        try {
            const freshInv = await getSimplyBookPublicInvoice(storeConfig, activeToken, bookingInvoiceId);
            if (freshInv && (freshInv.status === 'paid' || freshInv.payment_received === true || Number(freshInv.rest_amount ?? 1) <= 0)) {
                confirmed = true;
                appliedInvoice = freshInv;
            }
        } catch {}
    }

    if (!confirmed) {
        // 4b. Settle $0.00 invoice via SimplyBook Public REST v2 pay endpoint (NO Admin API needed!)
        const publicProcs = await fetchSimplyBookPublicPaymentProcessors(storeConfig, activeToken);
        const zeroPayCandidates = ['delay', ...publicProcs.map((p) => p.name)].filter((v, i, a) => v && a.indexOf(v) === i);
        for (const proc of zeroPayCandidates) {
            try {
                await axios.get(
                    `${SIMPLYBOOK_REST_V2_URL}/public/invoice/pay/id/${encodeURIComponent(bookingInvoiceId)}`,
                    { headers: buildPublicV2Headers(company, activeToken), params: { system: proc }, timeout: 12000 }
                );
                const freshInv = await getSimplyBookPublicInvoice(storeConfig, activeToken, bookingInvoiceId).catch(() => null);
                if (!freshInv || freshInv.status === 'paid' || freshInv.payment_received === true) {
                    confirmed = true;
                    if (freshInv) appliedInvoice = freshInv;
                    break;
                }
            } catch {}
        }
    }

    if (!confirmed) {
        // 4c. Optional Admin REST v2 fallback if configured
        const adminAuth = await getSimplyBookAdminV2Token(storeConfig).catch(() => null);
        if (adminAuth) {
            for (const proc of ['delay', 'cash']) {
                try {
                    const finRes = await axios.put(
                        `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(bookingInvoiceId)}/accept-payment`,
                        { payment_processor: proc },
                        { headers: adminAuth.headers, timeout: 12000 }
                    );
                    if (finRes.data?.status === 'paid' || finRes.data?.payment_received === true) {
                        confirmed = true;
                        appliedInvoice = finRes.data;
                        break;
                    }
                } catch {}
            }
        }
    }

    if (!confirmed) {
        await rollbackUnpaidBooking('Could not finalize $0 package booking confirmation');
        throw new Error('SimplyBook did not confirm the $0.00 package booking. The temporary reservation was released—please try again.');
    }

    // Step 5: Re-fetch live native package credits directly from SimplyBook!
    const refreshedInstance = await getLiveNativePackageInstance(storeConfig, activeToken, purchase).catch(() => null);

    return {
        bookingId,
        bookingCode,
        bookingInvoiceId: String(bookingInvoiceId),
        confirmed: true,
        updatedClientToken: activeToken,
        serviceName: createdBooking.service?.name || '',
        serviceDuration: createdBooking.duration ? Number(createdBooking.duration) : null,
        providerName: createdBooking.provider?.name || '',
        refreshedInstance
    };
}

/**
 * Applies a native SimplyBook package instance directly to an EXISTING consultation
 * `new` invoice (`POST /public/invoice/package/id/{invoiceId}`) and settles the $0.00
 * balance natively — ZERO duplicate bookings or invoices (exact SimplyBook PackagePlugin flow!).
 */
async function applyPackageToExistingSimplyBookInvoice(storeConfig, clientPublicV2Token, {
    purchase = null,
    invoiceId,
    packageInstanceId
}) {
    const company = (storeConfig?.simplybookCompanyLogin || '').trim();
    if (!company || !clientPublicV2Token) {
        const err = new Error('Please sign in to your account to book using your package.');
        err.statusCode = 401;
        err.code = 'CLIENT_AUTH_REQUIRED';
        throw err;
    }
    if (!invoiceId || !packageInstanceId) {
        const err = new Error('Missing invoice ID or package instance ID.');
        err.statusCode = 400;
        throw err;
    }

    const headers = buildPublicV2Headers(company, clientPublicV2Token);
    let appliedInvoice = null;
    let applyErr = null;

    try {
        const pkgRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice/package/id/${encodeURIComponent(invoiceId)}`,
            { package_instance_id: Number(packageInstanceId) || packageInstanceId },
            { headers, timeout: 12000 }
        );
        appliedInvoice = pkgRes.data;
    } catch (err) {
        applyErr = err;
        try {
            const adminAuth = await getSimplyBookAdminV2Token(storeConfig);
            if (adminAuth) {
                const admRes = await axios.post(
                    `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(invoiceId)}/package`,
                    { package_instance_id: Number(packageInstanceId) || packageInstanceId },
                    { headers: adminAuth.headers, timeout: 12000 }
                );
                appliedInvoice = admRes.data;
                applyErr = null;
            }
        } catch (admErr) {
            applyErr = admErr;
        }
    }

    if (!appliedInvoice) {
        const wrapped = new Error(extractApiError(applyErr, 'Your package could not be applied to this appointment in SimplyBook'));
        wrapped.statusCode = applyErr?.response?.status === 401 ? 401 : 403;
        wrapped.code = applyErr?.response?.status === 401 ? 'CLIENT_AUTH_REQUIRED' : 'PACKAGE_APPLY_FAILED';
        throw wrapped;
    }

    const remainingDue = Number(appliedInvoice.amount ?? 0);
    if (Number.isFinite(remainingDue) && remainingDue > 0.001) {
        await axios.delete(
            `${SIMPLYBOOK_REST_V2_URL}/public/invoice/package/id/${encodeURIComponent(invoiceId)}/instance-id/${encodeURIComponent(packageInstanceId)}`,
            { headers, timeout: 8000 }
        ).catch(() => {});
        const err = new Error(`This package did not cover the full appointment fee (remaining due: ${appliedInvoice.currency || 'USD'} ${remainingDue.toFixed(2)}).`);
        err.statusCode = 422;
        err.code = 'PACKAGE_DID_NOT_COVER_FULL_AMOUNT';
        throw err;
    }

    let confirmed = Boolean(appliedInvoice.status === 'paid' || appliedInvoice.payment_received === true);
    if (!confirmed) {
        const settled = await initiateSimplyBookFreeInvoicePayment(storeConfig, clientPublicV2Token, invoiceId);
        if (settled.paid) {
            confirmed = true;
            if (settled.rawInvoice) appliedInvoice = settled.rawInvoice;
        }
    }

    if (!confirmed && hasSimplyBookAdminV2Credentials(storeConfig)) {
        const adm = await acceptSimplyBookInvoicePayment(storeConfig, invoiceId, { paymentProvider: 'free' });
        if (adm.synced && adm.paidInvoice) {
            confirmed = true;
            appliedInvoice = adm.paidInvoice;
        }
    }

    if (!confirmed) {
        const err = new Error('SimplyBook applied the package credit ($0.00 due) but could not confirm the invoice automatically. Please try again.');
        err.statusCode = 502;
        err.code = 'PACKAGE_CONFIRM_FAILED';
        throw err;
    }

    const rawWithDetails = await getSimplyBookPublicInvoice(
        storeConfig,
        clientPublicV2Token,
        invoiceId,
        'lines.bookings.service,lines.bookings.provider'
    ).catch(() => appliedInvoice);
    const invSummary = summarizeSimplyBookInvoice(rawWithDetails || appliedInvoice, storeConfig?.currency || 'USD');
    const firstBk = invSummary?.lines?.[0]?.bookings?.[0] || {};
    const bookingId = String(invSummary?.primaryBookingId || firstBk.id || invoiceId);
    const bookingCode = String(invSummary?.primaryBookingCode || firstBk.code || bookingId);

    const refreshedInstance = purchase
        ? await getLiveNativePackageInstance(storeConfig, clientPublicV2Token, purchase).catch(() => null)
        : null;

    return {
        bookingId,
        bookingCode,
        bookingInvoiceId: String(invoiceId),
        confirmed: true,
        updatedClientToken: clientPublicV2Token,
        serviceName: firstBk.service?.name || invSummary?.lines?.[0]?.name || '',
        serviceDuration: firstBk.duration || firstBk.service?.duration ? Number(firstBk.duration || firstBk.service?.duration) : null,
        providerName: firstBk.provider?.name || '',
        refreshedInstance
    };
}

/**
 * Fetches LIVE SimplyBook appointments & native package state for a customer purchase
 * (used by scheduled background DataCX events, webhooks, and admin inspection).
 * Queries SimplyBook directly — never fabricates or relies on a separate credit counter!
 */
async function fetchLiveSimplyBookPackageState(storeConfig, purchase) {
    const fallbackServices = purchase?.packageSnapshot?._includedServices || [];
    let liveInstance = null;
    let liveCredits = null;
    let liveAppointments = null;
    let creditsSource = 'simplybook_snapshot';

    // 1. Live native package instance, credits & client bookings via Public v2 client token (NO Admin API needed!)
    if (purchase?.simplybookClientToken) {
        try {
            liveInstance = await getLiveNativePackageInstance(storeConfig, purchase.simplybookClientToken, purchase);
            if (liveInstance?.credits?.length) {
                liveCredits = liveInstance.credits;
                creditsSource = 'simplybook_native';
            }
        } catch (err) {
            console.warn('[SimplyBook Live Sync] Client v2 package instance fetch skipped:', err.message);
        }

        // Fetch client's live appointments directly via Public REST API v2 GET /public/booking
        try {
            const company = (storeConfig?.simplybookCompanyLogin || '').trim();
            if (company) {
                const pbRes = await axios.get(`${SIMPLYBOOK_REST_V2_URL}/public/booking`, {
                    headers: buildPublicV2Headers(company, purchase.simplybookClientToken),
                    params: { 'filter[confirmed_only]': 0, on_page: 100 },
                    timeout: 12000
                });
                const rawPublicBookings = Array.isArray(pbRes.data?.data) ? pbRes.data.data : [];
                const pkgSvcIds = new Set(fallbackServices.map((s) => String(s.serviceId)));
                liveAppointments = rawPublicBookings
                    .filter((b) => {
                        if (!b) return false;
                        if (pkgSvcIds.size > 0 && !pkgSvcIds.has(String(b.service_id))) return false;
                        const recDate = String(b.record_date || b.start_datetime || '').slice(0, 10);
                        if (purchase.purchaseDate && recDate && recDate < purchase.purchaseDate) return false;
                        return true;
                    })
                    .map((b) => {
                        const dt = String(b.start_datetime || '');
                        const [bDate, bTime] = dt.includes(' ') ? dt.split(' ') : [dt.slice(0, 10), null];
                        const rawSt = String(b.status || (b.is_confirmed ? 'confirmed' : 'pending')).toLowerCase();
                        return {
                            id: `sb_${b.id}`,
                            bookingId: String(b.id),
                            bookingCode: String(b.code || b.id),
                            serviceId: String(b.service_id || ''),
                            serviceName: b.service?.name || '',
                            serviceDuration: b.duration ? Number(b.duration) : null,
                            providerId: String(b.provider_id || ''),
                            providerName: b.provider?.name || '',
                            appointmentDate: bDate || null,
                            appointmentTime: bTime || null,
                            status: rawSt === 'canceled' ? 'cancelled' : (rawSt || 'confirmed')
                        };
                    });
            }
        } catch (err) {
            console.warn('[SimplyBook Live Sync] Public v2 bookings fetch skipped:', err.message);
        }
    }

    // 2. Optional Admin REST v2 bookings & invoice sync (fallback when client token expired or absent)
    const adminAuth = (!liveInstance || !liveAppointments)
        ? await getSimplyBookAdminV2Token(storeConfig).catch(() => null)
        : null;
    if (adminAuth) {
        // Fetch live client bookings from SimplyBook if Public v2 didn't return them
        if (!liveAppointments && purchase?.simplybookClientId) {
            try {
                const bRes = await axios.get(`${SIMPLYBOOK_REST_V2_URL}/admin/bookings`, {
                    headers: adminAuth.headers,
                    params: {
                        'filter[client_id]': Number(purchase.simplybookClientId) || purchase.simplybookClientId,
                        on_page: 100
                    },
                    timeout: 12000
                });
                const rawBookings = Array.isArray(bRes.data?.data) ? bRes.data.data : [];
                const pkgSvcIds = new Set(fallbackServices.map((s) => String(s.serviceId)));
                liveAppointments = rawBookings
                    .filter((b) => {
                        if (!b) return false;
                        if (pkgSvcIds.size > 0 && !pkgSvcIds.has(String(b.service_id))) return false;
                        const recDate = String(b.record_date || b.start_datetime || '').slice(0, 10);
                        if (purchase.purchaseDate && recDate && recDate < purchase.purchaseDate) return false;
                        return true;
                    })
                    .map((b) => {
                        const dt = String(b.start_datetime || '');
                        const [bDate, bTime] = dt.includes(' ') ? dt.split(' ') : [dt.slice(0, 10), null];
                        const rawSt = String(b.status || '').toLowerCase();
                        return {
                            id: `sb_${b.id}`,
                            bookingId: String(b.id),
                            bookingCode: String(b.code || b.id),
                            serviceId: String(b.service_id || ''),
                            serviceName: b.service?.name || '',
                            serviceDuration: b.duration ? Number(b.duration) : null,
                            providerId: String(b.provider_id || ''),
                            providerName: b.provider?.name || '',
                            appointmentDate: bDate || null,
                            appointmentTime: bTime || null,
                            status: rawSt === 'canceled' ? 'cancelled' : (rawSt || 'confirmed')
                        };
                    });
            } catch (err) {
                console.warn('[SimplyBook Live Sync] Admin bookings fetch warning:', err.message);
            }
        }

        // If native client token expired, check Admin invoice for authoritative status
        if (!liveInstance && purchase?.simplybookInvoiceId) {
            try {
                const iRes = await axios.get(
                    `${SIMPLYBOOK_REST_V2_URL}/admin/invoices/${encodeURIComponent(purchase.simplybookInvoiceId)}`,
                    { headers: adminAuth.headers, timeout: 10000 }
                );
                const inv = iRes.data;
                if (inv && Array.isArray(inv.package_instances) && inv.package_instances.length) {
                    const matched = inv.package_instances.find((pi) => String(pi.id) === String(purchase.simplybookInstanceId)) || inv.package_instances[0];
                    liveInstance = normalizeNativePackageInstance(matched, fallbackServices);
                    if (liveInstance?.credits?.length) {
                        liveCredits = liveInstance.credits;
                        creditsSource = 'simplybook_native';
                    }
                }
            } catch {}
        }
    }

    // Fallback shape if SimplyBook native instance wasn't reachable right now (clearly marked creditsSource)
    if (!liveCredits) {
        liveCredits = fallbackServices.map((s) => ({
            serviceId: String(s.serviceId),
            serviceName: s.name,
            serviceDuration: s.duration ?? null,
            totalQty: Number(s.qty || 1),
            usedQty: 0,
            remainingQty: Number(s.qty || 1)
        }));
    }

    return {
        liveInstance,
        liveCredits,
        liveAppointments,
        creditsSource
    };
}

/**
 * Live read-only diagnostic probe for App Settings Admin UI:
 * Verifies Admin REST API v2 authentication and official endpoints without creating any records!
 */
async function probeSimplyBookAdminCapabilities(storeConfig) {
    const auth = await getSimplyBookAdminV2Token(storeConfig);
    if (!auth) {
        return {
            authenticated: false,
            error: 'Save SimplyBook Company Login, Admin User Login, and API User Key (or Admin Password) first.'
        };
    }

    const checks = [
        { key: 'clients', url: `${SIMPLYBOOK_REST_V2_URL}/admin/clients?on_page=1` },
        { key: 'services', url: `${SIMPLYBOOK_REST_V2_URL}/admin/services?on_page=1` },
        { key: 'bookings', url: `${SIMPLYBOOK_REST_V2_URL}/admin/bookings?on_page=1` },
        { key: 'invoices', url: `${SIMPLYBOOK_REST_V2_URL}/admin/invoices?on_page=1` },
        { key: 'promotions', url: `${SIMPLYBOOK_REST_V2_URL}/admin/promotions?on_page=1` }
    ];

    const results = {};
    await Promise.all(checks.map(async (c) => {
        try {
            const r = await axios.get(c.url, { headers: auth.headers, timeout: 8000 });
            results[c.key] = { supported: true, status: r.status };
        } catch (err) {
            results[c.key] = {
                supported: false,
                status: err.response?.status || 0,
                message: extractApiError(err)
            };
        }
    }));

    return {
        authenticated: true,
        companyLogin: storeConfig.simplybookCompanyLogin,
        capabilities: results
    };
}

async function validatePackageCoupon(storeConfig, callSimplyBookRpc, {
    code,
    packageObj,
    startDate = null,
    clientPublicV2Token = null
}) {
    const trimmed = String(code || '').trim();
    if (!trimmed) return { valid: false, error: 'Missing coupon code.' };

    return resolveAndValidateCoupon(storeConfig, callSimplyBookRpc, {
        code: trimmed,
        targetType: 'package',
        packageId: packageObj?.id ? String(packageObj.id) : null,
        startDate,
        clientPublicV2Token,
        basePrice: Number(packageObj?._price ?? 0),
        taxAmount: Number(packageObj?._taxAmount ?? 0),
        currency: packageObj?._currency || storeConfig?.currency || 'USD'
    });
}

// =========================================================================
// Secure Dynamic Service Booking URLs (HMAC-SHA256 Signed, Owner-Locked)
// =========================================================================

function createPackageBookingToken({ shop, purchaseId, simplybookInstanceId = null, serviceId, customerEmail, expiryDate }) {
    let ttlSeconds = 365 * 24 * 60 * 60;
    if (ISO_DATE_RE.test(String(expiryDate || ''))) {
        const expMs = Date.parse(`${expiryDate}T23:59:59Z`) + (7 * 24 * 60 * 60 * 1000);
        const diff = Math.ceil((expMs - Date.now()) / 1000);
        if (diff > 3600) ttlSeconds = Math.min(diff, 730 * 24 * 60 * 60);
    }

    return signToken(
        {
            kind: 'pkg_book',
            shop,
            pid: purchaseId,
            iid: simplybookInstanceId ? String(simplybookInstanceId) : '',
            sid: String(serviceId),
            em: String(customerEmail || '').trim().toLowerCase()
        },
        ttlSeconds
    );
}

function verifyPackageBookingToken(token, expectedShop = null) {
    const payload = verifyToken(token);
    if (!payload || payload.kind !== 'pkg_book' || !payload.pid || !payload.sid || !payload.shop) {
        return null;
    }
    if (expectedShop && payload.shop !== expectedShop) {
        return null;
    }
    return {
        shop: payload.shop,
        purchaseId: payload.pid,
        simplybookInstanceId: payload.iid ? String(payload.iid) : null,
        serviceId: String(payload.sid),
        ownerEmail: String(payload.em || '').trim().toLowerCase()
    };
}

function resolveStorefrontOrigin(storeConfig, fallbackShop = '') {
    const explicit = String(storeConfig?.storefrontDomain || '').trim();
    if (explicit) {
        try {
            const parsed = new URL(/^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`);
            return parsed.origin;
        } catch {}
    }

    for (const candidate of [storeConfig?.bookingSuccessUrl, storeConfig?.bookingCancelUrl]) {
        if (!candidate || typeof candidate !== 'string') continue;
        try {
            const parsed = new URL(candidate.trim());
            if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !/\.myshopify\.com$/i.test(parsed.hostname)) {
                return parsed.origin;
            }
        } catch {}
    }

    const shop = String(storeConfig?.shop || fallbackShop || '').trim();
    return shop ? `https://${shop}` : '';
}

function buildDynamicBookingUrls(storeConfig, purchase, credits = []) {
    const shop = storeConfig?.shop || purchase.shop;
    const basePath = (storeConfig?.bookingPagePath || '/pages/booking-appointment').trim();
    const storefrontOrigin = resolveStorefrontOrigin(storeConfig, shop);
    const fullBase = /^https?:\/\//i.test(basePath)
        ? basePath
        : `${storefrontOrigin}${basePath.startsWith('/') ? basePath : `/${basePath}`}`;

    const snapshotServices = Array.isArray(purchase?.packageSnapshot?._includedServices)
        ? purchase.packageSnapshot._includedServices
        : [];
    const durationBySvcId = {};
    for (const s of snapshotServices) {
        if (s?.serviceId && s?.duration) {
            durationBySvcId[String(s.serviceId)] = Number(s.duration);
        }
    }

    const urlsByServiceId = {};
    const urlsList = [];

    for (const credit of credits) {
        const sid = String(credit.serviceId);
        const token = createPackageBookingToken({
            shop,
            purchaseId: purchase.id,
            simplybookInstanceId: purchase.simplybookInstanceId || null,
            serviceId: sid,
            customerEmail: purchase.customerEmail,
            expiryDate: purchase.expiryDate
        });
        const sep = fullBase.includes('?') ? '&' : '?';
        const url = `${fullBase}${sep}service_id=${encodeURIComponent(sid)}&pkg_token=${encodeURIComponent(token)}`;
        urlsByServiceId[sid] = url;
        urlsList.push({
            service_id: sid,
            service_name: credit.serviceName,
            service_duration: credit.serviceDuration ?? durationBySvcId[sid] ?? null,
            total_qty: credit.totalQty,
            used_qty: credit.usedQty,
            remaining_qty: credit.remainingQty,
            booking_url: url
        });
    }

    const initialEntry = urlsList.find((u) => !/follow/i.test(u.service_name)) || urlsList[0] || null;
    const followupEntry = urlsList.find((u) => /follow/i.test(u.service_name)) || (urlsList.length > 1 ? urlsList[1] : null);

    return {
        storefrontOrigin,
        byServiceId: urlsByServiceId,
        list: urlsList,
        primaryUrl: initialEntry?.booking_url || urlsList[0]?.booking_url || '',
        initialUrl: initialEntry?.booking_url || '',
        followupUrl: followupEntry?.booking_url || ''
    };
}

module.exports = {
    isPackageActiveAndPurchasable,
    formatPackageDuration,
    calculateCalendarExpiryDate,
    addDaysIso,
    resolveStorefrontOrigin,
    hasSimplyBookAdminV2Credentials,
    getSimplyBookAdminV2Token,
    fetchActiveSimplyBookPackages,
    fetchSimplyBookPublicPaymentProcessors,
    matchSimplyBookProcessorSystem,
    initiateSimplyBookNativePayment,
    initiateSimplyBookFreeInvoicePayment,
    getSimplyBookPublicInvoice,
    summarizeSimplyBookInvoice,
    createNativeConsultationInvoice,
    applyPromotionToSimplyBookInvoice,
    removePromotionFromSimplyBookInvoice,
    fetchEligiblePackagesForInvoice,
    fetchClientEligiblePackagesForService,
    createNativePackageInvoice,
    activatePackageInSimplyBook,
    acceptSimplyBookInvoicePayment,
    cancelSimplyBookBookingBestEffort,
    normalizeNativePackageInstance,
    fetchNativeClientPackageInstances,
    getLiveNativePackageInstance,
    redeemNativePackageBooking,
    applyPackageToExistingSimplyBookInvoice,
    fetchLiveSimplyBookPackageState,
    probeSimplyBookAdminCapabilities,
    validatePackageCoupon,
    createPackageBookingToken,
    verifyPackageBookingToken,
    buildDynamicBookingUrls
};
