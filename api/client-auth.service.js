const crypto = require('crypto');
const axios = require('axios');
const { signToken, verifyToken, encryptSecret, decryptSecret } = require('./crypto');

const SIMPLYBOOK_RPC_URL = 'https://user-api.simplybook.me';
const SIMPLYBOOK_REST_V2_URL = 'https://user-api-v2.simplybook.me';
const CLIENT_COOKIE_NAME = 'sb_client_session';
const SHORT_SESSION_TTL = 8 * 60 * 60;       // 8 hours
const REMEMBER_SESSION_TTL = 30 * 24 * 60 * 60; // 30 days
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseCookies(req) {
    const header = req?.headers?.cookie;
    if (!header) return {};
    const out = {};
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (k) {
            try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
        }
    }
    return out;
}

/**
 * Computes SimplyBook's official client request signature:
 *   client_sign = md5(clientId + clientHash + simplybookApiSecret)
 */
function computeSimplyBookClientSign(clientId, clientHash, apiSecret) {
    if (!clientId || !clientHash || !apiSecret) return '';
    return crypto
        .createHash('md5')
        .update(String(clientId) + String(clientHash) + String(apiSecret))
        .digest('hex');
}

function normalizeSimplyBookClient(raw, fallback = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const id = raw.id ?? raw.client_id ?? null;
    const hash = raw.client_hash ?? raw.hash ?? '';
    if (id === null || id === undefined || String(id).trim() === '') return null;
    return {
        clientId: String(id).trim(),
        clientHash: String(hash || '').trim(),
        name: String(raw.name || fallback.name || '').trim(),
        email: String(raw.email || fallback.email || '').trim().toLowerCase(),
        phone: String(raw.phone || fallback.phone || '').trim()
    };
}

async function isClientLoginRequired(storeConfig, callSimplyBook) {
    try {
        const active = await callSimplyBook(storeConfig, 'isPluginActivated', ['client_login'], true);
        return active === true || active === 1 || active === '1' || active === 'true';
    } catch {
        return false;
    }
}

function extractSimplyBookV2Error(err, fallback = 'SimplyBook Public REST API v2 authentication failed') {
    const status = err?.response?.status || null;
    const data = err?.response?.data;
    const rawMsg =
        (data && typeof data === 'object' && (data.message || data.error)) ||
        err?.message ||
        fallback;
    return {
        statusCode: status,
        message: status ? `${rawMsg} (HTTP ${status})` : String(rawMsg)
    };
}

/**
 * Obtains a Public REST API v2 token via POST /public/auth/token.
 * Uses the dedicated Smart Widget API Key (`simplybookWidgetApiKey`) when configured
 * (leaving `simplybookApiKey` untouched for legacy JSON-RPC consultations), falling back
 * to `simplybookApiKey` only if `simplybookWidgetApiKey` is not saved.
 */
async function getSimplyBookPublicV2Token(storeConfig) {
    const company = String(storeConfig?.simplybookCompanyLogin || '').trim();
    const widgetKey = String(storeConfig?.simplybookWidgetApiKey || '').trim();
    const rpcKey = String(storeConfig?.simplybookApiKey || '').trim();
    const key = widgetKey || rpcKey;
    const keySource = widgetKey ? 'widget_api_key' : 'api_key';

    if (!company || !key) {
        return {
            ok: false,
            company,
            token: null,
            keySource,
            error: 'SimplyBook Company Login or Smart Widget API Key is missing.',
            statusCode: 400
        };
    }

    try {
        const res = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/auth/token`,
            { company, key },
            { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 10000 }
        );
        const token = res.data?.token || '';
        if (!token) {
            return {
                ok: false,
                company,
                token: null,
                keySource,
                error: 'SimplyBook /public/auth/token returned no token.',
                statusCode: res.status || 502
            };
        }
        return { ok: true, company, token, keySource, method: 'public_v2_auth_token', error: null, statusCode: 200 };
    } catch (err) {
        const parsed = extractSimplyBookV2Error(err, 'POST /public/auth/token failed');
        return {
            ok: false,
            company,
            token: null,
            keySource,
            method: null,
            error: parsed.message,
            statusCode: parsed.statusCode
        };
    }
}

async function getSimplyBookJsonRpcPublicToken(storeConfig) {
    const company = String(storeConfig?.simplybookCompanyLogin || '').trim();
    const key = String(storeConfig?.simplybookApiKey || '').trim();
    if (!company || !key) return null;
    try {
        const res = await axios.post(
            `${SIMPLYBOOK_RPC_URL}/login`,
            { jsonrpc: '2.0', method: 'getToken', params: [company, key], id: 1 },
            { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 10000 }
        );
        const token = typeof res.data?.result === 'string' ? res.data.result.trim() : '';
        return token ? { company, token } : null;
    } catch {
        return null;
    }
}

/**
 * Read-only probe for App Settings: checks whether SimplyBook Public REST API v2
 * (/public/auth/token) accepts this store's saved Smart Widget API Key and discovers
 * active SimplyBook native payment processors (GET /public/payment-processor).
 */
async function probeSimplyBookPublicV2Auth(storeConfig) {
    const primary = await getSimplyBookPublicV2Token(storeConfig);
    if (primary.ok) {
        let nativeProcessors = [];
        try {
            const pRes = await axios.get(`${SIMPLYBOOK_REST_V2_URL}/public/payment-processor`, {
                headers: {
                    'X-Company-Login': primary.company,
                    'X-Token': primary.token,
                    Accept: 'application/json'
                },
                timeout: 8000
            });
            const list = Array.isArray(pRes.data?.data) ? pRes.data.data : (Array.isArray(pRes.data) ? pRes.data : []);
            nativeProcessors = list.filter((p) => p && p.name && p.is_active !== false).map((p) => String(p.name).trim());
        } catch {}
        return {
            ok: true,
            method: primary.method,
            keySource: primary.keySource,
            nativeProcessors,
            statusCode: 200,
            error: null
        };
    }
    return {
        ok: false,
        method: null,
        keySource: primary.keySource,
        nativeProcessors: [],
        statusCode: primary.statusCode || 401,
        error: primary.error,
        hint: primary.statusCode === 401
            ? (primary.keySource === 'widget_api_key'
                ? 'SimplyBook /public/auth/token rejected the saved Smart Widget API Key. Double-check the exact API key copied from SimplyBook Smart Widget settings.'
                : 'Save the separate Smart Widget API Key (from SimplyBook Custom Features -> Smart widget) in the Smart Widget API Key field above.')
            : 'SimplyBook Public REST API v2 could not be reached.'
    };
}

/**
 * Authenticates an existing client on SimplyBook Public REST API v2 (`POST /public/clients/login`)
 * to obtain a client-scoped X-Token (remember=true gives 30-day lifetime).
 * Required for native SimplyBook v2 invoice creation, package purchase, native package instances,
 * and prepaid package booking redemption.
 *
 * Tries official `POST /public/auth/token` first, then tests JSON-RPC `getToken` as X-Token
 * fallback if `/public/auth/token` fails. Returns structured `{ token, method, error, statusCode }`.
 */
async function loginSimplyBookPublicV2Client(storeConfig, { email, password, remember = true }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const rawPassword = String(password || '');
    const company = String(storeConfig?.simplybookCompanyLogin || '').trim();

    const tryClientLoginWithToken = async (pubToken, methodLabel) => {
        const res = await axios.post(
            `${SIMPLYBOOK_REST_V2_URL}/public/clients/login`,
            {
                login: cleanEmail,
                password: rawPassword,
                remember: Boolean(remember)
            },
            {
                headers: {
                    'X-Company-Login': company,
                    'X-Token': pubToken,
                    'Content-Type': 'application/json',
                    Accept: 'application/json'
                },
                timeout: 10000
            }
        );
        const clientToken = res.data?.token || null;
        if (!clientToken) {
            return { token: null, method: null, error: 'SimplyBook /public/clients/login returned no client token.', statusCode: res.status || 502 };
        }
        return { token: clientToken, method: methodLabel, error: null, statusCode: 200 };
    };

    const primary = await getSimplyBookPublicV2Token(storeConfig);
    if (primary.ok && primary.token) {
        try {
            return await tryClientLoginWithToken(primary.token, 'public_v2_auth_token');
        } catch (err) {
            const parsed = extractSimplyBookV2Error(err, 'POST /public/clients/login failed');
            console.warn('[SimplyBook v2 Client Login] /public/clients/login error:', parsed.message);
            return { token: null, method: null, error: parsed.message, statusCode: parsed.statusCode };
        }
    }

    // Fallback: test if this SimplyBook cluster accepts JSON-RPC getToken() as X-Token on /public/clients/login
    const rpcPub = await getSimplyBookJsonRpcPublicToken(storeConfig);
    if (rpcPub?.token) {
        try {
            return await tryClientLoginWithToken(rpcPub.token, 'json_rpc_get_token_fallback');
        } catch (fallbackErr) {
            const parsedFb = extractSimplyBookV2Error(fallbackErr, 'Fallback /public/clients/login failed');
            console.warn('[SimplyBook v2 Client Login] Primary /public/auth/token failed:', primary.error, '| JSON-RPC fallback failed:', parsedFb.message);
            return {
                token: null,
                method: null,
                error: primary.error || parsedFb.message,
                statusCode: primary.statusCode || parsedFb.statusCode
            };
        }
    }

    console.warn('[SimplyBook v2 Client Login] /public/auth/token failed:', primary.error);
    return {
        token: null,
        method: null,
        error: primary.error || 'Unable to obtain SimplyBook Public REST API v2 token.',
        statusCode: primary.statusCode || 401
    };
}

/**
 * Authenticates an existing client directly against SimplyBook Public JSON-RPC
 * (`getClientInfoByLoginPassword`). Uses ONLY Company Login + API Key.
 * Never persists the customer's plaintext password.
 */
async function loginSimplyBookClient(storeConfig, callSimplyBook, { email, password }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const rawPassword = String(password || '');
    if (!cleanEmail || !EMAIL_RE.test(cleanEmail)) {
        const err = new Error('Please enter a valid email address.');
        err.statusCode = 400;
        throw err;
    }
    if (!rawPassword) {
        const err = new Error('Please enter your password.');
        err.statusCode = 400;
        throw err;
    }

    let raw;
    try {
        raw = await callSimplyBook(storeConfig, 'getClientInfoByLoginPassword', [cleanEmail, rawPassword], true);
    } catch (rpcErr) {
        const msg = String(rpcErr.message || '').replace(/^API Error \[getClientInfoByLoginPassword\]:\s*/i, '');
        const err = new Error(
            /invalid|incorrect|not found|wrong|password|login/i.test(msg)
                ? 'Invalid email or password. Please try again or use "Remind password".'
                : (msg || 'Unable to sign in right now. Please try again.')
        );
        err.statusCode = 401;
        throw err;
    }

    const client = normalizeSimplyBookClient(raw, { email: cleanEmail });
    if (!client || !client.clientId) {
        const err = new Error('Invalid email or password. Please try again or use "Remind password".');
        err.statusCode = 401;
        throw err;
    }

    // Also obtain SimplyBook Public REST API v2 client token for native package & invoice endpoints
    const v2Auth = await loginSimplyBookPublicV2Client(storeConfig, {
        email: cleanEmail,
        password: rawPassword,
        remember: true
    });

    return {
        ...client,
        publicV2Token: v2Auth?.token || null,
        publicV2AuthMethod: v2Auth?.method || null,
        publicV2Error: v2Auth?.token ? null : (v2Auth?.error || null)
    };
}

/**
 * Registers a new client directly in SimplyBook Public JSON-RPC (`signUpClient`).
 * Uses ONLY Company Login + API Key (no Admin Login/Password).
 * Never stores the customer's password in the connector database.
 */
async function registerSimplyBookClient(storeConfig, callSimplyBook, {
    name,
    email,
    phone,
    password,
    acceptTerms,
    acceptCancellation,
    subscribeMarketing = false
}) {
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').trim();
    const rawPassword = String(password || '');

    if (!cleanName) {
        const err = new Error('Full name is required.');
        err.statusCode = 400;
        throw err;
    }
    if (!cleanEmail || !EMAIL_RE.test(cleanEmail)) {
        const err = new Error('A valid email address is required.');
        err.statusCode = 400;
        throw err;
    }
    if (!cleanPhone || cleanPhone.replace(/\D/g, '').length < 7) {
        const err = new Error('A valid phone number is required.');
        err.statusCode = 400;
        throw err;
    }
    if (!rawPassword || rawPassword.length < 6) {
        const err = new Error('Password must be at least 6 characters.');
        err.statusCode = 400;
        throw err;
    }
    if (!acceptTerms) {
        const err = new Error('Please agree to the Terms & Conditions to register.');
        err.statusCode = 400;
        throw err;
    }
    if (!acceptCancellation) {
        const err = new Error('Please agree to the Cancellation Policy to register.');
        err.statusCode = 400;
        throw err;
    }

    const payload = {
        name: cleanName,
        email: cleanEmail,
        phone: cleanPhone,
        password: rawPassword,
        is_email_unsubscribed: subscribeMarketing ? '0' : '1',
        terms_and_conditions: '1',
        cancellation_policy: '1'
    };

    let raw;
    try {
        raw = await callSimplyBook(storeConfig, 'signUpClient', [payload], true);
    } catch (rpcErr) {
        const msg = String(rpcErr.message || '').replace(/^API Error \[signUpClient\]:\s*/i, '');
        if (/exist|already|duplicate|registered/i.test(msg)) {
            const err = new Error('An account with this email already exists. Please sign in on the left or click "Remind password".');
            err.statusCode = 409;
            err.code = 'CLIENT_ALREADY_EXISTS';
            throw err;
        }
        const err = new Error(msg || 'Could not complete registration. Please check your details and try again.');
        err.statusCode = 400;
        throw err;
    }

    let client = normalizeSimplyBookClient(raw, { name: cleanName, email: cleanEmail, phone: cleanPhone });

    // If signUpClient succeeded without returning client_hash, immediately sign in to retrieve the authoritative client_hash
    if (!client || !client.clientHash) {
        try {
            const signedIn = await loginSimplyBookClient(storeConfig, callSimplyBook, {
                email: cleanEmail,
                password: rawPassword
            });
            client = signedIn;
        } catch {
            // Keep what signUpClient returned if available
        }
    }

    if (!client || !client.clientId) {
        const err = new Error('Account registration succeeded, please sign in with your email and password.');
        err.statusCode = 200;
        err.code = 'REGISTRATION_SIGNIN_REQUIRED';
        throw err;
    }

    // Obtain SimplyBook Public REST API v2 client token right after registration (never storing password)
    let publicV2Token = client.publicV2Token || null;
    let publicV2AuthMethod = client.publicV2AuthMethod || null;
    let publicV2Error = client.publicV2Error || null;
    if (!publicV2Token) {
        const v2Auth = await loginSimplyBookPublicV2Client(storeConfig, {
            email: cleanEmail,
            password: rawPassword,
            remember: true
        });
        publicV2Token = v2Auth?.token || null;
        publicV2AuthMethod = v2Auth?.method || null;
        publicV2Error = v2Auth?.token ? null : (v2Auth?.error || null);
    }

    return {
        ...client,
        publicV2Token,
        publicV2AuthMethod,
        publicV2Error
    };
}

/**
 * Triggers SimplyBook's native password reminder/recovery email (`remindClientPassword`).
 */
async function remindSimplyBookClientPassword(storeConfig, callSimplyBook, { email }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !EMAIL_RE.test(cleanEmail)) {
        const err = new Error('Please enter a valid email address.');
        err.statusCode = 400;
        throw err;
    }

    try {
        const res = await callSimplyBook(storeConfig, 'remindClientPassword', [cleanEmail], true);
        if (res === false) {
            const err = new Error('We could not find an account with that email address.');
            err.statusCode = 404;
            throw err;
        }
        return { sent: true, email: cleanEmail };
    } catch (rpcErr) {
        if (rpcErr.statusCode) throw rpcErr;
        const msg = String(rpcErr.message || '').replace(/^API Error \[remindClientPassword\]:\s*/i, '');
        const err = new Error(msg || 'Unable to send password reminder right now. Please try again.');
        err.statusCode = 400;
        throw err;
    }
}

/**
 * Issues a signed HMAC-SHA256 client session token (ZERO passwords stored!)
 * and sets an HttpOnly cookie + returns the opaque signed token for Shopify App Proxy resilience.
 */
function issueClientSession(res, {
    shop,
    clientId,
    clientHash,
    publicV2Token = null,
    publicV2Error = null,
    name,
    email,
    phone,
    shopifyCustomerId = null,
    rememberMe = false
}) {
    const ttl = rememberMe ? REMEMBER_SESSION_TTL : SHORT_SESSION_TTL;
    const token = signToken(
        {
            kind: 'sb_client',
            shop: String(shop || ''),
            cid: String(clientId),
            ch: String(clientHash || ''),
            p2t: publicV2Token ? encryptSecret(String(publicV2Token)) : '',
            p2e: publicV2Token ? '' : String(publicV2Error || '').slice(0, 200),
            nm: String(name || ''),
            em: String(email || '').trim().toLowerCase(),
            ph: String(phone || ''),
            scid: shopifyCustomerId ? String(shopifyCustomerId) : ''
        },
        ttl
    );

    const cookieParts = [
        `${CLIENT_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        'Secure'
    ];
    if (rememberMe) {
        cookieParts.push(`Max-Age=${ttl}`);
    }
    if (res && typeof res.append === 'function') {
        res.append('Set-Cookie', cookieParts.join('; '));
    }

    return {
        token,
        expiresIn: ttl,
        rememberMe: Boolean(rememberMe),
        client: {
            clientId: String(clientId),
            name: String(name || ''),
            email: String(email || '').trim().toLowerCase(),
            phone: String(phone || ''),
            shopifyCustomerId: shopifyCustomerId ? String(shopifyCustomerId) : null
        }
    };
}

function readClientSession(req, expectedShop = null) {
    const headerToken = typeof req?.headers?.['x-client-session'] === 'string'
        ? req.headers['x-client-session'].trim()
        : '';
    const bodyToken = typeof req?.body?.clientSessionToken === 'string'
        ? req.body.clientSessionToken.trim()
        : '';
    const queryToken = typeof req?.query?.clientSessionToken === 'string'
        ? req.query.clientSessionToken.trim()
        : '';
    const cookieToken = parseCookies(req)[CLIENT_COOKIE_NAME] || '';

    const rawToken = headerToken || bodyToken || queryToken || cookieToken;
    if (!rawToken) return null;

    const payload = verifyToken(rawToken);
    if (!payload || payload.kind !== 'sb_client' || !payload.cid) {
        return null;
    }
    if (expectedShop && payload.shop && payload.shop !== expectedShop) {
        return null;
    }
    const decryptedV2 = payload.p2t ? decryptSecret(payload.p2t) : null;
    return {
        shop: payload.shop || '',
        clientId: String(payload.cid),
        clientHash: String(payload.ch || ''),
        publicV2Token: decryptedV2 || null,
        hasPublicV2Session: Boolean(decryptedV2),
        publicV2Error: decryptedV2 ? null : (String(payload.p2e || '').trim() || null),
        name: String(payload.nm || ''),
        email: String(payload.em || '').trim().toLowerCase(),
        phone: String(payload.ph || ''),
        shopifyCustomerId: payload.scid ? String(payload.scid) : null
    };
}

function clearClientSessionCookie(res) {
    if (res && typeof res.append === 'function') {
        res.append('Set-Cookie', `${CLIENT_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`);
    }
}

/**
 * Builds the SimplyBook `$clientData` argument for `book()`.
 * When a verified SimplyBook client session exists, attaches `client_id` + `client_sign`
 * so SimplyBook's `Client Login` custom feature authorizes the booking cleanly.
 */
function buildSimplyBookAuthorizedClientData(storeConfig, clientSession, submittedClientData = {}) {
    const base = {
        name: String(submittedClientData.name || clientSession?.name || '').trim(),
        email: String(submittedClientData.email || clientSession?.email || '').trim().toLowerCase(),
        phone: String(submittedClientData.phone || clientSession?.phone || '').trim()
    };

    if (clientSession?.clientId && clientSession?.clientHash && storeConfig?.simplybookApiSecret) {
        const clientSign = computeSimplyBookClientSign(
            clientSession.clientId,
            clientSession.clientHash,
            storeConfig.simplybookApiSecret
        );
        return {
            ...base,
            client_id: String(clientSession.clientId),
            client_sign: clientSign
        };
    }

    return base;
}

function isClientAuthRequiredRpcError(err) {
    if (!err) return false;
    if (err.rpcCode === -32068) return true;
    return /client authorization required|client.*auth/i.test(String(err.message || ''));
}

module.exports = {
    CLIENT_COOKIE_NAME,
    computeSimplyBookClientSign,
    isClientLoginRequired,
    getSimplyBookPublicV2Token,
    probeSimplyBookPublicV2Auth,
    loginSimplyBookPublicV2Client,
    loginSimplyBookClient,
    registerSimplyBookClient,
    remindSimplyBookClientPassword,
    issueClientSession,
    readClientSession,
    clearClientSessionCookie,
    buildSimplyBookAuthorizedClientData,
    isClientAuthRequiredRpcError
};
