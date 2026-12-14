const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const {
    DEFAULT_JWT_EXPIRES_IN,
    DEFAULT_JWT_ISSUER,
    DEFAULT_JWT_AUDIENCE,
    DEFAULT_DEV_ALLOWED_ORIGINS,
    getAllowedOrigins,
    parseTrustProxy,
    validateAuthConfig,
    requireHttpsInProduction,
    createRequireEngineWssInProduction,
    createRequireWssInProduction
} = require('../config/auth');
const User = require('../modal/User');

const ORIGINAL_ENV = { ...process.env };

const restoreEnv = () => {
    for (const key of Object.keys(process.env)) {
        if (!(key in ORIGINAL_ENV)) {
            delete process.env[key];
        }
    }
    Object.assign(process.env, ORIGINAL_ENV);
};

const loadIndexWithStubbedUpload = () => {
    const uploadModulePath = require.resolve('../middleware/upload');
    require.cache[uploadModulePath] = {
        id: uploadModulePath,
        filename: uploadModulePath,
        loaded: true,
        exports: { single: () => (_req, _res, next) => next() }
    };
    return require('../index');
};

const httpRequest = (port, { path = '/', method = 'GET', headers = {} } = {}) =>
    new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
        });
        req.on('error', reject);
        req.end();
    });

describe('Step 1: Auth Configuration & Validation', () => {
    beforeEach(() => {
        restoreEnv();
        process.env.JWT_SECRET = 'a-very-secure-jwt-secret-with-at-least-32-chars';
        process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    });

    afterEach(() => {
        restoreEnv();
    });

    it('fails fast when JWT_SECRET is missing or shorter than 32 characters', () => {
        delete process.env.JWT_SECRET;
        assert.throws(() => validateAuthConfig(), /JWT_SECRET/);

        process.env.JWT_SECRET = 'too-short-secret';
        assert.throws(() => validateAuthConfig(), /JWT_SECRET/);
    });

    it('fails fast when GOOGLE_CLIENT_ID is missing', () => {
        delete process.env.GOOGLE_CLIENT_ID;
        assert.throws(() => validateAuthConfig(), /GOOGLE_CLIENT_ID/);
    });

    it('uses 30m default JWT expiration and defaults when optional env vars are unset', () => {
        process.env.NODE_ENV = 'development';
        delete process.env.JWT_EXPIRES_IN;
        delete process.env.JWT_ISSUER;
        delete process.env.JWT_AUDIENCE;
        delete process.env.ALLOWED_ORIGINS;

        const config = validateAuthConfig();
        assert.equal(config.jwtExpiresIn, DEFAULT_JWT_EXPIRES_IN);
        assert.equal(config.jwtExpiresIn, '30m');
        assert.equal(config.jwtIssuer, DEFAULT_JWT_ISSUER);
        assert.equal(config.jwtAudience, DEFAULT_JWT_AUDIENCE);
        assert.equal(config.trustProxy, false);
    });

    it('rejects non-HTTPS SERVER_URL when NODE_ENV=production', () => {
        process.env.NODE_ENV = 'production';
        process.env.ALLOWED_ORIGINS = 'https://vishwas-frontend-whats.netlify.app';
        process.env.SERVER_URL = 'http://insecure-backend.example.com';

        assert.throws(() => validateAuthConfig(), /SERVER_URL must use https:\/\//);

        process.env.SERVER_URL = 'https://secure-backend.example.com';
        assert.doesNotThrow(() => validateAuthConfig());
    });

    it('validates TRUST_PROXY values and rejects TRUST_PROXY=true or invalid inputs', () => {
        assert.equal(parseTrustProxy(undefined), false);
        assert.equal(parseTrustProxy(''), false);
        assert.equal(parseTrustProxy('false'), false);
        assert.equal(parseTrustProxy('0'), false);
        assert.equal(parseTrustProxy('1'), 1);
        assert.equal(parseTrustProxy('2'), 2);
        assert.equal(parseTrustProxy('loopback'), 'loopback');
        assert.equal(parseTrustProxy('127.0.0.1, 10.0.0.0/8'), '127.0.0.1, 10.0.0.0/8');

        assert.throws(() => parseTrustProxy('true'), /TRUST_PROXY=true is disallowed/);
        assert.throws(() => parseTrustProxy('-1'), /Invalid TRUST_PROXY/);
        assert.throws(() => parseTrustProxy('1.5'), /Invalid TRUST_PROXY/);
        assert.throws(() => parseTrustProxy('not-an-ip'), /Invalid TRUST_PROXY/);
    });
});

describe('Step 1: CORS Origins in Development and Production', () => {
    beforeEach(() => {
        restoreEnv();
        process.env.JWT_SECRET = 'a-very-secure-jwt-secret-with-at-least-32-chars';
        process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    });

    afterEach(() => {
        restoreEnv();
    });

    it('keeps localhost available in development for missing/empty ALLOWED_ORIGINS and validates non-empty values', () => {
        process.env.NODE_ENV = 'development';

        delete process.env.ALLOWED_ORIGINS;
        assert.deepEqual(getAllowedOrigins(), DEFAULT_DEV_ALLOWED_ORIGINS);
        assert.ok(getAllowedOrigins().includes('http://localhost:3000'));

        process.env.ALLOWED_ORIGINS = '   ';
        assert.deepEqual(getAllowedOrigins(), DEFAULT_DEV_ALLOWED_ORIGINS);

        process.env.ALLOWED_ORIGINS = 'not-a-valid-url';
        assert.throws(() => getAllowedOrigins(), /Invalid CORS origin/);

        process.env.ALLOWED_ORIGINS = 'http://localhost:3000, https://staging.example.com';
        assert.deepEqual(getAllowedOrigins(), [
            'http://localhost:3000',
            'https://staging.example.com'
        ]);
    });

    it('requires explicit HTTPS ALLOWED_ORIGINS in production and never auto-includes localhost', () => {
        process.env.NODE_ENV = 'production';

        delete process.env.ALLOWED_ORIGINS;
        assert.throws(() => getAllowedOrigins(), /ALLOWED_ORIGINS environment variable is required/);
        assert.throws(() => validateAuthConfig(), /ALLOWED_ORIGINS/);

        process.env.ALLOWED_ORIGINS = '';
        assert.throws(() => getAllowedOrigins(), /ALLOWED_ORIGINS environment variable is required/);

        process.env.ALLOWED_ORIGINS = ' , ';
        assert.throws(() => getAllowedOrigins(), /ALLOWED_ORIGINS/);

        process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
        assert.throws(() => getAllowedOrigins(), /must use https:\/\//);

        process.env.ALLOWED_ORIGINS = 'https://vishwas-frontend-whats.netlify.app, http://localhost:3000';
        assert.throws(() => getAllowedOrigins(), /must use https:\/\//);

        process.env.ALLOWED_ORIGINS = 'not-a-url';
        assert.throws(() => getAllowedOrigins(), /Invalid CORS origin/);

        process.env.ALLOWED_ORIGINS = 'https://vishwas-frontend-whats.netlify.app/';
        assert.throws(() => getAllowedOrigins(), /without path or trailing slash/);

        process.env.ALLOWED_ORIGINS = 'https://vishwas-frontend-whats.netlify.app, https://chat.example.com';
        const prodConfig = validateAuthConfig();
        assert.deepEqual(prodConfig.allowedOrigins, [
            'https://vishwas-frontend-whats.netlify.app',
            'https://chat.example.com'
        ]);
        assert.equal(prodConfig.allowedOrigins.includes('http://localhost:3000'), false);
    });

    it('evaluates CORS and trust proxy via applySecurityConfig() rather than stale import-time env', async () => {
        const { app, applySecurityConfig } = loadIndexWithStubbedUpload();
        process.env.NODE_ENV = 'production';
        process.env.SERVER_URL = 'https://api.example.com';
        process.env.ALLOWED_ORIGINS = 'https://custom-prod.example.com';
        process.env.TRUST_PROXY = 'loopback';

        applySecurityConfig();

        const testServer = http.createServer(app);
        await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
        try {
            const { port } = testServer.address();

            const allowedPreflight = await httpRequest(port, {
                path: '/users',
                method: 'OPTIONS',
                headers: {
                    Origin: 'https://custom-prod.example.com',
                    'X-Forwarded-Proto': 'https',
                    'Access-Control-Request-Method': 'GET',
                    'Access-Control-Request-Headers': 'Authorization, Content-Type'
                }
            });
            assert.equal(allowedPreflight.statusCode, 204);
            assert.equal(allowedPreflight.headers['access-control-allow-origin'], 'https://custom-prod.example.com');
            assert.match(allowedPreflight.headers['access-control-allow-headers'] || '', /Authorization/i);

            const blockedLocalhostPreflight = await httpRequest(port, {
                path: '/users',
                method: 'OPTIONS',
                headers: {
                    Origin: 'http://localhost:3000',
                    'X-Forwarded-Proto': 'https',
                    'Access-Control-Request-Method': 'GET'
                }
            });
            assert.equal(blockedLocalhostPreflight.headers['access-control-allow-origin'], undefined);
        } finally {
            await new Promise((resolve) => testServer.close(resolve));
        }
    });
});

describe('Step 1: HTTP Proxy & Transport Security', () => {
    beforeEach(() => {
        restoreEnv();
        process.env.NODE_ENV = 'production';
    });

    afterEach(() => {
        restoreEnv();
    });

    const createTestExpressApp = (trustProxySetting) => {
        const testApp = express();
        testApp.set('trust proxy', trustProxySetting);
        testApp.use(requireHttpsInProduction);
        testApp.get('/ping', (_req, res) => res.status(200).json({ ok: true }));
        return testApp;
    };

    it('rejects direct HTTP without forwarded headers in production', async () => {
        const testApp = createTestExpressApp(false);
        const testServer = http.createServer(testApp);
        await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));

        try {
            const { port } = testServer.address();
            const res = await httpRequest(port, { path: '/ping' });
            assert.equal(res.statusCode, 403);
            assert.match(res.body, /HTTPS is required/);
        } finally {
            await new Promise((resolve) => testServer.close(resolve));
        }
    });

    it('rejects direct HTTP with forged X-Forwarded-Proto: https when TRUST_PROXY is disabled', async () => {
        const testApp = createTestExpressApp(false);
        const testServer = http.createServer(testApp);
        await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));

        try {
            const { port } = testServer.address();
            const res = await httpRequest(port, {
                path: '/ping',
                headers: { 'X-Forwarded-Proto': 'https' }
            });
            assert.equal(res.statusCode, 403);
        } finally {
            await new Promise((resolve) => testServer.close(resolve));
        }
    });

    it('allows direct HTTPS connections (encrypted socket) even with TRUST_PROXY=false', () => {
        const nextCalls = [];
        const res = {
            status() { throw new Error('status should not be called'); },
            json() { throw new Error('json should not be called'); }
        };
        const directTlsReq = {
            secure: true,
            socket: { encrypted: true },
            connection: { encrypted: true },
            headers: {}
        };

        requireHttpsInProduction(directTlsReq, res, () => nextCalls.push(true));
        assert.equal(nextCalls.length, 1);
    });

    it('allows valid HTTPS through configured trusted proxy (loopback)', async () => {
        const testApp = createTestExpressApp('loopback');
        const testServer = http.createServer(testApp);
        await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));

        try {
            const { port } = testServer.address();
            const res = await httpRequest(port, {
                path: '/ping',
                headers: { 'X-Forwarded-Proto': 'https' }
            });
            assert.equal(res.statusCode, 200);
        } finally {
            await new Promise((resolve) => testServer.close(resolve));
        }
    });

    it('rejects untrusted proxy connections with forged X-Forwarded-Proto: https', async () => {
        const testApp = createTestExpressApp('10.0.0.0/8');
        const testServer = http.createServer(testApp);
        await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));

        try {
            const { port } = testServer.address();
            const res = await httpRequest(port, {
                path: '/ping',
                headers: { 'X-Forwarded-Proto': 'https' }
            });
            assert.equal(res.statusCode, 403);
        } finally {
            await new Promise((resolve) => testServer.close(resolve));
        }
    });

    it('handles multi-hop forwarded chains safely and rejects mixed/forged chains', async () => {
        const testApp = createTestExpressApp(2);
        const testServer = http.createServer(testApp);
        await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));

        try {
            const { port } = testServer.address();

            const validMultiHop = await httpRequest(port, {
                path: '/ping',
                headers: { 'X-Forwarded-Proto': 'https, https' }
            });
            assert.equal(validMultiHop.statusCode, 200);

            const forgedLeftmost = await httpRequest(port, {
                path: '/ping',
                headers: { 'X-Forwarded-Proto': 'https, http' }
            });
            assert.equal(forgedLeftmost.statusCode, 403);

            const insecureEdge = await httpRequest(port, {
                path: '/ping',
                headers: { 'X-Forwarded-Proto': 'http, https' }
            });
            assert.equal(insecureEdge.statusCode, 403);
        } finally {
            await new Promise((resolve) => testServer.close(resolve));
        }
    });
});

describe('Step 1: Socket.IO Proxy & Transport Security', () => {
    beforeEach(() => {
        restoreEnv();
        process.env.NODE_ENV = 'production';
        process.env.JWT_SECRET = 'a-very-secure-jwt-secret-with-at-least-32-chars';
        process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
        process.env.ALLOWED_ORIGINS = 'https://vishwas-frontend-whats.netlify.app';
    });

    afterEach(() => {
        restoreEnv();
    });

    const runSocketMiddleware = (trustProxySetting, socket) => {
        const app = express();
        app.set('trust proxy', trustProxySetting);
        const mw = createRequireWssInProduction(app);
        let err;
        mw(socket, (result) => { err = result; });
        return err;
    };

    it('rejects direct WS without forwarded headers and rejects forged X-Forwarded-Proto: https when TRUST_PROXY=false', () => {
        const noHeaderErr = runSocketMiddleware(false, {
            request: { socket: { encrypted: false, remoteAddress: '127.0.0.1' }, headers: {} },
            handshake: { secure: false, address: '127.0.0.1', headers: {} }
        });
        assert.ok(noHeaderErr instanceof Error);
        assert.match(noHeaderErr.message, /WSS is required/);

        const forgedErr = runSocketMiddleware(false, {
            request: {
                socket: { encrypted: false, remoteAddress: '127.0.0.1' },
                headers: { 'x-forwarded-proto': 'https' }
            },
            handshake: {
                secure: false,
                address: '127.0.0.1',
                headers: { 'x-forwarded-proto': 'https' }
            }
        });
        assert.ok(forgedErr instanceof Error);
    });

    it('allows direct WSS (encrypted socket) even when TRUST_PROXY=false', () => {
        const err = runSocketMiddleware(false, {
            request: { socket: { encrypted: true, remoteAddress: '203.0.113.10' }, headers: {} },
            handshake: { secure: true, address: '203.0.113.10', headers: {} }
        });
        assert.equal(err, undefined);
    });

    it('enforces trusted proxy peer checks and multi-hop chains for Socket.IO', () => {
        // Valid trusted proxy (loopback)
        const trustedOk = runSocketMiddleware('loopback', {
            request: {
                socket: { encrypted: false, remoteAddress: '127.0.0.1' },
                headers: { 'x-forwarded-proto': 'https' }
            },
            handshake: { address: '127.0.0.1', headers: { 'x-forwarded-proto': 'https' } }
        });
        assert.equal(trustedOk, undefined);

        // Untrusted proxy IP with forged header
        const untrustedErr = runSocketMiddleware('10.0.0.0/8', {
            request: {
                socket: { encrypted: false, remoteAddress: '127.0.0.1' },
                headers: { 'x-forwarded-proto': 'https' }
            },
            handshake: { address: '127.0.0.1', headers: { 'x-forwarded-proto': 'https' } }
        });
        assert.ok(untrustedErr instanceof Error);

        // Multi-hop consistent vs mixed chains
        const multiHopOk = runSocketMiddleware(2, {
            request: {
                socket: { encrypted: false, remoteAddress: '127.0.0.1' },
                headers: { 'x-forwarded-proto': 'https, https' }
            },
            handshake: { address: '127.0.0.1', headers: { 'x-forwarded-proto': 'https, https' } }
        });
        assert.equal(multiHopOk, undefined);

        for (const mixedHeader of ['https, http', 'http, https']) {
            const mixedErr = runSocketMiddleware(2, {
                request: {
                    socket: { encrypted: false, remoteAddress: '127.0.0.1' },
                    headers: { 'x-forwarded-proto': mixedHeader }
                },
                handshake: { address: '127.0.0.1', headers: { 'x-forwarded-proto': mixedHeader } }
            });
            assert.ok(mixedErr instanceof Error, `Expected ${mixedHeader} to be rejected`);
        }
    });

    it('rejects insecure Engine.IO handshakes and accepts trusted proxy HTTPS handshakes on the real server', async () => {
        const { app, server, applySecurityConfig } = loadIndexWithStubbedUpload();
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

        try {
            const { port } = server.address();

            // 1. Direct HTTP polling with forged X-Forwarded-Proto when TRUST_PROXY=false
            process.env.TRUST_PROXY = 'false';
            applySecurityConfig();
            const forgedPolling = await httpRequest(port, {
                path: '/socket.io/?EIO=4&transport=polling',
                headers: {
                    Origin: 'https://vishwas-frontend-whats.netlify.app',
                    'X-Forwarded-Proto': 'https'
                }
            });
            assert.equal(forgedPolling.statusCode, 400);

            // 2. Untrusted proxy IP with forged X-Forwarded-Proto
            process.env.TRUST_PROXY = '10.0.0.0/8';
            applySecurityConfig();
            const untrustedPolling = await httpRequest(port, {
                path: '/socket.io/?EIO=4&transport=polling',
                headers: {
                    Origin: 'https://vishwas-frontend-whats.netlify.app',
                    'X-Forwarded-Proto': 'https'
                }
            });
            assert.equal(untrustedPolling.statusCode, 400);

            // 3. Trusted proxy (loopback) with valid X-Forwarded-Proto: https
            process.env.TRUST_PROXY = 'loopback';
            applySecurityConfig();
            const trustedPolling = await httpRequest(port, {
                path: '/socket.io/?EIO=4&transport=polling',
                headers: {
                    Origin: 'https://vishwas-frontend-whats.netlify.app',
                    'X-Forwarded-Proto': 'https'
                }
            });
            assert.equal(trustedPolling.statusCode, 200);

            // 4. Trusted proxy with forged mixed chain "https, http"
            const mixedPolling = await httpRequest(port, {
                path: '/socket.io/?EIO=4&transport=polling',
                headers: {
                    Origin: 'https://vishwas-frontend-whats.netlify.app',
                    'X-Forwarded-Proto': 'https, http'
                }
            });
            assert.equal(mixedPolling.statusCode, 400);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});

describe('Step 1: User Schema & Legacy Compatibility', () => {
    it('removes Google JWT claim fields from UserSchema while preserving profile fields and _id', () => {
        const paths = Object.keys(User.schema.paths);
        for (const removedField of ['aud', 'azp', 'exp', 'iat', 'iss', 'jti', 'nbf']) {
            assert.equal(paths.includes(removedField), false, `Expected ${removedField} to be removed from UserSchema`);
        }

        for (const keptField of ['_id', 'sub', 'email', 'email_verified', 'name', 'given_name', 'family_name', 'picture', 'about', 'joinedAt']) {
            assert.equal(paths.includes(keptField), true, `Expected ${keptField} to remain in UserSchema`);
        }

        assert.equal(
            User.PUBLIC_USER_PROJECTION,
            '_id sub name picture about joinedAt'
        );
    });

    it('hydrates legacy User documents with old JWT claims cleanly and strips them from serialized output', () => {
        const legacyDoc = User.hydrate({
            _id: '507f1f77bcf86cd799439011',
            sub: 'google-sub-123',
            email: 'user@example.com',
            name: 'Test User',
            about: 'Hey there',
            aud: 'old-aud',
            azp: 'old-azp',
            jti: 'old-jti',
            exp: 1700000000
        });

        const obj = legacyDoc.toObject();
        assert.equal(obj.sub, 'google-sub-123');
        assert.equal(obj.about, 'Hey there');
        assert.equal(String(obj._id), '507f1f77bcf86cd799439011');
        assert.equal('aud' in obj, false);
        assert.equal('jti' in obj, false);
    });
});
