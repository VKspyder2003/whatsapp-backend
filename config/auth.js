const express = require('express');

const DEFAULT_JWT_EXPIRES_IN = '30m';
const FIXED_JWT_EXPIRES_IN = '30m';
const JWT_EXPIRATION_SECONDS = 1800;
const ALLOWED_FIXED_JWT_EXPIRY_ENV_VALUES = new Set(['30m', '1800s', '1800']);
const DEFAULT_JWT_ISSUER = 'whatsapp-clone-api';
const DEFAULT_JWT_AUDIENCE = 'whatsapp-clone-client';
const MIN_JWT_SECRET_LENGTH = 32;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_REFRESH_SESSION_TTL_DAYS = 30;
const DEFAULT_REFRESH_INACTIVITY_DAYS = 14;
const HOST_REFRESH_COOKIE_NAME = '__Host-refresh_token';
const DEV_REFRESH_COOKIE_NAME = 'refresh_token';

const DEFAULT_DEV_ALLOWED_ORIGINS = [
    'http://localhost:3000',
    'https://vishwas-frontend-whats.netlify.app'
];

const isProduction = () => process.env.NODE_ENV === 'production';

const validateOriginUrl = (origin, requireHttps) => {
    let parsed;
    try {
        parsed = new URL(origin);
    } catch (_error) {
        throw new Error(`Invalid CORS origin URL: "${origin}".`);
    }

    if (parsed.origin !== origin || origin.endsWith('/')) {
        throw new Error(`CORS origin must be an exact origin without path or trailing slash: "${origin}".`);
    }

    if (requireHttps) {
        if (parsed.protocol !== 'https:') {
            throw new Error(`CORS origin must use https:// in production: "${origin}".`);
        }
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`CORS origin must use http:// or https://: "${origin}".`);
    }
};

const getAllowedOrigins = () => {
    const rawOrigins = process.env.ALLOWED_ORIGINS;
    const prod = isProduction();

    if (rawOrigins === undefined || rawOrigins.trim() === '') {
        if (prod) {
            throw new Error('ALLOWED_ORIGINS environment variable is required when NODE_ENV=production.');
        }
        return [...DEFAULT_DEV_ALLOWED_ORIGINS];
    }

    const parsed = rawOrigins
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);

    if (parsed.length === 0) {
        if (prod) {
            throw new Error('ALLOWED_ORIGINS environment variable must contain at least one https:// origin in production.');
        }
        return [...DEFAULT_DEV_ALLOWED_ORIGINS];
    }

    const uniqueOrigins = [...new Set(parsed)];
    for (const origin of uniqueOrigins) {
        validateOriginUrl(origin, prod);
    }

    return uniqueOrigins;
};

const parseTrustProxy = (rawValue = process.env.TRUST_PROXY) => {
    if (rawValue === undefined || rawValue === null) {
        return false;
    }

    const trimmed = String(rawValue).trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'false' || trimmed === '0') {
        return false;
    }

    if (trimmed.toLowerCase() === 'true') {
        throw new Error(
            'TRUST_PROXY=true is disallowed because it trusts forwarded headers from any peer; set a hop count (e.g. 1) or explicit proxy IP/CIDR list.'
        );
    }

    let candidate = trimmed;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const hopCount = Number(trimmed);
        if (!Number.isInteger(hopCount) || hopCount < 1) {
            throw new Error(`Invalid TRUST_PROXY hop count: "${trimmed}". Expected a positive integer, false, or IP/CIDR list.`);
        }
        candidate = hopCount;
    }

    try {
        const validatorApp = express();
        validatorApp.set('trust proxy', candidate);
    } catch (error) {
        throw new Error(`Invalid TRUST_PROXY configuration ("${trimmed}"): ${error.message}`);
    }

    return candidate;
};

const parsePositiveDurationMs = ({ rawMs, rawDays, defaultDays, label }) => {
    if (rawMs !== undefined && String(rawMs).trim() !== '') {
        const ms = Number(rawMs);
        if (!Number.isFinite(ms) || ms <= 0) {
            throw new Error(`${label} must be a positive number.`);
        }
        return Math.floor(ms);
    }

    if (rawDays !== undefined && String(rawDays).trim() !== '') {
        const days = Number(rawDays);
        if (!Number.isFinite(days) || days <= 0) {
            throw new Error(`${label} must be a positive number of days.`);
        }
        return Math.floor(days * MS_PER_DAY);
    }

    return Math.floor(defaultDays * MS_PER_DAY);
};

const getRefreshSessionPolicy = () => {
    const refreshSessionTtlMs = parsePositiveDurationMs({
        rawMs: process.env.REFRESH_SESSION_TTL_MS,
        rawDays: process.env.REFRESH_SESSION_TTL_DAYS,
        defaultDays: DEFAULT_REFRESH_SESSION_TTL_DAYS,
        label: 'REFRESH_SESSION_TTL'
    });

    const hasExplicitInactivity =
        (process.env.REFRESH_SESSION_INACTIVITY_MS !== undefined && String(process.env.REFRESH_SESSION_INACTIVITY_MS).trim() !== '') ||
        (process.env.REFRESH_SESSION_INACTIVITY_DAYS !== undefined && String(process.env.REFRESH_SESSION_INACTIVITY_DAYS).trim() !== '');

    const rawInactivityMs = parsePositiveDurationMs({
        rawMs: process.env.REFRESH_SESSION_INACTIVITY_MS,
        rawDays: process.env.REFRESH_SESSION_INACTIVITY_DAYS,
        defaultDays: DEFAULT_REFRESH_INACTIVITY_DAYS,
        label: 'REFRESH_SESSION_INACTIVITY'
    });

    const refreshInactivityTtlMs = hasExplicitInactivity
        ? rawInactivityMs
        : Math.min(rawInactivityMs, refreshSessionTtlMs);

    return {
        refreshSessionTtlMs,
        refreshInactivityTtlMs
    };
};

const getAuthConfig = () => {
    let refreshSessionTtlMs = DEFAULT_REFRESH_SESSION_TTL_DAYS * MS_PER_DAY;
    let refreshInactivityTtlMs = DEFAULT_REFRESH_INACTIVITY_DAYS * MS_PER_DAY;
    try {
        const policy = getRefreshSessionPolicy();
        refreshSessionTtlMs = policy.refreshSessionTtlMs;
        refreshInactivityTtlMs = policy.refreshInactivityTtlMs;
    } catch (_error) {
        // Defer throwing until validateAuthConfig() so callers inspecting defaults remain safe.
    }

    return {
        jwtSecret: process.env.JWT_SECRET || '',
        // Enforce fixed 30-minute JWT lifetime regardless of JWT_EXPIRES_IN overrides.
        jwtExpiresIn: FIXED_JWT_EXPIRES_IN,
        jwtIssuer: process.env.JWT_ISSUER || DEFAULT_JWT_ISSUER,
        jwtAudience: process.env.JWT_AUDIENCE || DEFAULT_JWT_AUDIENCE,
        googleClientId: process.env.GOOGLE_CLIENT_ID || '',
        refreshSessionTtlMs,
        refreshInactivityTtlMs
    };
};

const validateAuthConfig = () => {
    const rawJwtExpiresIn = process.env.JWT_EXPIRES_IN;
    if (
        rawJwtExpiresIn !== undefined &&
        String(rawJwtExpiresIn).trim() !== '' &&
        !ALLOWED_FIXED_JWT_EXPIRY_ENV_VALUES.has(String(rawJwtExpiresIn).trim().toLowerCase())
    ) {
        throw new Error(`JWT_EXPIRES_IN override is not supported; JWT lifetime is fixed at ${FIXED_JWT_EXPIRES_IN}.`);
    }

    const refreshPolicy = getRefreshSessionPolicy();
    const config = {
        ...getAuthConfig(),
        ...refreshPolicy
    };

    if (!config.jwtSecret || config.jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
        throw new Error(`JWT_SECRET must be set and at least ${MIN_JWT_SECRET_LENGTH} characters long.`);
    }

    if (!config.googleClientId) {
        throw new Error('GOOGLE_CLIENT_ID environment variable is required.');
    }

    const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
    const allowedOrigins = getAllowedOrigins();

    if (isProduction() && process.env.SERVER_URL && !process.env.SERVER_URL.startsWith('https://')) {
        throw new Error('SERVER_URL must use https:// when NODE_ENV=production.');
    }

    return {
        ...config,
        trustProxy,
        allowedOrigins
    };
};

const hasConsistentHttpsForwardedChain = (headerValue) => {
    if (typeof headerValue !== 'string' || headerValue.trim() === '') {
        return false;
    }

    const protos = headerValue
        .split(',')
        .map((part) => part.trim().toLowerCase())
        .filter(Boolean);

    return protos.length > 0 && protos.every((proto) => proto === 'https');
};

const isExpressRequestSecure = (req) => {
    if (!req) return false;

    const isDirectTls = req.socket?.encrypted === true || req.connection?.encrypted === true;
    if (isDirectTls) {
        return true;
    }

    // Rely strictly on Express's req.secure (which respects app.get('trust proxy fn')).
    if (req.secure !== true) {
        return false;
    }

    // Reject mixed/spoofed proxy chains (e.g. "https, http" from an appending proxy over plain HTTP).
    const forwardedProto = req.headers?.['x-forwarded-proto'];
    if (forwardedProto !== undefined) {
        return hasConsistentHttpsForwardedChain(forwardedProto);
    }

    return true;
};

const requireHttpsInProduction = (req, res, next) => {
    if (!isProduction() || isExpressRequestSecure(req)) {
        return next();
    }

    return res.status(403).json({
        message: 'HTTPS is required in production.'
    });
};

const isSocketConnectionSecure = (socket, app) => {
    const rawReq = socket?.request;
    const isDirectTls = rawReq?.socket?.encrypted === true || rawReq?.connection?.encrypted === true;
    if (isDirectTls) {
        return true;
    }

    const trustFn = app?.get?.('trust proxy fn');
    if (typeof trustFn !== 'function') {
        return false;
    }

    const remoteAddress =
        rawReq?.socket?.remoteAddress ||
        rawReq?.connection?.remoteAddress ||
        socket?.handshake?.address ||
        '';

    if (!remoteAddress || !trustFn(remoteAddress, 0)) {
        return false;
    }

    const forwardedProto = rawReq?.headers?.['x-forwarded-proto'] ?? socket?.handshake?.headers?.['x-forwarded-proto'];
    return hasConsistentHttpsForwardedChain(forwardedProto);
};

const createRequireEngineWssInProduction = (app) => (req, _res, next) => {
    if (!isProduction() || isSocketConnectionSecure({ request: req }, app)) {
        return next();
    }

    return next(new Error('WSS is required in production.'));
};

const createRequireWssInProduction = (app) => (socket, next) => {
    if (!isProduction() || isSocketConnectionSecure(socket, app)) {
        return next();
    }

    return next(new Error('WSS is required in production.'));
};

const parseCookieHeader = (cookieHeader) => {
    const cookies = {};
    if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) {
        return cookies;
    }

    const pairs = cookieHeader.split(';');
    for (const pair of pairs) {
        const separatorIndex = pair.indexOf('=');
        if (separatorIndex <= 0) continue;
        const key = pair.slice(0, separatorIndex).trim();
        const rawVal = pair.slice(separatorIndex + 1).trim();
        if (!key) continue;
        try {
            cookies[key] = decodeURIComponent(rawVal);
        } catch (_error) {
            cookies[key] = rawVal;
        }
    }

    return cookies;
};

const getHostnameWithoutPort = (hostHeader) => {
    if (typeof hostHeader !== 'string' || !hostHeader.trim()) {
        return '';
    }
    const trimmed = hostHeader.trim().toLowerCase();
    if (trimmed.startsWith('[')) {
        const endBracket = trimmed.indexOf(']');
        return endBracket !== -1 ? trimmed.slice(0, endBracket + 1) : trimmed;
    }
    return trimmed.split(':')[0];
};

const isCrossSiteRequest = (req) => {
    const originHeader = req?.headers?.origin;
    const prod = isProduction();

    if (typeof originHeader === 'string' && originHeader.trim()) {
        try {
            const originHostname = new URL(originHeader).hostname.toLowerCase();
            const requestHost = getHostnameWithoutPort(req.get?.('host') || req.headers?.host || '');
            if (requestHost && originHostname) {
                return originHostname !== requestHost;
            }
        } catch (_error) {
            return prod;
        }
    }

    return prod;
};

const getRefreshCookieSettings = (req, config = getAuthConfig()) => {
    const prod = isProduction();
    const secure = prod || isExpressRequestSecure(req);
    const maxAge = config?.refreshSessionTtlMs || DEFAULT_REFRESH_SESSION_TTL_DAYS * MS_PER_DAY;
    const explicitSameSite = typeof process.env.AUTH_COOKIE_SAME_SITE === 'string'
        ? process.env.AUTH_COOKIE_SAME_SITE.trim().toLowerCase()
        : '';

    let sameSite;
    if (explicitSameSite && ['lax', 'strict', 'none'].includes(explicitSameSite)) {
        if (explicitSameSite === 'none' && !secure) {
            sameSite = 'lax';
        } else {
            sameSite = explicitSameSite;
        }
    } else if (secure && isCrossSiteRequest(req)) {
        sameSite = 'none';
    } else {
        sameSite = 'lax';
    }

    if (secure) {
        return {
            cookieName: HOST_REFRESH_COOKIE_NAME,
            options: {
                httpOnly: true,
                secure: true,
                sameSite,
                path: '/',
                maxAge
            }
        };
    }

    return {
        cookieName: DEV_REFRESH_COOKIE_NAME,
        options: {
            httpOnly: true,
            secure: false,
            sameSite: 'lax',
            path: '/auth',
            maxAge
        }
    };
};

module.exports = {
    DEFAULT_JWT_EXPIRES_IN,
    FIXED_JWT_EXPIRES_IN,
    JWT_EXPIRATION_SECONDS,
    DEFAULT_JWT_ISSUER,
    DEFAULT_JWT_AUDIENCE,
    DEFAULT_DEV_ALLOWED_ORIGINS,
    MIN_JWT_SECRET_LENGTH,
    DEFAULT_REFRESH_SESSION_TTL_DAYS,
    DEFAULT_REFRESH_INACTIVITY_DAYS,
    HOST_REFRESH_COOKIE_NAME,
    DEV_REFRESH_COOKIE_NAME,
    getAllowedOrigins,
    parseTrustProxy,
    getRefreshSessionPolicy,
    getAuthConfig,
    validateAuthConfig,
    parseCookieHeader,
    getRefreshCookieSettings,
    hasConsistentHttpsForwardedChain,
    isExpressRequestSecure,
    requireHttpsInProduction,
    isSocketConnectionSecure,
    createRequireEngineWssInProduction,
    createRequireWssInProduction
};
