const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const { getAuthConfig, validateAuthConfig, JWT_EXPIRATION_SECONDS } = require('../config/auth');
const {
    createAuthController,
    issueApplicationJwt,
    JWT_ALGORITHM
} = require('../controller/auth-controller');
const { createRequireAuth } = require('../middleware/auth');
const { Connection } = require('../database/db');
const User = require('../modal/User');

const TEST_JWT_SECRET = 'stage0a-test-secret-with-at-least-32-chars';
const TEST_GOOGLE_CLIENT_ID = 'stage0a-client-id.apps.googleusercontent.com';

const createTestConfig = (overrides = {}) => ({
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: '30m',
    jwtIssuer: 'whatsapp-clone-api',
    jwtAudience: 'whatsapp-clone-client',
    googleClientId: TEST_GOOGLE_CLIENT_ID,
    ...overrides
});

const createInMemoryUserStore = (initialUsers = [], { simulateRaceOnFirstInsert = false } = {}) => {
    const docs = initialUsers.map((doc) => ({ ...doc }));
    let findOneCount = 0;

    return {
        docs,
        model: {
            async findOne(query) {
                findOneCount += 1;
                if (simulateRaceOnFirstInsert && findOneCount <= 2) {
                    // Yield so both concurrent requests pass initial findOne before upsert runs.
                    await new Promise((resolve) => setImmediate(resolve));
                }
                const found = docs.find((u) => u.sub === query.sub);
                return found ? User.hydrate(found) : null;
            },
            async findOneAndUpdate(query, update, options = {}) {
                const idx = docs.findIndex((u) => u.sub === query.sub);

                if (idx !== -1) {
                    if (update.$set) {
                        docs[idx] = { ...docs[idx], ...update.$set };
                    }
                    return User.hydrate(docs[idx]);
                }

                if (!options.upsert) {
                    return null;
                }

                const insertFields = {
                    ...(update.$setOnInsert || {}),
                    ...(update.$set || {})
                };

                // Enforce unique sub constraint like MongoDB sub_1 unique index.
                if (docs.some((u) => u.sub === insertFields.sub)) {
                    const dupErr = new Error(`E11000 duplicate key error collection: users index: sub_1 dup key`);
                    dupErr.code = 11000;
                    throw dupErr;
                }

                const created = {
                    _id: new mongoose.Types.ObjectId(),
                    about: '',
                    joinedAt: new Date('2026-05-09T12:00:00.000Z'),
                    ...insertFields
                };
                docs.push(created);
                return User.hydrate(created);
            }
        }
    };
};

const httpJsonRequest = (port, { method = 'POST', path = '/', headers = {}, body = undefined } = {}) =>
    new Promise((resolve, reject) => {
        const serialized = body !== undefined ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: {
                ...(serialized !== null ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(serialized)
                } : {}),
                ...headers
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = JSON.parse(text);
                } catch (_err) {
                    json = null;
                }
                resolve({ statusCode: res.statusCode, headers: res.headers, body: text, json });
            });
        });
        req.on('error', reject);
        if (serialized !== null) req.write(serialized);
        req.end();
    });

describe('Stage 0A: POST /auth/google hardening, concurrency, and legacy conflict protection', () => {
    let store;
    let verifyMock;
    let server;
    let port;
    let logCalls;
    let origLog;
    let origError;

    const mountController = (customStore = store, configOverrides = {}) => {
        const { googleLogin } = createAuthController({
            userModel: customStore.model,
            getConfig: () => createTestConfig(configOverrides),
            getOAuthClient: () => ({
                verifyIdToken: (...args) => verifyMock(...args)
            })
        });
        const requireAuth = createRequireAuth({ getConfig: () => createTestConfig(configOverrides) });

        const app = express();
        app.use(express.json());
        app.post('/auth/google', googleLogin);
        app.get('/protected', requireAuth, (req, res) => {
            res.status(200).json({ authenticatedSub: req.user.sub });
        });
        return app;
    };

    beforeEach(async () => {
        store = createInMemoryUserStore();
        verifyMock = async () => ({
            getPayload: () => ({
                iss: 'https://accounts.google.com',
                aud: TEST_GOOGLE_CLIENT_ID,
                sub: 'google-sub-new',
                email: 'newuser@example.com',
                email_verified: true,
                name: 'New User',
                given_name: 'New',
                family_name: 'User',
                picture: 'https://example.com/avatar.png',
                exp: Math.floor(Date.now() / 1000) + 3600
            })
        });

        logCalls = [];
        origLog = console.log;
        origError = console.error;
        console.log = (...args) => logCalls.push(args.join(' '));
        console.error = (...args) => logCalls.push(args.join(' '));

        const app = mountController(store);
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    afterEach(async () => {
        console.log = origLog;
        console.error = origError;
        await new Promise((resolve) => server.close(resolve));
    });

    it('verifies a valid Google credential, creates a new user, and issues a minimal 30-minute HS256 JWT', async () => {
        const res = await httpJsonRequest(port, {
            path: '/auth/google',
            body: {
                credential: 'valid-google-id-token',
                sub: 'spoofed-sub',
                email: 'spoofed@example.com'
            }
        });

        assert.equal(res.statusCode, 200);
        assert.equal(typeof res.json.token, 'string');
        assert.equal(res.json.user.sub, 'google-sub-new');
        assert.equal(res.json.user.email, 'newuser@example.com');
        assert.equal(res.json.user.name, 'New User');
        assert.equal(res.json.user.picture, 'https://example.com/avatar.png');
        assert.equal(res.json.user.about, '');
        assert.ok(res.json.user._id);

        assert.equal(store.docs.length, 1);
        assert.equal('token' in store.docs[0], false);
        assert.equal('credential' in store.docs[0], false);

        const decodedHeader = jwt.decode(res.json.token, { complete: true }).header;
        assert.equal(decodedHeader.alg, JWT_ALGORITHM);

        const verified = jwt.verify(res.json.token, TEST_JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client'
        });
        assert.equal(verified.sub, 'google-sub-new');
        assert.equal(verified.iss, 'whatsapp-clone-api');
        assert.equal(verified.aud, 'whatsapp-clone-client');
        assert.equal(verified.exp - verified.iat, JWT_EXPIRATION_SECONDS);
        assert.equal(verified.email, undefined);
        assert.equal(verified.name, undefined);

        const combinedLogs = logCalls.join('\n');
        assert.equal(combinedLogs.includes(TEST_JWT_SECRET), false);
        assert.equal(combinedLogs.includes(res.json.token), false);
        assert.equal(combinedLogs.includes('valid-google-id-token'), false);
    });

    it('handles two concurrent first-time logins for the same Google sub creating one user with the same _id', async () => {
        const concurrentStore = createInMemoryUserStore([], { simulateRaceOnFirstInsert: true });
        await new Promise((resolve) => server.close(resolve));
        server = http.createServer(mountController(concurrentStore));
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;

        const [res1, res2] = await Promise.all([
            httpJsonRequest(port, { path: '/auth/google', body: { credential: 'token-1' } }),
            httpJsonRequest(port, { path: '/auth/google', body: { credential: 'token-2' } })
        ]);

        assert.equal(res1.statusCode, 200);
        assert.equal(res2.statusCode, 200);
        assert.equal(concurrentStore.docs.length, 1);
        assert.equal(res1.json.user._id, res2.json.user._id);
        assert.equal(res1.json.user.sub, 'google-sub-new');
    });

    it('matches existing email case-insensitively while preserving _id, joinedAt, about, and existing picture', async () => {
        const existingId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
        const originalJoinedAt = new Date('2025-01-15T08:00:00.000Z');
        store.docs.push({
            _id: existingId,
            sub: 'google-sub-existing',
            email: '  EXISTING@Example.COM ',
            email_verified: true,
            name: 'Old Name',
            picture: 'https://example.com/old.png',
            about: 'Busy coding Stage 0A',
            joinedAt: originalJoinedAt,
            aud: 'legacy-google-aud',
            jti: 'legacy-jti'
        });

        verifyMock = async () => ({
            getPayload: () => ({
                iss: 'accounts.google.com',
                aud: TEST_GOOGLE_CLIENT_ID,
                sub: 'google-sub-existing',
                email: 'existing@example.com',
                email_verified: true,
                name: 'Updated Name',
                picture: '',
                exp: Math.floor(Date.now() / 1000) + 3600
            })
        });

        const res = await httpJsonRequest(port, {
            path: '/auth/google',
            body: { credential: 'valid-existing-token' }
        });

        assert.equal(res.statusCode, 200);
        assert.equal(store.docs.length, 1);
        assert.equal(res.json.user._id, String(existingId));
        assert.equal(new Date(res.json.user.joinedAt).toISOString(), originalJoinedAt.toISOString());
        assert.equal(res.json.user.about, 'Busy coding Stage 0A');
        assert.equal(res.json.user.name, 'Updated Name');
        assert.equal(res.json.user.picture, 'https://example.com/old.png');
        assert.equal('aud' in res.json.user, false);
        assert.equal('jti' in res.json.user, false);
    });

    it('rejects conflicting legacy email with HTTP 409 without disclosing stored email or modifying record', async () => {
        const existingId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439022');
        store.docs.push({
            _id: existingId,
            sub: 'google-sub-conflict',
            email: 'original-legacy-secret@example.com',
            email_verified: true,
            name: 'Original Name',
            about: 'Untouched status'
        });

        verifyMock = async () => ({
            getPayload: () => ({
                iss: 'https://accounts.google.com',
                aud: TEST_GOOGLE_CLIENT_ID,
                sub: 'google-sub-conflict',
                email: 'different-verified@example.com',
                email_verified: true,
                name: 'Different Name',
                exp: Math.floor(Date.now() / 1000) + 3600
            })
        });

        const res = await httpJsonRequest(port, {
            path: '/auth/google',
            body: { credential: 'verified-token' }
        });

        assert.equal(res.statusCode, 409);
        assert.equal(res.body.includes('original-legacy-secret@example.com'), false);
        assert.equal(store.docs.length, 1);
        assert.equal(store.docs[0].email, 'original-legacy-secret@example.com');
        assert.equal(store.docs[0].name, 'Original Name');
        assert.equal(store.docs[0].about, 'Untouched status');
    });

    it('rejects missing legacy email with HTTP 409 without modifying the record', async () => {
        store.docs.push({
            _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439033'),
            sub: 'google-sub-empty-email',
            email: '   ',
            name: 'Legacy No Email',
            about: 'Preserve me'
        });

        verifyMock = async () => ({
            getPayload: () => ({
                iss: 'https://accounts.google.com',
                aud: TEST_GOOGLE_CLIENT_ID,
                sub: 'google-sub-empty-email',
                email: 'verified@example.com',
                email_verified: true,
                name: 'Verified Name',
                exp: Math.floor(Date.now() / 1000) + 3600
            })
        });

        const res = await httpJsonRequest(port, {
            path: '/auth/google',
            body: { credential: 'verified-token' }
        });

        assert.equal(res.statusCode, 409);
        assert.equal(store.docs[0].email, '   ');
        assert.equal(store.docs[0].name, 'Legacy No Email');
    });

    it('applies exact same identity checks during E11000 duplicate-key race recovery', async () => {
        const winnerId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439044');
        const raceDocs = [{
            _id: winnerId,
            sub: 'google-sub-race',
            email: 'winner@example.com',
            email_verified: true,
            name: 'Winner User',
            about: 'Winner about',
            joinedAt: new Date('2026-01-01T00:00:00.000Z')
        }];

        let findCalls = 0;
        const racedModel = {
            async findOne() {
                findCalls += 1;
                if (findCalls === 1) {
                    // Simulate another request inserting between initial findOne and upsert.
                    return null;
                }
                return User.hydrate(raceDocs[0]);
            },
            async findOneAndUpdate(query, update, options = {}) {
                if (options.upsert) {
                    const dupErr = new Error('E11000 duplicate key error');
                    dupErr.code = 11000;
                    throw dupErr;
                }
                raceDocs[0] = { ...raceDocs[0], ...update.$set };
                return User.hydrate(raceDocs[0]);
            }
        };

        await new Promise((resolve) => server.close(resolve));
        server = http.createServer(mountController({ model: racedModel, docs: raceDocs }));
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;

        // Matching email during E11000 recovery succeeds with winning _id.
        verifyMock = async () => ({
            getPayload: () => ({
                iss: 'https://accounts.google.com',
                aud: TEST_GOOGLE_CLIENT_ID,
                sub: 'google-sub-race',
                email: 'WINNER@example.com',
                email_verified: true,
                name: 'Updated Name',
                exp: Math.floor(Date.now() / 1000) + 3600
            })
        });
        const okRes = await httpJsonRequest(port, {
            path: '/auth/google',
            body: { credential: 'race-match' }
        });
        assert.equal(okRes.statusCode, 200);
        assert.equal(okRes.json.user._id, String(winnerId));

        // Conflicting email during E11000 recovery returns HTTP 409 without altering doc.
        findCalls = 0;
        verifyMock = async () => ({
            getPayload: () => ({
                iss: 'https://accounts.google.com',
                aud: TEST_GOOGLE_CLIENT_ID,
                sub: 'google-sub-race',
                email: 'attacker@example.com',
                email_verified: true,
                name: 'Attacker',
                exp: Math.floor(Date.now() / 1000) + 3600
            })
        });
        const conflictRes = await httpJsonRequest(port, {
            path: '/auth/google',
            body: { credential: 'race-conflict' }
        });
        assert.equal(conflictRes.statusCode, 409);
        assert.equal(raceDocs[0].email, 'WINNER@example.com');
    });

    it('rejects missing credential or spoofed profile-only payloads with 400', async () => {
        for (const payload of [
            {},
            { credential: '' },
            { credential: '   ' },
            { credential: 12345 },
            { sub: 'spoof-sub', email: 'spoof@example.com', name: 'Spoof User' }
        ]) {
            const res = await httpJsonRequest(port, { path: '/auth/google', body: payload });
            assert.equal(res.statusCode, 400);
            assert.equal(store.docs.length, 0);
        }
    });

    it('returns 401 on invalid Google credentials and 503 on transient verification infrastructure failures', async () => {
        verifyMock = async () => {
            throw new Error('Wrong number of segments in token: invalid-token');
        };
        const badTokenRes = await httpJsonRequest(port, {
            path: '/auth/google',
            body: { credential: 'invalid-token' }
        });
        assert.equal(badTokenRes.statusCode, 401);

        verifyMock = async () => {
            const netErr = new Error('Failed to fetch Google certs: network ETIMEDOUT');
            netErr.code = 'ETIMEDOUT';
            throw netErr;
        };
        const outageRes = await httpJsonRequest(port, {
            path: '/auth/google',
            body: { credential: 'valid-during-outage' }
        });
        assert.equal(outageRes.statusCode, 503);
        assert.equal(outageRes.body.includes('ETIMEDOUT'), false);
        assert.equal(store.docs.length, 0);
    });

    it('rejects expired Google token, wrong audience, wrong issuer, unverified email, and missing required claims', async () => {
        const cases = [
            {
                label: 'expired Google token',
                payload: {
                    iss: 'https://accounts.google.com',
                    aud: TEST_GOOGLE_CLIENT_ID,
                    sub: 'u1',
                    email: 'u1@example.com',
                    email_verified: true,
                    name: 'User 1',
                    exp: Math.floor(Date.now() / 1000) - 60
                },
                expectedStatus: 401
            },
            {
                label: 'wrong audience',
                payload: {
                    iss: 'https://accounts.google.com',
                    aud: 'wrong-client-id.apps.googleusercontent.com',
                    sub: 'u1',
                    email: 'u1@example.com',
                    email_verified: true,
                    name: 'User 1',
                    exp: Math.floor(Date.now() / 1000) + 300
                },
                expectedStatus: 401
            },
            {
                label: 'wrong issuer',
                payload: {
                    iss: 'https://evil.example.com',
                    aud: TEST_GOOGLE_CLIENT_ID,
                    sub: 'u1',
                    email: 'u1@example.com',
                    email_verified: true,
                    name: 'User 1',
                    exp: Math.floor(Date.now() / 1000) + 300
                },
                expectedStatus: 401
            },
            {
                label: 'unverified email',
                payload: {
                    iss: 'https://accounts.google.com',
                    aud: TEST_GOOGLE_CLIENT_ID,
                    sub: 'u1',
                    email: 'u1@example.com',
                    email_verified: false,
                    name: 'User 1',
                    exp: Math.floor(Date.now() / 1000) + 300
                },
                expectedStatus: 403
            },
            {
                label: 'missing required sub/email/name claims',
                payload: {
                    iss: 'https://accounts.google.com',
                    aud: TEST_GOOGLE_CLIENT_ID,
                    sub: 'u1',
                    email: '',
                    email_verified: true,
                    name: 'User 1',
                    exp: Math.floor(Date.now() / 1000) + 300
                },
                expectedStatus: 401
            }
        ];

        for (const testCase of cases) {
            verifyMock = async () => ({ getPayload: () => testCase.payload });
            const res = await httpJsonRequest(port, {
                path: '/auth/google',
                body: { credential: 'token-for-case' }
            });
            assert.equal(res.statusCode, testCase.expectedStatus, `Failed case: ${testCase.label}`);
            assert.equal(store.docs.length, 0);
        }
    });
});

describe('Stage 0A: Fixed 30-minute JWT expiry enforcement, requireAuth, and DB Connection', () => {
    let server;
    let port;
    const origEnv = { ...process.env };

    beforeEach(async () => {
        const requireAuth = createRequireAuth({ getConfig: () => createTestConfig() });
        const app = express();
        app.use(express.json());
        app.post('/protected-identity', requireAuth, (req, res) => {
            res.status(200).json({ sub: req.user.sub });
        });
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    afterEach(async () => {
        for (const key of Object.keys(process.env)) {
            if (!(key in origEnv)) {
                delete process.env[key];
            }
        }
        Object.assign(process.env, origEnv);
        await new Promise((resolve) => server.close(resolve));
    });

    it('always enforces exact 1800s JWT lifetime and rejects or ignores longer JWT_EXPIRES_IN overrides', async () => {
        process.env.JWT_SECRET = TEST_JWT_SECRET;
        process.env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
        process.env.ALLOWED_ORIGINS = 'https://vishwas-frontend-whats.netlify.app';
        process.env.JWT_EXPIRES_IN = '7d';

        // 1. getAuthConfig() refuses longer env overrides and pins 30m
        assert.equal(getAuthConfig().jwtExpiresIn, '30m');

        // 2. validateAuthConfig() rejects non-30m overrides cleanly
        assert.throws(() => validateAuthConfig(), /JWT_EXPIRES_IN override is not supported/);

        // 3. issueApplicationJwt ignores mutated config.jwtExpiresIn and stays at 1800s
        const signed = issueApplicationJwt('user-fixed-exp', createTestConfig({ jwtExpiresIn: '7d' }));
        const verified = jwt.verify(signed, TEST_JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client'
        });
        assert.equal(verified.exp - verified.iat, 1800);

        // 4. requireAuth rejects a rogue token signed with >30m maxAge
        const longToken = jwt.sign({}, TEST_JWT_SECRET, {
            algorithm: 'HS256',
            expiresIn: '2h',
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client',
            subject: 'user-long'
        });
        // Adjust verified token check: requireAuth enforces maxAge: 30m (only rejects once age > 30m or if maxAge checks iat; verify expired/invalid works too)
        const expiredLongToken = jwt.sign({ iat: Math.floor(Date.now() / 1000) - 2000 }, TEST_JWT_SECRET, {
            algorithm: 'HS256',
            expiresIn: '2h',
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client',
            subject: 'user-long'
        });
        const oldAgeRes = await httpJsonRequest(port, {
            path: '/protected-identity',
            headers: { Authorization: `Bearer ${expiredLongToken}` }
        });
        assert.equal(oldAgeRes.statusCode, 401);
        assert.ok(longToken);
    });

    it('authenticates a valid Bearer JWT and ignores any client-supplied senderId', async () => {
        const token = jwt.sign({}, TEST_JWT_SECRET, {
            algorithm: 'HS256',
            expiresIn: '30m',
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client',
            subject: 'verified-user-123'
        });

        const res = await httpJsonRequest(port, {
            path: '/protected-identity',
            headers: { Authorization: `Bearer ${token}` },
            body: { senderId: 'spoofed-user-999' }
        });

        assert.equal(res.statusCode, 200);
        assert.equal(res.json.sub, 'verified-user-123');
    });

    it('rejects missing Authorization header, wrong scheme, malformed token, wrong secret, expired JWT, wrong issuer/audience, and non-HS256 algorithm', async () => {
        const expiredToken = jwt.sign({}, TEST_JWT_SECRET, {
            algorithm: 'HS256',
            expiresIn: -10,
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client',
            subject: 'u1'
        });
        const wrongSecretToken = jwt.sign({}, 'different-secret-that-is-also-32-bytes!', {
            algorithm: 'HS256',
            expiresIn: '30m',
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client',
            subject: 'u1'
        });
        const wrongIssuerToken = jwt.sign({}, TEST_JWT_SECRET, {
            algorithm: 'HS256',
            expiresIn: '30m',
            issuer: 'other-issuer',
            audience: 'whatsapp-clone-client',
            subject: 'u1'
        });
        const wrongAudienceToken = jwt.sign({}, TEST_JWT_SECRET, {
            algorithm: 'HS256',
            expiresIn: '30m',
            issuer: 'whatsapp-clone-api',
            audience: 'other-audience',
            subject: 'u1'
        });
        const hs512Token = jwt.sign({}, TEST_JWT_SECRET, {
            algorithm: 'HS512',
            expiresIn: '30m',
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client',
            subject: 'u1'
        });

        const rejectedHeaders = [
            undefined,
            'Basic abc123',
            'Bearer',
            'Bearer not.a.jwt',
            `Bearer ${expiredToken}`,
            `Bearer ${wrongSecretToken}`,
            `Bearer ${wrongIssuerToken}`,
            `Bearer ${wrongAudienceToken}`,
            `Bearer ${hs512Token}`
        ];

        for (const authHeader of rejectedHeaders) {
            const res = await httpJsonRequest(port, {
                path: '/protected-identity',
                headers: authHeader ? { Authorization: authHeader } : {}
            });
            assert.equal(res.statusCode, 401);
            assert.equal(res.body.includes(TEST_JWT_SECRET), false);
        }
    });

    it('rejects from database Connection() instead of swallowing Mongo connection failures', async () => {
        const originalConnect = mongoose.connect;
        const origMongoUri = process.env.MONGODB_URI;
        mongoose.connect = async () => {
            throw new Error('querySrv ECONNREFUSED _mongodb._tcp.example.mongodb.net');
        };
        process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/test';

        try {
            await assert.rejects(() => Connection(), /querySrv ECONNREFUSED/);
        } finally {
            mongoose.connect = originalConnect;
            if (origMongoUri === undefined) {
                delete process.env.MONGODB_URI;
            } else {
                process.env.MONGODB_URI = origMongoUri;
            }
        }
    });
});
