const crypto = require('crypto');

const REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_KEY_PATTERN = /(token|secret|password|credential|authorization|cookie|set-cookie|apikey|api_key|tokenhash|privatekey)/i;
const JWT_VALUE_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_VALUE_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

const sanitizeString = (value) => {
    if (typeof value !== 'string') {
        return value;
    }
    return value
        .replace(BEARER_VALUE_PATTERN, `Bearer ${REDACTED_VALUE}`)
        .replace(JWT_VALUE_PATTERN, REDACTED_VALUE);
};

const sanitizeLogValue = (value, depth = 0, seen = new WeakSet()) => {
    if (value === null || value === undefined) {
        return value;
    }

    if (typeof value === 'string') {
        return sanitizeString(value);
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }

    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }

    if (value instanceof Error) {
        return {
            name: value.name,
            message: sanitizeString(value.message || '')
        };
    }

    if (depth >= 4) {
        return '[TRUNCATED]';
    }

    if (typeof value === 'object') {
        if (seen.has(value)) {
            return '[CIRCULAR]';
        }
        seen.add(value);

        if (Array.isArray(value)) {
            return value.map((item) => sanitizeLogValue(item, depth + 1, seen));
        }

        const sanitized = {};
        for (const [key, val] of Object.entries(value)) {
            if (SENSITIVE_KEY_PATTERN.test(key)) {
                sanitized[key] = REDACTED_VALUE;
            } else {
                sanitized[key] = sanitizeLogValue(val, depth + 1, seen);
            }
        }
        return sanitized;
    }

    return String(value);
};

const formatLogEntry = (level, event, meta = {}) => {
    const safeMeta = sanitizeLogValue(meta && typeof meta === 'object' ? meta : { detail: meta });
    return JSON.stringify({
        timestamp: new Date().toISOString(),
        level,
        event,
        ...safeMeta
    });
};

const logger = {
    info(event, meta = {}) {
        console.log(formatLogEntry('info', event, meta));
    },
    warn(event, meta = {}) {
        console.warn(formatLogEntry('warn', event, meta));
    },
    error(event, meta = {}) {
        console.error(formatLogEntry('error', event, meta));
    }
};

const logUserActivity = (event, meta = {}, level = 'info') => {
    const fn = typeof logger[level] === 'function' ? logger[level] : logger.info;
    fn(event, meta);
};

const createRequestLoggerMiddleware = ({ logFn = logUserActivity } = {}) => {
    return (request, response, next) => {
        const startedAt = Date.now();
        const requestId = crypto.randomUUID();
        request.requestId = requestId;

        response.on('finish', () => {
            const rawUrl = typeof request.originalUrl === 'string'
                ? request.originalUrl
                : (request.url || '');
            const cleanPath = rawUrl.split('?')[0];
            const statusCode = response.statusCode;
            const level = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';

            logFn('http.request', {
                requestId,
                method: request.method,
                path: cleanPath,
                statusCode,
                durationMs: Date.now() - startedAt,
                userSub: request.user?.sub || null,
                ip: request.ip || null
            }, level);
        });

        next();
    };
};

module.exports = {
    REDACTED_VALUE,
    sanitizeLogValue,
    formatLogEntry,
    logger,
    logUserActivity,
    createRequestLoggerMiddleware
};
