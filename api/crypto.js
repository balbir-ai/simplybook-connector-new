const crypto = require('crypto');

const ENC_PREFIX = 'enc:v1:';
let warnedFallbackKey = false;

function getEncryptionKey() {
    const rawKey = (process.env.SETTINGS_ENCRYPTION_KEY || '').trim();
    if (rawKey) {
        if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
            return Buffer.from(rawKey, 'hex');
        }
        return crypto.createHash('sha256').update(rawKey, 'utf8').digest();
    }

    const fallback = (process.env.SHOPIFY_API_SECRET || '').trim();
    if (fallback) {
        if (!warnedFallbackKey) {
            warnedFallbackKey = true;
            console.warn(
                '[Crypto] SETTINGS_ENCRYPTION_KEY is not set; falling back to a key derived from SHOPIFY_API_SECRET. Set SETTINGS_ENCRYPTION_KEY in Vercel for production.'
            );
        }
        return crypto.createHash('sha256').update(`settings-enc:${fallback}`, 'utf8').digest();
    }

    if (!warnedFallbackKey) {
        warnedFallbackKey = true;
        console.warn('[Crypto] Neither SETTINGS_ENCRYPTION_KEY nor SHOPIFY_API_SECRET is set; using insecure local development fallback key.');
    }
    return crypto.createHash('sha256').update('local-dev-insecure-key', 'utf8').digest();
}

function encryptSecret(plaintext) {
    if (plaintext === null || plaintext === undefined || plaintext === '') {
        return null;
    }
    const text = String(plaintext);
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptSecret(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const str = String(value);
    if (!str.startsWith(ENC_PREFIX)) {
        return str;
    }

    const parts = str.slice(ENC_PREFIX.length).split(':');
    if (parts.length !== 3) {
        throw new Error('Invalid encrypted secret format');
    }

    const [ivB64, tagB64, dataB64] = parts;
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(ivB64, 'base64')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64')),
        decipher.final()
    ]);
    return decrypted.toString('utf8');
}

function maskSecret(secret) {
    if (!secret) return '';
    const str = String(secret);
    if (str.length <= 8) return '••••••••';
    if (str.length >= 16) {
        return `${str.slice(0, 6)}••••${str.slice(-4)}`;
    }
    return `••••${str.slice(-4)}`;
}

function getSigningSecret() {
    const secret = (process.env.SHOPIFY_API_SECRET || process.env.SETTINGS_ENCRYPTION_KEY || '').trim();
    if (!secret) {
        throw new Error('SHOPIFY_API_SECRET is not configured');
    }
    return secret;
}

function signToken(payload, ttlSeconds = 8 * 60 * 60) {
    const body = {
        ...payload,
        exp: Math.floor(Date.now() / 1000) + ttlSeconds
    };
    const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
    const sig = crypto
        .createHmac('sha256', getSigningSecret())
        .update(encoded)
        .digest('base64url');
    return `${encoded}.${sig}`;
}

function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;

    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!encoded || !sig) return null;

    try {
        const expected = crypto
            .createHmac('sha256', getSigningSecret())
            .update(encoded)
            .digest('base64url');

        const sigBuf = Buffer.from(sig, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
            return null;
        }

        const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (!payload || typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) {
            return null;
        }
        return payload;
    } catch {
        return null;
    }
}

module.exports = {
    encryptSecret,
    decryptSecret,
    maskSecret,
    signToken,
    verifyToken
};
