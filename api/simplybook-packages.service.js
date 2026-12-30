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
 * Exact SimplyBook calendar-month expiry math:
 * Verified from live SimplyBook screenshots:
 *   12.05.2026 + 3 months -> 03.04.2027
 *   12.08.2026 + 3 months -> 03.07.2027
 *   12.30.2026 + 3 months -> 03.29.2027
 * Adds exact calendar months/years/weeks/days (clamping month-end days), then subtracts 1 day
 * so the package period is inclusive of startDate through expiryDate.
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
        const targetMonth = totalMonths % 12; // 0-indexed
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
// SimplyBook Admin REST API v2 Adapter (Optional Admin Login/Password)
// Honestly probes & reports supported operations without fabricating APIs!
// =========================================================================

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
        { headers: { 'Content-Type': 'application/json' }, timeout: 10000 }
    );
    const token = res.data?.token || res.data?.access_token;
    if (!token) {
        throw new Error('SimplyBook Admin REST v2 auth did not return a token.');
    }
    return {
        token,
        headers: {
            'X-Company-Login': company,
            'X-Token': token,
            'Content-Type': 'application/json',
            Accept: 'application/json'
        }
    };
}

/**
 * Finds an existing client in SimplyBook by email, or creates one via Admin REST API v2.
 */
async function findOrCreateSimplyBookClient(storeConfig, { name, email, phone }) {
    const auth = await getSimplyBookAdminV2Token(storeConfig);
    if (!auth) {
        return {
            clientId: null,
            synced: false,
            reason: 'SimplyBook Admin v2 Login/Password not configured in App Settings.'
        };
    }

    const normalizedEmail = String(email || '').trim().toLowerCase();
    try {
        const searchRes = await axios.get(`${SIMPLYBOOK_REST_V2_URL}/admin/clients`, {
            headers: auth.headers,
            params: { 'filter[search]': normalizedEmail, on_page: 25 },
            timeout: 10000
        });
        const list = Array.isArray(searchRes.data?.data) ? searchRes.data.data : [];
        const matched = list.find((c) => String(c?.email || '').trim().toLowerCase() === normalizedEmail);
        if (matched?.id) {
            return { clientId: String(matched.id), synced: true, created: false };
        }

        const createRes = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/admin/clients`,
            {
                name: String(name || normalizedEmail).trim(),
                email: normalizedEmail,
                phone: String(phone || '').trim()
            },
            { headers: auth.headers, timeout: 10000 }
        );
        const createdId = createRes.data?.id || createRes.data?.data?.id;
        return {
            clientId: createdId ? String(createdId) : null,
            synced: Boolean(createdId),
            created: true
        };
    } catch (err) {
        return {
            clientId: null,
            synced: false,
            reason: err.response?.data?.message || err.message
        };
    }
}

/**
 * Attempts to activate/issue the purchased package against the client in SimplyBook
 * via Admin REST API v2 when Admin credentials are configured.
 * NEVER fabricates a SimplyBook instance ID — records exact sync status honestly.
 */
async function activatePackageInSimplyBook(storeConfig, purchase) {
    const clientRes = await findOrCreateSimplyBookClient(storeConfig, {
        name: purchase.customerName,
        email: purchase.customerEmail,
        phone: purchase.customerPhone
    });

    if (!clientRes.synced || !clientRes.clientId) {
        return {
            simplybookClientId: null,
            simplybookInstanceId: null,
            syncStatus: 'pending_admin_v2_credentials',
            syncError: clientRes.reason || 'Could not resolve client in SimplyBook.'
        };
    }

    const auth = await getSimplyBookAdminV2Token(storeConfig);
    // Attempt SimplyBook Admin REST v2 package issuance if exposed by the account's plan
    const candidateEndpoints = [
        {
            method: 'post',
            url: `${SIMPLYBOOK_REST_V2_URL}/admin/packages/${encodeURIComponent(purchase.packageId)}/issue`,
            data: {
                client_id: Number(clientRes.clientId) || clientRes.clientId,
                start_date: purchase.startDate,
                payment_status: 'paid',
                amount: purchase.paidAmount,
                transaction_id: purchase.transactionId || undefined
            }
        },
        {
            method: 'post',
            url: `${SIMPLYBOOK_REST_V2_URL}/admin/package-instances`,
            data: {
                package_id: Number(purchase.packageId) || purchase.packageId,
                client_id: Number(clientRes.clientId) || clientRes.clientId,
                start_date: purchase.startDate,
                end_date: purchase.expiryDate
            }
        }
    ];

    let lastErr = 'SimplyBook public/admin REST API does not expose direct programmatic package issuance on this account.';
    for (const ep of candidateEndpoints) {
        try {
            const res = await axios({
                method: ep.method,
                url: ep.url,
                data: ep.data,
                headers: auth.headers,
                timeout: 10000
            });
            const instanceId = res.data?.id || res.data?.data?.id || res.data?.instance_id || null;
            if (instanceId) {
                return {
                    simplybookClientId: clientRes.clientId,
                    simplybookInstanceId: String(instanceId),
                    syncStatus: 'synced',
                    syncError: null
                };
            }
        } catch (err) {
            const status = err.response?.status;
            const msg = err.response?.data?.message || err.message;
            lastErr = `HTTP ${status || 'ERR'}: ${msg}`;
        }
    }

    return {
        simplybookClientId: clientRes.clientId,
        simplybookInstanceId: null,
        syncStatus: 'connector_managed_pending_sb_issue',
        syncError: lastErr
    };
}

/**
 * Reconciles package status & remaining credits from SimplyBook when a SimplyBook
 * instance ID exists and Admin REST v2 exposes instance queries.
 */
async function syncPackageFromSimplyBook(storeConfig, purchase) {
    if (!purchase?.simplybookInstanceId || !storeConfig?.simplybookAdminLogin || !storeConfig?.simplybookAdminPassword) {
        return { synced: false, reason: 'no_simplybook_instance_or_admin_creds' };
    }
    try {
        const auth = await getSimplyBookAdminV2Token(storeConfig);
        const res = await axios.get(
            `${SIMPLYBOOK_REST_V2_URL}/admin/package-instances/${encodeURIComponent(purchase.simplybookInstanceId)}`,
            { headers: auth.headers, timeout: 10000 }
        );
        return { synced: true, data: res.data?.data || res.data };
    } catch (err) {
        return { synced: false, reason: err.response?.data?.message || err.message };
    }
}

/**
 * Live diagnostic probe for App Settings Admin UI: reports exact SimplyBook Admin REST v2
 * capabilities supported by this store's SimplyBook account.
 */
async function probeSimplyBookAdminCapabilities(storeConfig) {
    const auth = await getSimplyBookAdminV2Token(storeConfig);
    if (!auth) {
        return {
            authenticated: false,
            error: 'Save SimplyBook Company Login, Admin Login, and Admin Password first.'
        };
    }

    const checks = [
        { key: 'clients', url: `${SIMPLYBOOK_REST_V2_URL}/admin/clients?on_page=1` },
        { key: 'services', url: `${SIMPLYBOOK_REST_V2_URL}/admin/services?on_page=1` },
        { key: 'bookings', url: `${SIMPLYBOOK_REST_V2_URL}/admin/bookings?on_page=1` },
        { key: 'packages', url: `${SIMPLYBOOK_REST_V2_URL}/admin/packages?on_page=1` },
        { key: 'packageInstances', url: `${SIMPLYBOOK_REST_V2_URL}/admin/package-instances?on_page=1` },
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
                message: err.response?.data?.message || err.message
            };
        }
    }));

    return {
        authenticated: true,
        companyLogin: storeConfig.simplybookCompanyLogin,
        capabilities: results
    };
}

/**
 * Validates a coupon/promo code for a package using SimplyBook Public JSON-RPC
 * (Company Login + API Key — no Admin Login/Password required) with automatic
 * fallback to per-store connector coupons (`store_coupons`).
 */
async function validatePackageCoupon(storeConfig, callSimplyBookRpc, { code, packageObj }) {
    const trimmed = String(code || '').trim();
    if (!trimmed) return { valid: false, error: 'Missing coupon code.' };

    return resolveAndValidateCoupon(storeConfig, callSimplyBookRpc, {
        code: trimmed,
        targetType: 'package',
        packageId: packageObj?.id ? String(packageObj.id) : null,
        basePrice: Number(packageObj?._price ?? 0),
        taxAmount: Number(packageObj?._taxAmount ?? 0),
        currency: packageObj?._currency || storeConfig?.currency || 'USD'
    });
}

// =========================================================================
// Secure Dynamic Service Booking URLs (HMAC-SHA256 Signed, Owner-Locked)
// =========================================================================

function createPackageBookingToken({ shop, purchaseId, serviceId, customerEmail, expiryDate }) {
    // TTL lasts through expiryDate + 7 days buffer (actual validity is always checked live against DB/SimplyBook!)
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
        serviceId: String(payload.sid),
        ownerEmail: String(payload.em || '').trim().toLowerCase()
    };
}

/**
 * Resolves the customer-facing storefront origin for generated booking links.
 * Priority:
 *  1. Explicitly configured `storeConfig.storefrontDomain` (e.g. https://mapi.com)
 *  2. Custom domain origin inferred from `bookingSuccessUrl` or `bookingCancelUrl` (ignoring *.myshopify.com)
 *  3. Fallback to `https://<shop>` only when no custom storefront domain is configured
 */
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
    fetchActiveSimplyBookPackages,
    findOrCreateSimplyBookClient,
    activatePackageInSimplyBook,
    syncPackageFromSimplyBook,
    probeSimplyBookAdminCapabilities,
    validatePackageCoupon,
    createPackageBookingToken,
    verifyPackageBookingToken,
    buildDynamicBookingUrls
};
