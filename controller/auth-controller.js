const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const mongoose = require('mongoose');

const User = require('../modal/User');
const {
    FIXED_JWT_EXPIRES_IN,
    MIN_JWT_SECRET_LENGTH,
    getAuthConfig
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
    getConfig = getAuthConfig,
    getOAuthClient = getDefaultGoogleClient,
    isDatabaseReady = () => mongoose.connection.readyState === 1
} = {}) => {
    const googleLogin = async (request, response) => {
        try {
            const rawCredential = request.body?.credential;
            const credential = typeof rawCredential === 'string' ? rawCredential.trim() : '';

            if (!credential) {
                return response.status(400).json({
                    message: 'Google credential token is required.'
                });
            }

            const config = getConfig();
            if (!config.googleClientId || !config.jwtSecret || config.jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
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

            if (userModel === User && !isDatabaseReady()) {
                return response.status(503).json({
                    message: 'Database service is temporarily unavailable.'
                });
            }

            const userDoc = await upsertVerifiedUser({ userModel, verifiedClaims });
            const token = issueApplicationJwt(userDoc.sub, config);

            return response.status(200).json({
                token,
                user: serializeAuthenticatedUser(userDoc)
            });
        } catch (error) {
            if (error?.statusCode) {
                return response.status(error.statusCode).json({
                    message: error.message
                });
            }

            return response.status(500).json({
                message: 'Unable to complete authentication.'
            });
        }
    };

    return { googleLogin };
};

const defaultController = createAuthController();

module.exports = {
    ALLOWED_GOOGLE_ISSUERS,
    JWT_ALGORITHM,
    normalizeEmail,
    isDuplicateKeyError,
    serializeAuthenticatedUser,
    issueApplicationJwt,
    verifyGoogleCredential,
    upsertVerifiedUser,
    createAuthController,
    googleLogin: defaultController.googleLogin
};
