const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');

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

const httpRequest = (port, { path = '/health', method = 'GET', headers = {} } = {}) =>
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
                const body = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = JSON.parse(body);
                } catch (_err) {
                    json = null;
                }
                resolve({ statusCode: res.statusCode, headers: res.headers, body, json });
            });
        });
        req.on('error', reject);
        req.end();
    });

describe('Backend lightweight GET /health endpoint', () => {
    beforeEach(() => {
        restoreEnv();
        process.env.NODE_ENV = 'development';
        process.env.JWT_SECRET = 'health-test-secret-at-least-32-chars-long';
        process.env.GOOGLE_CLIENT_ID = 'health-test-google-client-id';
        process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
        process.env.SERVER_URL = 'http://localhost:8000';
        process.env.TRUST_PROXY = 'false';
    });

    afterEach(() => {
        restoreEnv();
    });

    it('returns HTTP 200 without JWT, without touching MongoDB, without leaking secrets, and respects CORS', async () => {
        const { app, applySecurityConfig } = loadIndexWithStubbedUpload();
        applySecurityConfig();

        const originalDb = mongoose.connection.db;
        const originalFind = mongoose.Model.find;
        let dbQueryCalled = false;
        mongoose.Model.find = () => {
            dbQueryCalled = true;
            return [];
        };

        const testServer = http.createServer(app);
        await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));

        try {
            const { port } = testServer.address();

            // 1. Allowed origin gets CORS header + 200 JSON without Authorization header
            const allowedRes = await httpRequest(port, {
                path: '/health',
                headers: { Origin: 'http://localhost:3000' }
            });

            assert.equal(allowedRes.statusCode, 200);
            assert.equal(allowedRes.headers['access-control-allow-origin'], 'http://localhost:3000');
            assert.equal(allowedRes.headers['cache-control'], 'no-store');
            assert.equal(allowedRes.json?.status, 'ok');
            assert.ok(typeof allowedRes.json?.timestamp === 'string' && !Number.isNaN(Date.parse(allowedRes.json.timestamp)));

            // Verify zero secret/config leakage
            assert.deepEqual(Object.keys(allowedRes.json).sort(), ['status', 'timestamp']);
            assert.ok(!allowedRes.body.includes(process.env.JWT_SECRET));
            assert.ok(!allowedRes.body.includes(process.env.GOOGLE_CLIENT_ID));
            assert.equal(dbQueryCalled, false);

            // 2. Disallowed origin does not receive Access-Control-Allow-Origin
            const disallowedRes = await httpRequest(port, {
                path: '/health',
                headers: { Origin: 'https://untrusted.example.com' }
            });
            assert.equal(disallowedRes.statusCode, 200);
            assert.equal(disallowedRes.headers['access-control-allow-origin'], undefined);

            // 3. Direct health check without Origin still returns 200
            const directRes = await httpRequest(port, { path: '/health' });
            assert.equal(directRes.statusCode, 200);
            assert.equal(directRes.json?.status, 'ok');
            assert.equal(mongoose.connection.db, originalDb);
        } finally {
            mongoose.Model.find = originalFind;
            await new Promise((resolve) => testServer.close(resolve));
        }
    });
});
