const axios = require('axios');
const crypto = require('crypto');
const { sessionStorage } = require('./shopify');

const SHOPIFY_GRAPHQL_VERSION = '2025-01';

function splitFullName(fullName = '') {
    const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return { firstName: '', lastName: '' };
    if (parts.length === 1) return { firstName: parts[0], lastName: '' };
    return {
        firstName: parts[0],
        lastName: parts.slice(1).join(' ')
    };
}

async function getOfflineShopSession(shop) {
    if (!shop || !sessionStorage || typeof sessionStorage.findSessionsByShop !== 'function') {
        return null;
    }
    try {
        const sessions = await sessionStorage.findSessionsByShop(shop);
        if (!Array.isArray(sessions) || !sessions.length) return null;
        return sessions.find((s) => !s.isOnline && s.accessToken) || sessions.find((s) => s.accessToken) || null;
    } catch (err) {
        console.warn(`[ShopifyCustomer:${shop}] Session lookup failed:`, err.message);
        return null;
    }
}

async function runShopifyAdminGraphQL(shop, accessToken, query, variables = {}) {
    const res = await axios.post(
        `https://${shop}/admin/api/${SHOPIFY_GRAPHQL_VERSION}/graphql.json`,
        { query, variables },
        {
            headers: {
                'X-Shopify-Access-Token': accessToken,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );
    if (res.data?.errors?.length) {
        const msg = res.data.errors.map((e) => e.message).join('; ');
        const err = new Error(msg);
        err.graphqlErrors = res.data.errors;
        throw err;
    }
    return res.data?.data || {};
}

function normalizeCustomerNumericId(gidOrId) {
    if (!gidOrId) return null;
    const str = String(gidOrId);
    const m = str.match(/(\d+)$/);
    return m ? m[1] : str;
}

/**
 * Looks up an existing Shopify customer by email (preventing duplicate accounts).
 * Uses ONLY Shopify Admin GraphQL API (never touches/stores customer passwords).
 */
async function findShopifyCustomerByEmail(shop, email) {
    const session = await getOfflineShopSession(shop);
    if (!session?.accessToken) {
        return { synced: false, customer: null, reason: 'missing_shop_session' };
    }

    const scopeStr = String(session.scope || '');
    if (scopeStr && !scopeStr.includes('read_customers') && !scopeStr.includes('write_customers')) {
        return { synced: false, customer: null, reason: 'missing_customer_scope' };
    }

    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return { synced: false, customer: null, reason: 'missing_email' };

    try {
        const data = await runShopifyAdminGraphQL(
            shop,
            session.accessToken,
            `query FindCustomerByEmail($q: String!) {
                customers(first: 5, query: $q) {
                    edges {
                        node {
                            id
                            email
                            firstName
                            lastName
                            phone
                            state
                        }
                    }
                }
            }`,
            { q: `email:${cleanEmail}` }
        );

        const edges = data?.customers?.edges || [];
        const exact = edges
            .map((e) => e?.node)
            .find((n) => n && String(n.email || '').trim().toLowerCase() === cleanEmail);

        if (exact) {
            return {
                synced: true,
                created: false,
                customer: {
                    gid: exact.id,
                    id: normalizeCustomerNumericId(exact.id),
                    email: exact.email,
                    firstName: exact.firstName || '',
                    lastName: exact.lastName || '',
                    phone: exact.phone || '',
                    state: exact.state || ''
                }
            };
        }
        return { synced: true, created: false, customer: null };
    } catch (err) {
        const msg = String(err.message || '');
        const scopeErr = /access denied|read_customers|write_customers|403/i.test(msg);
        return {
            synced: false,
            customer: null,
            reason: scopeErr ? 'missing_customer_scope' : 'shopify_api_error',
            error: msg
        };
    }
}

/**
 * Finds an existing Shopify customer by email or creates a new one via Shopify Admin API.
 * - Prevents duplicate customers by querying email first.
 * - NEVER stores, sends, or synchronizes customer passwords.
 * - Works on ALL Shopify plans once `read_customers,write_customers` scopes are authorized.
 */
async function findOrCreateShopifyCustomer(shop, { name, email, phone, subscribeMarketing = false } = {}) {
    const lookup = await findShopifyCustomerByEmail(shop, email);
    if (lookup.customer) {
        return lookup;
    }
    if (!lookup.synced) {
        return lookup;
    }

    const session = await getOfflineShopSession(shop);
    if (!session?.accessToken) {
        return { synced: false, customer: null, reason: 'missing_shop_session' };
    }

    const cleanEmail = String(email || '').trim().toLowerCase();
    const { firstName, lastName } = splitFullName(name);
    const input = {
        email: cleanEmail,
        ...(firstName ? { firstName } : {}),
        ...(lastName ? { lastName } : {}),
        ...(phone && /^\+?[0-9\s\-().]{7,20}$/.test(String(phone).trim()) ? { phone: String(phone).trim() } : {}),
        emailMarketingConsent: {
            marketingState: subscribeMarketing ? 'SUBSCRIBED' : 'NOT_SUBSCRIBED',
            marketingOptInLevel: 'SINGLE_OPT_IN'
        }
    };

    try {
        const data = await runShopifyAdminGraphQL(
            shop,
            session.accessToken,
            `mutation CreateCustomer($input: CustomerInput!) {
                customerCreate(input: $input) {
                    customer {
                        id
                        email
                        firstName
                        lastName
                        phone
                        state
                    }
                    userErrors {
                        field
                        message
                    }
                }
            }`,
            { input }
        );

        const result = data?.customerCreate;
        if (result?.customer?.id) {
            return {
                synced: true,
                created: true,
                customer: {
                    gid: result.customer.id,
                    id: normalizeCustomerNumericId(result.customer.id),
                    email: result.customer.email,
                    firstName: result.customer.firstName || '',
                    lastName: result.customer.lastName || '',
                    phone: result.customer.phone || '',
                    state: result.customer.state || ''
                }
            };
        }

        const userErrors = result?.userErrors || [];
        // If phone format was rejected by Shopify E.164 rules, retry cleanly without phone so account creation still succeeds
        const phoneRejected = userErrors.some((e) =>
            String(e.message || '').toLowerCase().includes('phone') ||
            (Array.isArray(e.field) && e.field.includes('phone'))
        );
        if (phoneRejected && input.phone) {
            const { phone: _drop, ...inputNoPhone } = input;
            const retryData = await runShopifyAdminGraphQL(
                shop,
                session.accessToken,
                `mutation CreateCustomerNoPhone($input: CustomerInput!) {
                    customerCreate(input: $input) {
                        customer { id email firstName lastName phone state }
                        userErrors { field message }
                    }
                }`,
                { input: inputNoPhone }
            );
            if (retryData?.customerCreate?.customer?.id) {
                const c = retryData.customerCreate.customer;
                return {
                    synced: true,
                    created: true,
                    customer: {
                        gid: c.id,
                        id: normalizeCustomerNumericId(c.id),
                        email: c.email,
                        firstName: c.firstName || '',
                        lastName: c.lastName || '',
                        phone: c.phone || '',
                        state: c.state || ''
                    }
                };
            }
        }

        // If email was created concurrently, re-fetch to avoid duplicates
        const retryLookup = await findShopifyCustomerByEmail(shop, cleanEmail);
        if (retryLookup.customer) return retryLookup;

        return {
            synced: false,
            customer: null,
            reason: 'customer_create_rejected',
            error: userErrors.map((e) => e.message).join('; ') || 'Customer creation rejected'
        };
    } catch (err) {
        const msg = String(err.message || '');
        const scopeErr = /access denied|write_customers|403/i.test(msg);
        return {
            synced: false,
            customer: null,
            reason: scopeErr ? 'missing_customer_scope' : 'shopify_api_error',
            error: msg
        };
    }
}

/**
 * Sanitizes return_to URL so Multipass redirects only back to the merchant's own storefront.
 */
function sanitizeReturnTo(shop, rawReturnTo) {
    if (!rawReturnTo || typeof rawReturnTo !== 'string') return '';
    const trimmed = rawReturnTo.trim();
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
        return trimmed;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            // Allow same shop domain or custom storefront path (return pathname + search to keep host-safe)
            if (parsed.hostname.toLowerCase() === String(shop || '').toLowerCase()) {
                return parsed.toString();
            }
            return `${parsed.pathname}${parsed.search}`;
        }
    } catch {}
    return '';
}

/**
 * Official Shopify Plus Multipass token generator (AES-128-CBC + HMAC-SHA256).
 * Only active when the store is on Shopify Plus and has saved a Multipass secret in App Settings.
 * Establishes a native Shopify storefront customer session without storing or syncing passwords.
 */
function buildShopifyMultipassUrl(storeConfig, { email, name, returnTo = '' } = {}) {
    const secret = String(storeConfig?.shopifyMultipassSecret || '').trim();
    const shop = String(storeConfig?.shop || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!secret || !shop || !cleanEmail) return null;

    const { firstName, lastName } = splitFullName(name);
    const safeReturnTo = sanitizeReturnTo(shop, returnTo);

    const payload = {
        email: cleanEmail,
        created_at: new Date().toISOString(),
        ...(firstName ? { first_name: firstName } : {}),
        ...(lastName ? { last_name: lastName } : {}),
        ...(safeReturnTo ? { return_to: safeReturnTo } : {})
    };

    const keyMaterial = crypto.createHash('sha256').update(secret, 'utf8').digest();
    const encryptionKey = keyMaterial.subarray(0, 16);
    const signatureKey = keyMaterial.subarray(16, 32);

    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-128-cbc', encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const cipherText = Buffer.concat([iv, encrypted]);
    const signature = crypto.createHmac('sha256', signatureKey).update(cipherText).digest();
    const token = Buffer.concat([cipherText, signature])
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

    return `https://${shop}/account/login/multipass/${token}`;
}

module.exports = {
    splitFullName,
    findShopifyCustomerByEmail,
    findOrCreateShopifyCustomer,
    buildShopifyMultipassUrl
};
