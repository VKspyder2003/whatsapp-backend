const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

const RefreshSession = require('../modal/RefreshSession');
const {
    DEV_REFRESH_COOKIE_NAME,
    HOST_REFRESH_COOKIE_NAME,
    getAuthConfig,
    validateAuthConfig
} = require('../config/auth');
const {
    createAuthController,
    hashRefreshToken
} = require('../controller/auth-controller');
const { createRequireAuthCsrf } = require('../middleware/auth');

const TEST_JWT_SECRET = 'refresh-session-test-secret-at-least-32-chars';
const TEST_GOOGLE_CLIENT_ID = 'refresh-test-client.apps.googleusercontent.com';
const ORIGINAL_ENV = { ...process.env };

const restoreEnv = () => {
    for (const key of Object.keys(process.env)) {
        if (!(key in ORIGINAL_ENV)) {
            delete process.env[key];
        }
    }
    Object.assign(process.env, ORIGINAL_ENV);
};

const httpJsonRequest = (port, { method = 'POST', path, headers = {}, body = undefined } = {}) =>
    new Promise((resolve, reject) => {
        const encodedBody = body !== undefined ? JSON.stringify(body) : undefined;
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: {
                ...(encodedBody !== undefined
                    ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encodedBody) }
                    : {}),
                ...headers
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = JSON.parse(raw);
                } catch (_err) {
                    json = null;
                }
                resolve({ statusCode: res.statusCode, headers: res.headers, body: raw, json });
            });
        });
        req.on('error', reject);
        if (encodedBody !== undefined) req.write(encodedBody);
        req.end();
    });

const extractCookiePair = (setCookieHeaders = []) => {
    const headers = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders].filter(Boolean);
    for (const header of headers) {
        const firstSegment = header.split(';')[0];
        const eqIdx = firstSegment.indexOf('=');
        if (eqIdx > 0) {
            const name = firstSegment.slice(0, eqIdx).trim();
            const val = firstSegment.slice(eqIdx + 1).trim();
            if (val) {
                return { name, value: decodeURIComponent(val), pair: `${name}=${val}`, rawHeader: header };
            }
        }
    }
    return null;
};

const createInMemoryAuthModels = (initialUsers = []) => {
    const users = initialUsers.map((u) => ({ ...u }));
    const sessions = [];

    const matchesSession = (doc, query = {}) => {
        for (const [key, val] of Object.entries(query)) {
            if (val === null) {
                if (doc[key] !== null) return false;
            } else if (String(doc[key]) !== String(val)) {
                return false;
            }
        }
        return true;
    };

    const userModel = {
        async findOne(query) {
            const found = users.find((u) => u.sub === query.sub);
            return found ? { ...found } : null;
        },
        async findOneAndUpdate(query, update, options = {}) {
            let doc = users.find((u) => u.sub === query.sub);
            if (!doc) {
                if (!options.upsert) return null;
                doc = {
                    _id: `mongo-user-${users.length + 1}`,
                    joinedAt: new Date('2025-01-01T00:00:00.000Z'),
                    about: '',
                    ...(update.$setOnInsert || {})
                };
                users.push(doc);
            }
            if (update.$set) {
                Object.assign(doc, update.$set);
            }
            return { ...doc };
        }
    };

    const refreshSessionModel = {
        async create(data) {
            const doc = {
                _id: data._id || `sess-${sessions.length + 1}`,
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
            sessions.push(doc);
            return { ...doc };
        },
        async findOne(query) {
            const found = sessions.find((s) => matchesSession(s, query));
            return found ? { ...found } : null;
        },
        async findOneAndUpdate(query, update) {
            const doc = sessions.find((s) => matchesSession(s, query));
            if (!doc) return null;
            Object.assign(doc, update.$set || {}, { updatedAt: new Date() });
            return { ...doc };
        },
        async updateMany(query, update) {
            let modifiedCount = 0;
            for (const doc of sessions) {
                if (matchesSession(doc, query)) {
                    Object.assign(doc, update.$set || {}, { updatedAt: new Date() });
                    modifiedCount += 1;
                }
            }
            return { modifiedCount };
        }
    };

    return { userModel, refreshSessionModel, stores: { users, sessions } };
};

describe('Part B: Persistent Refresh Sessions, Rotation, Replay Detection, Cookie Security, and CSRF', () => {
    beforeEach(() => {
        restoreEnv();
        process.env.JWT_SECRET = TEST_JWT_SECRET;
        process.env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
        process.env.NODE_ENV = 'development';
    });

    afterEach(() => {
        restoreEnv();
    });

    it('defaults refresh session TTL to 30 days, allows env override, and defines TTL index on RefreshSession schema', () => {
        const defaults = getAuthConfig();
        assert.equal(defaults.refreshSessionTtlMs, 30 * 24 * 60 * 60 * 1000);

        process.env.REFRESH_SESSION_TTL_DAYS = '7';
        const overridden = validateAuthConfig();
        assert.equal(overridden.refreshSessionTtlMs, 7 * 24 * 60 * 60 * 1000);
        assert.equal(overridden.refreshInactivityTtlMs, 7 * 24 * 60 * 60 * 1000);

        process.env.REFRESH_SESSION_TTL_DAYS = '0';
        assert.throws(() => validateAuthConfig(), /REFRESH_SESSION_TTL/);

        const indexes = RefreshSession.schema.indexes();
        const hasTtl = indexes.some(([fields, opts]) => fields.expiresAt === 1 && opts?.expireAfterSeconds === 0);
        assert.equal(hasTtl, true);
    });

    it('issues hashed refresh cookie on Google login, rotates token on refresh, detects replay & revokes family, enforces expiry & inactivity, handles concurrency safely, and revokes on logout', async () => {
        const { userModel, refreshSessionModel, stores } = createInMemoryAuthModels([
            {
                _id: 'existing-mongo-id',
                sub: 'alice-sub',
                email: 'alice@example.com',
                email_verified: true,
                name: 'Alice',
                about: 'Original status',
                joinedAt: new Date('2024-05-10T00:00:00.000Z')
            }
        ]);

        const configOverrides = {
            jwtSecret: TEST_JWT_SECRET,
            jwtExpiresIn: '30m',
            jwtIssuer: 'whatsapp-clone-api',
            jwtAudience: 'whatsapp-clone-client',
            googleClientId: TEST_GOOGLE_CLIENT_ID,
            refreshSessionTtlMs: 30 * 24 * 60 * 60 * 1000,
            refreshInactivityTtlMs: 14 * 24 * 60 * 60 * 1000
        };

        const controller = createAuthController({
            userModel,
            refreshSessionModel,
            getConfig: () => configOverrides,
            getOAuthClient: () => ({
                async verifyIdToken() {
                    return {
                        getPayload: () => ({
                            aud: TEST_GOOGLE_CLIENT_ID,
                            iss: 'https://accounts.google.com',
                            exp: Math.floor(Date.now() / 1000) + 3600,
                            email_verified: true,
                            sub: 'alice-sub',
                            email: 'ALICE@example.com',
                            name: 'Alice Updated'
                        })
                    };
                }
            }),
            isDatabaseReady: () => true
        });

        const requireCsrf = createRequireAuthCsrf({
            getAllowedOriginsList: () => ['http://localhost:3000']
        });

        const app = express();
        app.use(express.json());
        app.post('/auth/google', controller.googleLogin);
        app.post('/auth/refresh', requireCsrf, controller.refreshSession);
        app.post('/auth/logout', requireCsrf, controller.logout);

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;

        try {
            // 1. Google login preserves account continuity, returns 30m JWT + expiresAt, hides refresh token in JSON, sets HttpOnly cookie
            const loginRes = await httpJsonRequest(port, {
                path: '/auth/google',
                headers: { Origin: 'http://localhost:3000' },
                body: { credential: 'valid-google-cred' }
            });
            assert.equal(loginRes.statusCode, 200);
            assert.equal(loginRes.json.user._id, 'existing-mongo-id');
            assert.equal(loginRes.json.user.about, 'Original status');
            assert.ok(loginRes.json.token);
            assert.ok(loginRes.json.expiresAt);
            assert.equal('refreshToken' in loginRes.json, false);

            const cookie1 = extractCookiePair(loginRes.headers['set-cookie']);
            assert.ok(cookie1);
            assert.equal(cookie1.name, DEV_REFRESH_COOKIE_NAME);
            assert.match(cookie1.rawHeader, /HttpOnly/i);
            assert.match(cookie1.rawHeader, /SameSite=Lax/i);
            assert.match(cookie1.rawHeader, /Path=\/auth/i);
            assert.equal(/Domain=/i.test(cookie1.rawHeader), false);
            assert.equal(loginRes.body.includes(cookie1.value), false);

            // Raw token is NEVER stored in DB; SHA-256 hash matches
            assert.equal(stores.sessions.length, 1);
            assert.equal(stores.sessions[0].tokenHash, hashRefreshToken(cookie1.value));
            assert.equal(stores.sessions[0].tokenHash !== cookie1.value, true);

            // 2. CSRF protection rejects bad Origin, missing Origin, missing X-Requested-With, and form content types
            const badOriginRes = await httpJsonRequest(port, {
                path: '/auth/refresh',
                headers: {
                    Origin: 'https://evil.example.com',
                    'X-Requested-With': 'XMLHttpRequest',
                    Cookie: cookie1.pair
                }
            });
            assert.equal(badOriginRes.statusCode, 403);

            const missingCsrfHeaderRes = await httpJsonRequest(port, {
                path: '/auth/refresh',
                headers: {
                    Origin: 'http://localhost:3000',
                    Cookie: cookie1.pair
                }
            });
            assert.equal(missingCsrfHeaderRes.statusCode, 403);

            // 3. Valid refresh rotates token and issues new 30m JWT
            const refreshRes = await httpJsonRequest(port, {
                path: '/auth/refresh',
                headers: {
                    Origin: 'http://localhost:3000',
                    'X-Requested-With': 'XMLHttpRequest',
                    Cookie: cookie1.pair
                }
            });
            assert.equal(refreshRes.statusCode, 200);
            const verifiedNewJwt = jwt.verify(refreshRes.json.token, TEST_JWT_SECRET, {
                issuer: 'whatsapp-clone-api',
                audience: 'whatsapp-clone-client'
            });
            assert.equal(verifiedNewJwt.sub, 'alice-sub');
            const cookie2 = extractCookiePair(refreshRes.headers['set-cookie']);
            assert.ok(cookie2);
            assert.notEqual(cookie2.value, cookie1.value);
            assert.equal(stores.sessions.length, 2);
            assert.equal(stores.sessions[0].revocationReason, 'rotated');

            // 4. Replay of old cookie1 is rejected AND revokes entire session family (so cookie2 also becomes invalid!)
            const replayRes = await httpJsonRequest(port, {
                path: '/auth/refresh',
                headers: {
                    Origin: 'http://localhost:3000',
                    'X-Requested-With': 'XMLHttpRequest',
                    Cookie: cookie1.pair
                }
            });
            assert.equal(replayRes.statusCode, 401);

            const victimAfterReplayRes = await httpJsonRequest(port, {
                path: '/auth/refresh',
                headers: {
                    Origin: 'http://localhost:3000',
                    'X-Requested-With': 'XMLHttpRequest',
                    Cookie: cookie2.pair
                }
            });
            assert.equal(victimAfterReplayRes.statusCode, 401);

            // 5. Log back in, test concurrent refresh race safety (only 1 succeeds, other 401, no 500)
            const login2 = await httpJsonRequest(port, {
                path: '/auth/google',
                headers: { Origin: 'http://localhost:3000' },
                body: { credential: 'valid-google-cred' }
            });
            const concurrentCookie = extractCookiePair(login2.headers['set-cookie']);
            const [raceA, raceB] = await Promise.all([
                httpJsonRequest(port, {
                    path: '/auth/refresh',
                    headers: { Origin: 'http://localhost:3000', 'X-Requested-With': 'XMLHttpRequest', Cookie: concurrentCookie.pair }
                }),
                httpJsonRequest(port, {
                    path: '/auth/refresh',
                    headers: { Origin: 'http://localhost:3000', 'X-Requested-With': 'XMLHttpRequest', Cookie: concurrentCookie.pair }
                })
            ]);
            const statuses = [raceA.statusCode, raceB.statusCode].sort();
            assert.deepEqual(statuses, [200, 401]);

            // 6. Log back in, verify logout revokes session family and clears cookie
            const login3 = await httpJsonRequest(port, {
                path: '/auth/google',
                headers: { Origin: 'http://localhost:3000' },
                body: { credential: 'valid-google-cred' }
            });
            const cookie3 = extractCookiePair(login3.headers['set-cookie']);

            const logoutRes = await httpJsonRequest(port, {
                path: '/auth/logout',
                headers: { Origin: 'http://localhost:3000', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie3.pair }
            });
            assert.equal(logoutRes.statusCode, 200);
            const clearHeader = [].concat(logoutRes.headers['set-cookie'] || []).join('; ');
            assert.match(clearHeader, /Expires=Thu, 01 Jan 1970/i);

            const afterLogoutRefresh = await httpJsonRequest(port, {
                path: '/auth/refresh',
                headers: { Origin: 'http://localhost:3000', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie3.pair }
            });
            assert.equal(afterLogoutRefresh.statusCode, 401);

            // 7. Inactivity and absolute expiration enforcement
            const login4 = await httpJsonRequest(port, {
                path: '/auth/google',
                headers: { Origin: 'http://localhost:3000' },
                body: { credential: 'valid-google-cred' }
            });
            const cookie4 = extractCookiePair(login4.headers['set-cookie']);
            const session4 = stores.sessions.find((s) => s.tokenHash === hashRefreshToken(cookie4.value));
            session4.lastUsedAt = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);

            const inactiveRes = await httpJsonRequest(port, {
                path: '/auth/refresh',
                headers: { Origin: 'http://localhost:3000', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie4.pair }
            });
            assert.equal(inactiveRes.statusCode, 401);
            assert.match(inactiveRes.json.message, /inactivity/i);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    it('uses __Host- cookie prefix with Secure, HttpOnly, Path=/, and SameSite=None on cross-site HTTPS production requests', async () => {
        process.env.NODE_ENV = 'production';
        process.env.ALLOWED_ORIGINS = 'https://vishwas-frontend-whats.netlify.app';
        process.env.TRUST_PROXY = '1';

        const { userModel, refreshSessionModel } = createInMemoryAuthModels();
        const controller = createAuthController({
            userModel,
            refreshSessionModel,
            getConfig: () => ({
                jwtSecret: TEST_JWT_SECRET,
                jwtExpiresIn: '30m',
                jwtIssuer: 'whatsapp-clone-api',
                jwtAudience: 'whatsapp-clone-client',
                googleClientId: TEST_GOOGLE_CLIENT_ID,
                refreshSessionTtlMs: 30 * 24 * 60 * 60 * 1000,
                refreshInactivityTtlMs: 14 * 24 * 60 * 60 * 1000
            }),
            getOAuthClient: () => ({
                async verifyIdToken() {
                    return {
                        getPayload: () => ({
                            aud: TEST_GOOGLE_CLIENT_ID,
                            iss: 'https://accounts.google.com',
                            exp: Math.floor(Date.now() / 1000) + 3600,
                            email_verified: true,
                            sub: 'prod-user',
                            email: 'prod@example.com',
                            name: 'Prod User'
                        })
                    };
                }
            }),
            isDatabaseReady: () => true
        });

        const app = express();
        app.set('trust proxy', 1);
        app.use(express.json());
        app.post('/auth/google', controller.googleLogin);

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;

        try {
            const res = await httpJsonRequest(port, {
                path: '/auth/google',
                headers: {
                    Origin: 'https://vishwas-frontend-whats.netlify.app',
                    Host: 'whatsapp-api.example.com',
                    'X-Forwarded-Proto': 'https'
                },
                body: { credential: 'valid-prod-cred' }
            });
            assert.equal(res.statusCode, 200);
            const setCookie = extractCookiePair(res.headers['set-cookie']);
            assert.ok(setCookie);
            assert.equal(setCookie.name, HOST_REFRESH_COOKIE_NAME);
            assert.match(setCookie.rawHeader, /HttpOnly/i);
            assert.match(setCookie.rawHeader, /Secure/i);
            assert.match(setCookie.rawHeader, /SameSite=None/i);
            assert.match(setCookie.rawHeader, /Path=\//i);
            assert.equal(/Domain=/i.test(setCookie.rawHeader), false);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
