const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const mongoose = require('mongoose');

const User = require('../modal/User');
const RefreshSession = require('../modal/RefreshSession');
const { logUserActivity } = require('../utils/logger');
const {
    DEV_REFRESH_COOKIE_NAME,
    FIXED_JWT_EXPIRES_IN,
    HOST_REFRESH_COOKIE_NAME,
    JWT_EXPIRATION_SECONDS,
    MIN_JWT_SECRET_LENGTH,
    getAuthConfig,
    getRefreshCookieSettings,
    parseCookieHeader
} = require('../config/auth');

const ALLOWED_GOOGLE_ISSUERS = new Set([
    'https://accounts.google.com',
    'accounts.google.com'
]);

const JWT_ALGORITHM = 'HS256';

let cachedOAuthClient = null;
let cachedGoogleClientId = null;

const getDefaultGoogleClient = (googleClientId) => {
    if (!cachedOAuthClient || cachedGoogleClientId !== googleClientId) {
        cachedOAuthClient = new OAuth2Client(googleClientId);
        cachedGoogleClientId = googleClientId;
    }
    return cachedOAuthClient;
};

const normalizeEmail = (email) =>
    typeof email === 'string' ? email.trim().toLowerCase() : '';

const isDuplicateKeyError = (error) =>
    error?.code === 11000 ||
    error?.code === 11001 ||
    (typeof error?.message === 'string' && /E11000|duplicate key/i.test(error.message));

const createIdentityConflictError = () => {
    const error = new Error(
        'Account identity conflict detected. Please sign in with the verified email previously associated with this account.'
    );
    error.statusCode = 409;
    return error;
};

const serializeAuthenticatedUser = (userDoc) => {
    const raw = typeof userDoc?.toObject === 'function' ? userDoc.toObject() : { ...userDoc };
    return {
        _id: raw._id ? String(raw._id) : undefined,
        sub: raw.sub,
        name: raw.name,
        email: raw.email,
        picture: raw.picture || '',
        about: raw.about || '',
        ...(raw.joinedAt ? { joinedAt: raw.joinedAt } : {})
    };
};

const issueApplicationJwt = (sub, config) => {
    // Always sign with fixed 30-minute expiry regardless of any external config override.
    return jwt.sign({}, config.jwtSecret, {
        algorithm: JWT_ALGORITHM,
        expiresIn: FIXED_JWT_EXPIRES_IN,
        issuer: config.jwtIssuer,
        audience: config.jwtAudience,
        subject: sub
    });
};

const computeJwtExpiresAtIso = (token) => {
    const decoded = jwt.decode(token);
    const expMs = typeof decoded?.exp === 'number'
        ? decoded.exp * 1000
        : Date.now() + JWT_EXPIRATION_SECONDS * 1000;
    return new Date(expMs).toISOString();
};

const generateOpaqueRefreshToken = () =>
    crypto.randomBytes(32).toString('base64url');

const hashRefreshToken = (rawToken) =>
    crypto.createHash('sha256').update(String(rawToken)).digest('hex');

const extractRefreshTokenFromRequest = (request) => {
    const cookies = parseCookieHeader(request?.headers?.cookie);
    const rawHost = typeof cookies[HOST_REFRESH_COOKIE_NAME] === 'string'
        ? cookies[HOST_REFRESH_COOKIE_NAME].trim()
        : '';
    if (rawHost) {
        return rawHost;
    }
    const rawDev = typeof cookies[DEV_REFRESH_COOKIE_NAME] === 'string'
        ? cookies[DEV_REFRESH_COOKIE_NAME].trim()
        : '';
    return rawDev || '';
};

const setRefreshCookie = (response, rawRefreshToken, request, config) => {
    const { cookieName, options } = getRefreshCookieSettings(request, config);
    response.cookie(cookieName, rawRefreshToken, options);
};

const clearRefreshCookies = (response, request, config) => {
    const { cookieName, options } = getRefreshCookieSettings(request, config);
    const { maxAge: _maxAge, ...baseOptions } = options;
    response.clearCookie(cookieName, baseOptions);
    if (cookieName !== HOST_REFRESH_COOKIE_NAME) {
        response.clearCookie(HOST_REFRESH_COOKIE_NAME, {
            httpOnly: true,
            secure: true,
            sameSite: options.sameSite,
            path: '/'
        });
    }
    if (cookieName !== DEV_REFRESH_COOKIE_NAME) {
        response.clearCookie(DEV_REFRESH_COOKIE_NAME, {
            httpOnly: true,
            secure: false,
            sameSite: 'lax',
            path: '/auth'
        });
    }
};

const extractUserAgent = (request) => {
    const raw = request?.headers?.['user-agent'];
    return typeof raw === 'string' ? raw.trim().slice(0, 256) : '';
};

const createFallbackRefreshSessionStore = () => {
    const docs = [];
    const matchesQuery = (doc, query = {}) => {
        if (query._id !== undefined && String(doc._id) !== String(query._id)) return false;
        if (query.tokenHash !== undefined && doc.tokenHash !== query.tokenHash) return false;
        if (query.sessionFamilyId !== undefined && doc.sessionFamilyId !== query.sessionFamilyId) return false;
        if (query.revokedAt === null && doc.revokedAt !== null) return false;
        return true;
    };

    return {
        async create(data) {
            const doc = {
                _id: data._id || new mongoose.Types.ObjectId(),
                userSub: data.userSub,
                tokenHash: data.tokenHash,
                sessionFamilyId: data.sessionFamilyId,
                lastUsedAt: data.lastUsedAt || new Date(),
                expiresAt: data.expiresAt,
                revokedAt: data.revokedAt ?? null,
                revocationReason: data.revocationReason ?? null,
                replacedBy: data.replacedBy ?? null,
                userAgent: data.userAgent || '',
                createdAt: new Date(),
                updatedAt: new Date()
            };
            docs.push(doc);
            return { ...doc };
        },
        async findOne(query) {
            const found = docs.find((doc) => matchesQuery(doc, query));
            return found ? { ...found } : null;
        },
        async findOneAndUpdate(query, update, _options = {}) {
            const index = docs.findIndex((doc) => matchesQuery(doc, query));
            if (index === -1) return null;
            Object.assign(docs[index], update.$set || {}, { updatedAt: new Date() });
            return { ...docs[index] };
        },
        async updateMany(query, update) {
            let modifiedCount = 0;
            for (const doc of docs) {
                if (matchesQuery(doc, query)) {
                    Object.assign(doc, update.$set || {}, { updatedAt: new Date() });
                    modifiedCount += 1;
                }
            }
            return { modifiedCount };
        }
    };
};

const classifyGoogleVerifyError = (error) => {
    if (error?.statusCode) {
        return error;
    }

    const code = typeof error?.code === 'string' ? error.code.toUpperCase() : '';
    const message = typeof error?.message === 'string' ? error.message.toLowerCase() : '';
    const status = Number(error?.response?.status || error?.status || 0);

    if (
        ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code) ||
        status >= 500 ||
        message.includes('network') ||
        message.includes('socket hang up') ||
        message.includes('timeout') ||
        message.includes('econn') ||
        message.includes('enotfound') ||
        message.includes('fetch')
    ) {
        const infraError = new Error('Google verification service is temporarily unavailable.');
        infraError.statusCode = 503;
        return infraError;
    }

    if (
        message.includes('token') ||
        message.includes('audience') ||
        message.includes('recipient') ||
        message.includes('issuer') ||
        message.includes('signature') ||
        message.includes('segments') ||
        message.includes('malformed') ||
        message.includes('used too late') ||
        message.includes('jwt') ||
        message.includes('pem') ||
        message.includes('expired')
    ) {
        const authError = new Error('Invalid or expired Google credential.');
        authError.statusCode = 401;
        return authError;
    }

    const fallbackError = new Error('Unable to verify Google credential.');
    fallbackError.statusCode = 503;
    return fallbackError;
};

const verifyGoogleCredential = async ({ credential, googleClientId, oauthClient }) => {
    let ticket;
    try {
        ticket = await oauthClient.verifyIdToken({
            idToken: credential,
            audience: googleClientId
        });
    } catch (error) {
        throw classifyGoogleVerifyError(error);
    }

    const payload = ticket?.getPayload?.();
    if (!payload || typeof payload !== 'object') {
        const error = new Error('Invalid Google token payload.');
        error.statusCode = 401;
        throw error;
    }

    if (payload.aud !== googleClientId) {
        const error = new Error('Invalid Google token audience.');
        error.statusCode = 401;
        throw error;
    }

    if (!ALLOWED_GOOGLE_ISSUERS.has(payload.iss)) {
        const error = new Error('Invalid Google token issuer.');
        error.statusCode = 401;
        throw error;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
        const error = new Error('Google token has expired.');
        error.statusCode = 401;
        throw error;
    }

    if (payload.email_verified !== true) {
        const error = new Error('Google account email is not verified.');
        error.statusCode = 403;
        throw error;
    }

    const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim() : '';
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';

    if (!sub || !email || !name) {
        const error = new Error('Google token is missing required account claims.');
        error.statusCode = 401;
        throw error;
    }

    return {
        sub,
        email,
        email_verified: true,
        name,
        given_name: typeof payload.given_name === 'string' ? payload.given_name.trim() : '',
        family_name: typeof payload.family_name === 'string' ? payload.family_name.trim() : '',
        picture: typeof payload.picture === 'string' ? payload.picture.trim() : ''
    };
};

const buildProfileUpdates = (verifiedClaims) => {
    const updates = {
        email: verifiedClaims.email,
        email_verified: true,
        name: verifiedClaims.name
    };
    if (verifiedClaims.picture) {
        updates.picture = verifiedClaims.picture;
    }
    if (verifiedClaims.given_name) {
        updates.given_name = verifiedClaims.given_name;
    }
    if (verifiedClaims.family_name) {
        updates.family_name = verifiedClaims.family_name;
    }
    return updates;
};

const verifyExistingUserEmailMatch = (userDoc, verifiedEmailNormalized) => {
    const storedEmailNormalized = normalizeEmail(userDoc?.email);
    if (!storedEmailNormalized || storedEmailNormalized !== verifiedEmailNormalized) {
        throw createIdentityConflictError();
    }
};

const upsertVerifiedUser = async ({ userModel, verifiedClaims }) => {
    const verifiedEmailNormalized = normalizeEmail(verifiedClaims.email);
    const updates = buildProfileUpdates(verifiedClaims);

    const existingUser = await userModel.findOne({ sub: verifiedClaims.sub });
    if (existingUser) {
        verifyExistingUserEmailMatch(existingUser, verifiedEmailNormalized);
        return userModel.findOneAndUpdate(
            { sub: verifiedClaims.sub },
            { $set: updates },
            { new: true }
        );
    }

    try {
        const upsertedUser = await userModel.findOneAndUpdate(
            { sub: verifiedClaims.sub },
            {
                $setOnInsert: {
                    sub: verifiedClaims.sub,
                    email: verifiedClaims.email,
                    email_verified: true,
                    name: verifiedClaims.name,
                    given_name: verifiedClaims.given_name,
                    family_name: verifiedClaims.family_name,
                    picture: verifiedClaims.picture,
                    about: ''
                }
            },
            {
                upsert: true,
                new: true,
                setDefaultsOnInsert: true
            }
        );

        verifyExistingUserEmailMatch(upsertedUser, verifiedEmailNormalized);
        return upsertedUser;
    } catch (error) {
        if (error?.statusCode === 409) {
            throw error;
        }
        if (!isDuplicateKeyError(error)) {
            throw error;
        }

        const racedUser = await userModel.findOne({ sub: verifiedClaims.sub });
        if (!racedUser) {
            throw error;
        }

        verifyExistingUserEmailMatch(racedUser, verifiedEmailNormalized);
        return userModel.findOneAndUpdate(
            { sub: verifiedClaims.sub },
            { $set: updates },
            { new: true }
        );
    }
};

const createAuthController = ({
    userModel = User,
    refreshSessionModel,
    getConfig = getAuthConfig,
    getOAuthClient = getDefaultGoogleClient,
    isDatabaseReady = () => mongoose.connection.readyState === 1,
    generateRefreshToken = generateOpaqueRefreshToken
} = {}) => {
    const effectiveRefreshModel =
        refreshSessionModel !== undefined
            ? refreshSessionModel
            : (userModel === User ? RefreshSession : createFallbackRefreshSessionStore());

    const isUsingRealMongo = () =>
        userModel === User || effectiveRefreshModel === RefreshSession;

    const googleLogin = async (request, response) => {
        try {
            const rawCredential = request.body?.credential;
            const credential = typeof rawCredential === 'string' ? rawCredential.trim() : '';

            if (!credential) {
                logUserActivity('auth.login.failed', { statusCode: 400, reason: 'missing_credential', ip: request.ip || null }, 'warn');
                return response.status(400).json({
                    message: 'Google credential token is required.'
                });
            }

            const config = getConfig();
            if (!config.googleClientId || !config.jwtSecret || config.jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
                logUserActivity('auth.login.failed', { statusCode: 500, reason: 'auth_not_configured' }, 'error');
                return response.status(500).json({
                    message: 'Authentication service is not configured.'
                });
            }

            const oauthClient = getOAuthClient(config.googleClientId);
            const verifiedClaims = await verifyGoogleCredential({
                credential,
                googleClientId: config.googleClientId,
                oauthClient
            });

            if (isUsingRealMongo() && !isDatabaseReady()) {
                logUserActivity('auth.login.failed', { statusCode: 503, reason: 'database_unavailable' }, 'error');
                return response.status(503).json({
                    message: 'Database service is temporarily unavailable.'
                });
            }

            const userDoc = await upsertVerifiedUser({ userModel, verifiedClaims });
            const now = new Date();
            const rawRefreshToken = generateRefreshToken();
            const tokenHash = hashRefreshToken(rawRefreshToken);
            const sessionFamilyId = crypto.randomUUID();
            const sessionTtlMs = config.refreshSessionTtlMs || (30 * 24 * 60 * 60 * 1000);

            await effectiveRefreshModel.create({
                userSub: userDoc.sub,
                tokenHash,
                sessionFamilyId,
                lastUsedAt: now,
                expiresAt: new Date(now.getTime() + sessionTtlMs),
                revokedAt: null,
                userAgent: extractUserAgent(request)
            });

            setRefreshCookie(response, rawRefreshToken, request, config);
            const token = issueApplicationJwt(userDoc.sub, config);
            const expiresAt = computeJwtExpiresAtIso(token);

            logUserActivity('auth.login.success', {
                userSub: userDoc.sub,
                email: userDoc.email,
                userId: userDoc._id ? String(userDoc._id) : null,
                sessionFamilyId,
                ip: request.ip || null
            });

            return response.status(200).json({
                token,
                user: serializeAuthenticatedUser(userDoc),
                expiresAt
            });
        } catch (error) {
            if (error?.statusCode) {
                logUserActivity('auth.login.failed', {
                    statusCode: error.statusCode,
                    reason: error.message,
                    ip: request.ip || null
                }, error.statusCode >= 500 ? 'error' : 'warn');
                return response.status(error.statusCode).json({
                    message: error.message
                });
            }

            logUserActivity('auth.login.failed', {
                statusCode: 500,
                reason: error?.message || 'unexpected_error',
                ip: request.ip || null
            }, 'error');
            return response.status(500).json({
                message: 'Unable to complete authentication.'
            });
        }
    };

    const refreshSession = async (request, response) => {
        const config = getConfig();
        try {
            if (!config.jwtSecret || config.jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
                return response.status(500).json({
                    message: 'Authentication service is not configured.'
                });
            }

            const rawRefreshToken = extractRefreshTokenFromRequest(request);
            if (!rawRefreshToken) {
                clearRefreshCookies(response, request, config);
                return response.status(401).json({
                    message: 'Refresh session is missing.'
                });
            }

            if (isUsingRealMongo() && !isDatabaseReady()) {
                return response.status(503).json({
                    message: 'Database service is temporarily unavailable.'
                });
            }

            const tokenHash = hashRefreshToken(rawRefreshToken);
            const existing = await effectiveRefreshModel.findOne({ tokenHash });
            if (!existing) {
                clearRefreshCookies(response, request, config);
                return response.status(401).json({
                    message: 'Invalid refresh session.'
                });
            }

            const now = new Date();
            const nowMs = now.getTime();

            if (existing.revokedAt) {
                let replayDetected = false;
                if (existing.revocationReason === 'rotated' || existing.replacedBy) {
                    replayDetected = true;
                    await effectiveRefreshModel.updateMany(
                        { sessionFamilyId: existing.sessionFamilyId, revokedAt: null },
                        {
                            $set: {
                                revokedAt: now,
                                revocationReason: 'replay_detected'
                            }
                        }
                    );
                }
                logUserActivity(
                    replayDetected ? 'auth.refresh.replay_detected' : 'auth.refresh.failed',
                    {
                        userSub: existing.userSub || null,
                        sessionFamilyId: existing.sessionFamilyId,
                        reason: existing.revocationReason || 'revoked',
                        ip: request.ip || null
                    },
                    'warn'
                );
                clearRefreshCookies(response, request, config);
                return response.status(401).json({
                    message: 'Refresh session has been revoked.'
                });
            }

            const expiresAtMs = existing.expiresAt ? new Date(existing.expiresAt).getTime() : 0;
            if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
                await effectiveRefreshModel.findOneAndUpdate(
                    { _id: existing._id, revokedAt: null },
                    {
                        $set: {
                            revokedAt: now,
                            revocationReason: 'expired'
                        }
                    },
                    { new: true }
                );
                clearRefreshCookies(response, request, config);
                return response.status(401).json({
                    message: 'Refresh session has expired.'
                });
            }

            const inactivityTtlMs = config.refreshInactivityTtlMs || (14 * 24 * 60 * 60 * 1000);
            const lastUsedAtMs = existing.lastUsedAt ? new Date(existing.lastUsedAt).getTime() : 0;
            if (!Number.isFinite(lastUsedAtMs) || (nowMs - lastUsedAtMs) >= inactivityTtlMs) {
                await effectiveRefreshModel.findOneAndUpdate(
                    { _id: existing._id, revokedAt: null },
                    {
                        $set: {
                            revokedAt: now,
                            revocationReason: 'inactive'
                        }
                    },
                    { new: true }
                );
                clearRefreshCookies(response, request, config);
                return response.status(401).json({
                    message: 'Refresh session expired due to inactivity.'
                });
            }

            const userDoc = await userModel.findOne({ sub: existing.userSub });
            if (!userDoc) {
                await effectiveRefreshModel.updateMany(
                    { sessionFamilyId: existing.sessionFamilyId, revokedAt: null },
                    {
                        $set: {
                            revokedAt: now,
                            revocationReason: 'user_not_found'
                        }
                    }
                );
                clearRefreshCookies(response, request, config);
                return response.status(401).json({
                    message: 'Account associated with this session was not found.'
                });
            }

            const nextSessionId = new mongoose.Types.ObjectId();
            const newRawRefreshToken = generateRefreshToken();
            const newTokenHash = hashRefreshToken(newRawRefreshToken);

            const invalidatedOld = await effectiveRefreshModel.findOneAndUpdate(
                { _id: existing._id, revokedAt: null },
                {
                    $set: {
                        revokedAt: now,
                        revocationReason: 'rotated',
                        lastUsedAt: now,
                        replacedBy: nextSessionId
                    }
                },
                { new: true }
            );

            if (!invalidatedOld) {
                await effectiveRefreshModel.updateMany(
                    { sessionFamilyId: existing.sessionFamilyId, revokedAt: null },
                    {
                        $set: {
                            revokedAt: now,
                            revocationReason: 'replay_detected'
                        }
                    }
                );
                clearRefreshCookies(response, request, config);
                return response.status(401).json({
                    message: 'Refresh session has been revoked.'
                });
            }

            await effectiveRefreshModel.create({
                _id: nextSessionId,
                userSub: existing.userSub,
                tokenHash: newTokenHash,
                sessionFamilyId: existing.sessionFamilyId,
                lastUsedAt: now,
                expiresAt: existing.expiresAt,
                revokedAt: null,
                userAgent: extractUserAgent(request)
            });

            setRefreshCookie(response, newRawRefreshToken, request, config);
            const token = issueApplicationJwt(userDoc.sub, config);
            const expiresAt = computeJwtExpiresAtIso(token);

            logUserActivity('auth.refresh.success', {
                userSub: userDoc.sub,
                email: userDoc.email,
                sessionFamilyId: existing.sessionFamilyId,
                ip: request.ip || null
            });

            return response.status(200).json({
                token,
                user: serializeAuthenticatedUser(userDoc),
                expiresAt
            });
        } catch (error) {
            logUserActivity('auth.refresh.failed', {
                statusCode: 500,
                reason: error?.message || 'refresh_error'
            }, 'error');
            return response.status(500).json({
                message: 'Unable to refresh authentication session.'
            });
        }
    };

    const logout = async (request, response) => {
        const config = getConfig();
        try {
            let loggedUserSub = null;
            let loggedUserEmail = null;
            let loggedSessionFamilyId = null;

            const rawRefreshToken = extractRefreshTokenFromRequest(request);
            if (rawRefreshToken && (!isUsingRealMongo() || isDatabaseReady())) {
                const tokenHash = hashRefreshToken(rawRefreshToken);
                const existing = await effectiveRefreshModel.findOne({ tokenHash });
                if (existing) {
                    loggedUserSub = existing.userSub || null;
                    loggedSessionFamilyId = existing.sessionFamilyId || null;

                    const now = new Date();
                    await effectiveRefreshModel.updateMany(
                        { sessionFamilyId: existing.sessionFamilyId, revokedAt: null },
                        {
                            $set: {
                                revokedAt: now,
                                revocationReason: 'logout'
                            }
                        }
                    );

                    if (loggedUserSub) {
                        try {
                            const userDoc = await userModel.findOne({ sub: loggedUserSub });
                            loggedUserEmail = userDoc?.email || null;
                        } catch (_lookupErr) {
                            loggedUserEmail = null;
                        }
                    }
                }
            }

            clearRefreshCookies(response, request, config);
            logUserActivity(
                loggedUserSub ? 'auth.logout.success' : 'auth.logout.completed',
                {
                    userSub: loggedUserSub,
                    email: loggedUserEmail,
                    sessionFamilyId: loggedSessionFamilyId,
                    hadActiveSession: Boolean(loggedUserSub),
                    ip: request.ip || null
                }
            );
            return response.status(200).json({
                message: 'Logged out successfully.'
            });
        } catch (error) {
            clearRefreshCookies(response, request, config);
            logUserActivity('auth.logout.failed', { reason: error?.message || 'logout_error' }, 'error');
            return response.status(500).json({
                message: 'Unable to complete logout.'
            });
        }
    };

    return { googleLogin, refreshSession, logout };
};

const defaultController = createAuthController();

module.exports = {
    ALLOWED_GOOGLE_ISSUERS,
    JWT_ALGORITHM,
    normalizeEmail,
    isDuplicateKeyError,
    serializeAuthenticatedUser,
    issueApplicationJwt,
    computeJwtExpiresAtIso,
    generateOpaqueRefreshToken,
    hashRefreshToken,
    verifyGoogleCredential,
    upsertVerifiedUser,
    createAuthController,
    googleLogin: defaultController.googleLogin,
    refreshSession: defaultController.refreshSession,
    logout: defaultController.logout
};
