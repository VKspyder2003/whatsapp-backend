const jwt = require('jsonwebtoken');
const { FIXED_JWT_EXPIRES_IN, getAuthConfig, MIN_JWT_SECRET_LENGTH } = require('../config/auth');

const ALLOWED_JWT_ALGORITHMS = ['HS256'];

const createAuthError = (message, { statusCode = 401, code = 'AUTH_INVALID' } = {}) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    error.data = { code };
    return error;
};

const verifyApplicationJwt = (token, config) => {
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

        return { sub: verifiedSub };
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

const createRequireAuth = ({ getConfig = getAuthConfig } = {}) => {
    return (request, response, next) => {
        const authHeader = request.headers?.authorization;
        if (typeof authHeader !== 'string' || !authHeader.trim()) {
            return response.status(401).json({ message: 'Authentication required.' });
        }

        const parts = authHeader.trim().split(/\s+/);
        if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
            return response.status(401).json({ message: 'Invalid authorization header format.' });
        }

        try {
            request.user = verifyApplicationJwt(parts[1], getConfig());
            return next();
        } catch (error) {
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
            return next(createAuthError('Authentication required.', {
                statusCode: 401,
                code: 'AUTH_REQUIRED'
            }));
        }

        try {
            const verifiedUser = verifyApplicationJwt(token, getConfig());
            socket.user = verifiedUser;
            socket.data = {
                ...(socket.data || {}),
                user: verifiedUser
            };
            return next();
        } catch (error) {
            return next(error);
        }
    };
};

const requireAuth = createRequireAuth();
const requireSocketAuth = createRequireSocketAuth();

module.exports = {
    ALLOWED_JWT_ALGORITHMS,
    verifyApplicationJwt,
    createRequireAuth,
    createRequireSocketAuth,
    requireAuth,
    requireSocketAuth
};
