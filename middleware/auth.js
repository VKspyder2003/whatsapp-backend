const jwt = require('jsonwebtoken');
const { logUserActivity } = require('../utils/logger');
const {
    FIXED_JWT_EXPIRES_IN,
    JWT_EXPIRATION_SECONDS,
    getAllowedOrigins,
    getAuthConfig,
    MIN_JWT_SECRET_LENGTH
} = require('../config/auth');

const ALLOWED_JWT_ALGORITHMS = ['HS256'];
const SIMPLE_FORM_CONTENT_TYPES = [
    'application/x-www-form-urlencoded',
    'multipart/form-data',
    'text/plain'
];

const createAuthError = (message, { statusCode = 401, code = 'AUTH_INVALID' } = {}) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    error.data = { code };
    return error;
};

const verifyApplicationJwtDetails = (token, config) => {
    if (!config?.jwtSecret || config.jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
        throw createAuthError('Authentication service is unavailable.', {
            statusCode: 500,
            code: 'AUTH_UNAVAILABLE'
        });
    }

    try {
        const decoded = jwt.verify(token, config.jwtSecret, {
            algorithms: ALLOWED_JWT_ALGORITHMS,
            issuer: config.jwtIssuer,
            audience: config.jwtAudience,
            maxAge: FIXED_JWT_EXPIRES_IN
        });

        const verifiedSub = typeof decoded?.sub === 'string' ? decoded.sub.trim() : '';
        if (!verifiedSub) {
            throw createAuthError('Invalid authentication token.', {
                statusCode: 401,
                code: 'AUTH_INVALID'
            });
        }

        const expMs = typeof decoded?.exp === 'number'
            ? decoded.exp * 1000
            : Date.now() + JWT_EXPIRATION_SECONDS * 1000;
        const maxAgeMs = typeof decoded?.iat === 'number'
            ? (decoded.iat + JWT_EXPIRATION_SECONDS) * 1000
            : expMs;

        return {
            sub: verifiedSub,
            expiresAtMs: Math.min(expMs, maxAgeMs)
        };
    } catch (error) {
        if (error?.statusCode) {
            throw error;
        }
        if (error?.name === 'TokenExpiredError') {
            throw createAuthError('Authentication token has expired.', {
                statusCode: 401,
                code: 'AUTH_EXPIRED'
            });
        }
        throw createAuthError('Invalid authentication token.', {
            statusCode: 401,
            code: 'AUTH_INVALID'
        });
    }
};

const verifyApplicationJwt = (token, config) => {
    const verified = verifyApplicationJwtDetails(token, config);
    return { sub: verified.sub };
};

const createRequireAuth = ({ getConfig = getAuthConfig } = {}) => {
    return (request, response, next) => {
        const cleanPath = (typeof request.originalUrl === 'string' ? request.originalUrl : request.url || '').split('?')[0];
        const authHeader = request.headers?.authorization;
        if (typeof authHeader !== 'string' || !authHeader.trim()) {
            logUserActivity('auth.bearer.rejected', { path: cleanPath, reason: 'missing_header' }, 'warn');
            return response.status(401).json({ message: 'Authentication required.' });
        }

        const parts = authHeader.trim().split(/\s+/);
        if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
            logUserActivity('auth.bearer.rejected', { path: cleanPath, reason: 'invalid_header_format' }, 'warn');
            return response.status(401).json({ message: 'Invalid authorization header format.' });
        }

        try {
            request.user = verifyApplicationJwt(parts[1], getConfig());
            return next();
        } catch (error) {
            logUserActivity('auth.bearer.rejected', {
                path: cleanPath,
                code: error?.code || 'AUTH_INVALID',
                reason: error?.message || 'invalid_token'
            }, 'warn');
            return response.status(error?.statusCode || 401).json({
                message: error?.message || 'Invalid authentication token.'
            });
        }
    };
};

const createRequireSocketAuth = ({ getConfig = getAuthConfig } = {}) => {
    return (socket, next) => {
        const rawToken = socket?.handshake?.auth?.token;
        const token = typeof rawToken === 'string' ? rawToken.trim() : '';

        if (!token) {
            logUserActivity('socket.auth.rejected', { code: 'AUTH_REQUIRED', reason: 'missing_token' }, 'warn');
            return next(createAuthError('Authentication required.', {
                statusCode: 401,
                code: 'AUTH_REQUIRED'
            }));
        }

        try {
            const verified = verifyApplicationJwtDetails(token, getConfig());
            const verifiedUser = { sub: verified.sub };
            socket.user = verifiedUser;
            socket.data = {
                ...(socket.data || {}),
                user: verifiedUser,
                authExpiresAt: verified.expiresAtMs
            };
            return next();
        } catch (error) {
            logUserActivity('socket.auth.rejected', {
                code: error?.code || 'AUTH_INVALID',
                reason: error?.message || 'invalid_token'
            }, 'warn');
            return next(error);
        }
    };
};

const requireAuth = createRequireAuth();
const requireSocketAuth = createRequireSocketAuth();

const createRequireAuthCsrf = ({ getAllowedOriginsList = getAllowedOrigins } = {}) => {
    return (request, response, next) => {
        let allowedOrigins;
        try {
            allowedOrigins = getAllowedOriginsList();
        } catch (_error) {
            return response.status(500).json({ message: 'Origin configuration is invalid.' });
        }

        const originHeader = typeof request.headers?.origin === 'string'
            ? request.headers.origin.trim()
            : '';

        if (originHeader) {
            if (!allowedOrigins.includes(originHeader)) {
                return response.status(403).json({
                    message: 'CSRF validation failed: untrusted request origin.'
                });
            }
        } else {
            const refererHeader = typeof request.headers?.referer === 'string'
                ? request.headers.referer.trim()
                : '';
            if (!refererHeader) {
                return response.status(403).json({
                    message: 'CSRF validation failed: Origin header is required.'
                });
            }

            let refererOrigin = '';
            try {
                refererOrigin = new URL(refererHeader).origin;
            } catch (_error) {
                return response.status(403).json({
                    message: 'CSRF validation failed: invalid Referer header.'
                });
            }

            if (!allowedOrigins.includes(refererOrigin)) {
                return response.status(403).json({
                    message: 'CSRF validation failed: untrusted request origin.'
                });
            }
        }

        const contentTypeHeader = typeof request.headers?.['content-type'] === 'string'
            ? request.headers['content-type'].toLowerCase()
            : '';
        if (SIMPLE_FORM_CONTENT_TYPES.some((disallowed) => contentTypeHeader.includes(disallowed))) {
            return response.status(403).json({
                message: 'CSRF validation failed: unsupported content type.'
            });
        }

        const requestedWith = typeof request.headers?.['x-requested-with'] === 'string'
            ? request.headers['x-requested-with'].trim().toLowerCase()
            : '';
        if (requestedWith !== 'xmlhttprequest') {
            return response.status(403).json({
                message: 'CSRF validation failed: missing X-Requested-With header.'
            });
        }

        return next();
    };
};

const requireAuthCsrf = createRequireAuthCsrf();

module.exports = {
    ALLOWED_JWT_ALGORITHMS,
    createAuthError,
    verifyApplicationJwt,
    verifyApplicationJwtDetails,
    createRequireAuth,
    createRequireSocketAuth,
    createRequireAuthCsrf,
    requireAuth,
    requireSocketAuth,
    requireAuthCsrf
};
