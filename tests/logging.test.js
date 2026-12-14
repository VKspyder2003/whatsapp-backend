const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

const {
    REDACTED_VALUE,
    sanitizeLogValue,
    formatLogEntry,
    logUserActivity,
    createRequestLoggerMiddleware
} = require('../utils/logger');
const { createAuthController } = require('../controller/auth-controller');
const { createRequireAuth } = require('../middleware/auth');
const { createMessageController } = require('../controller/message-controller');
const { createFileController } = require('../controller/image-controller');
const { createConversationController } = require('../controller/conversation-controller');
const User = require('../modal/User');
const { getUser } = require('../controller/user-controller');

const TEST_JWT_SECRET = 'logging-test-secret-key-at-least-32-chars';
const TEST_GOOGLE_CLIENT_ID = 'logging-test-client.apps.googleusercontent.com';

const startApp = (app) =>
    new Promise((resolve) => {
        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port });
        });
    });

const requestHttp = (port, { method = 'GET', path = '/', headers = {}, body = undefined } = {}) =>
    new Promise((resolve, reject) => {
        const encoded = body !== undefined ? JSON.stringify(body) : undefined;
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: {
                ...(encoded !== undefined
                    ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) }
                    : {}),
                ...headers
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = JSON.parse(raw);
                } catch (_err) {
                    json = null;
                }
                resolve({ statusCode: res.statusCode, headers: res.headers, raw, json });
            });
        });
        req.on('error', reject);
        if (encoded !== undefined) req.write(encoded);
        req.end();
    });

describe('Server-side structured activity logging & redaction', () => {
    let originalLog;
    let originalWarn;
    let originalError;
    let capturedLines;

    beforeEach(() => {
        capturedLines = [];
        originalLog = console.log;
        originalWarn = console.warn;
        originalError = console.error;
        console.log = (...args) => capturedLines.push({ stream: 'log', raw: args.join(' ') });
        console.warn = (...args) => capturedLines.push({ stream: 'warn', raw: args.join(' ') });
        console.error = (...args) => capturedLines.push({ stream: 'error', raw: args.join(' ') });
    });

    afterEach(() => {
        console.log = originalLog;
        console.warn = originalWarn;
        console.error = originalError;
    });

    const parseCapturedJsonLogs = () =>
        capturedLines
            .map((entry) => {
                try {
                    return { stream: entry.stream, data: JSON.parse(entry.raw), raw: entry.raw };
                } catch (_err) {
                    return null;
                }
            })
            .filter(Boolean);

    it('redacts tokens, secrets, cookies, credentials, Bearer strings, and JWT patterns while preserving userSub and email', () => {
        const sampleJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.signaturepart123';
        const sanitized = sanitizeLogValue({
            userSub: 'google-sub-123',
            email: 'alice@example.com',
            token: sampleJwt,
            refreshToken: 'opaque-refresh-secret-999',
            credential: 'google-id-token-secret',
            authorization: `Bearer ${sampleJwt}`,
            cookie: 'wa_rt=opaque-refresh-secret-999',
            jwtSecret: 'super-secret-value',
            nestedError: new Error(`Failed auth with Bearer ${sampleJwt} and ${sampleJwt}`)
        });

        assert.equal(sanitized.userSub, 'google-sub-123');
        assert.equal(sanitized.email, 'alice@example.com');
        assert.equal(sanitized.token, REDACTED_VALUE);
        assert.equal(sanitized.refreshToken, REDACTED_VALUE);
        assert.equal(sanitized.credential, REDACTED_VALUE);
        assert.equal(sanitized.authorization, REDACTED_VALUE);
        assert.equal(sanitized.cookie, REDACTED_VALUE);
        assert.equal(sanitized.jwtSecret, REDACTED_VALUE);
        assert.ok(!sanitized.nestedError.message.includes(sampleJwt));
        assert.ok(sanitized.nestedError.message.includes(REDACTED_VALUE));

        const formatted = formatLogEntry('info', 'audit.test', {
            userSub: 'google-sub-123',
            email: 'alice@example.com',
            token: sampleJwt
        });
        const parsed = JSON.parse(formatted);
        assert.equal(parsed.event, 'audit.test');
        assert.equal(parsed.userSub, 'google-sub-123');
        assert.equal(parsed.email, 'alice@example.com');
        assert.equal(parsed.token, REDACTED_VALUE);
    });

    it('logs userSub and email on login, refresh, and logout without ever logging JWTs, Google credentials, or refresh tokens', async () => {
        const users = [];
        const sessions = [];

        const userModel = {
            async findOne(query) {
                const found = users.find((u) => u.sub === query.sub);
                return found ? { ...found } : null;
            },
            async findOneAndUpdate(query, update, options = {}) {
                let user = users.find((u) => u.sub === query.sub);
                if (!user && options.upsert) {
                    user = {
                        _id: `user-${users.length + 1}`,
                        ...(update.$setOnInsert || {}),
                        ...(update.$set || {})
                    };
                    users.push(user);
                } else if (user && update.$set) {
                    Object.assign(user, update.$set);
                }
                return user ? { ...user } : null;
            }
        };

        const refreshSessionModel = {
            async create(doc) {
                const record = { _id: `sess-${sessions.length + 1}`, ...doc };
                sessions.push(record);
                return { ...record };
            },
            async findOne(query) {
                const found = sessions.find((s) =>
                    Object.entries(query).every(([k, v]) => String(s[k]) === String(v))
                );
                return found ? { ...found } : null;
            },
            async findOneAndUpdate(query, update) {
                const found = sessions.find((s) =>
                    Object.entries(query).every(([k, v]) =>
                        v === null ? s[k] === null : String(s[k]) === String(v)
                    )
                );
                if (!found) return null;
                if (update.$set) Object.assign(found, update.$set);
                return { ...found };
            },
            async updateMany(query, update) {
                let count = 0;
                for (const s of sessions) {
                    const match = Object.entries(query).every(([k, v]) =>
                        v === null ? s[k] === null : String(s[k]) === String(v)
                    );
                    if (match && update.$set) {
                        Object.assign(s, update.$set);
                        count += 1;
                    }
                }
                return { modifiedCount: count };
            }
        };

        const rawGoogleCredential = 'super-sensitive-google-id-token-credential-xyz';
        const rawOpaqueRefresh = 'super-secret-refresh-token-value-1';
        let refreshSeq = 0;

        const controller = createAuthController({
            userModel,
            refreshSessionModel,
            getConfig: () => ({
                googleClientId: TEST_GOOGLE_CLIENT_ID,
                jwtSecret: TEST_JWT_SECRET,
                jwtIssuer: 'whatsapp-clone-api',
                jwtAudience: 'whatsapp-clone-client',
                nodeEnv: 'development',
                allowedOrigins: ['http://localhost:3000'],
                refreshSessionTtlMs: 7 * 24 * 60 * 60 * 1000
            }),
            getOAuthClient: () => ({
                async verifyIdToken({ idToken }) {
                    if (idToken !== rawGoogleCredential) {
                        throw new Error('Bad credential');
                    }
                    return {
                        getPayload: () => ({
                            aud: TEST_GOOGLE_CLIENT_ID,
                            iss: 'https://accounts.google.com',
                            exp: Math.floor(Date.now() / 1000) + 3600,
                            email_verified: true,
                            sub: 'google-sub-alice',
                            email: 'Alice.Unique@example.com',
                            name: 'Alice Unique',
                            picture: 'https://example.com/alice.png'
                        })
                    };
                }
            }),
            isDatabaseReady: () => true,
            generateRefreshToken: () => {
                refreshSeq += 1;
                return refreshSeq === 1 ? rawOpaqueRefresh : `${rawOpaqueRefresh}-rotated-${refreshSeq}`;
            }
        });

        const app = express();
        app.use(express.json());
        app.post('/auth/google', controller.googleLogin);
        app.post('/auth/refresh', controller.refreshSession);
        app.post('/auth/logout', controller.logout);

        const { server, port } = await startApp(app);
        try {
            // 1. Login
            const loginRes = await requestHttp(port, {
                method: 'POST',
                path: '/auth/google',
                body: { credential: rawGoogleCredential }
            });
            assert.equal(loginRes.statusCode, 200);
            const issuedJwt = loginRes.json.token;
            const setCookieHeader = loginRes.headers['set-cookie']?.[0] || '';
            const cookiePair = setCookieHeader.split(';')[0];

            // 2. Refresh
            const refreshRes = await requestHttp(port, {
                method: 'POST',
                path: '/auth/refresh',
                headers: { Cookie: cookiePair }
            });
            assert.equal(refreshRes.statusCode, 200);
            const refreshedJwt = refreshRes.json.token;
            const rotatedCookiePair = (refreshRes.headers['set-cookie']?.[0] || '').split(';')[0];

            // 3. Logout
            const logoutRes = await requestHttp(port, {
                method: 'POST',
                path: '/auth/logout',
                headers: { Cookie: rotatedCookiePair }
            });
            assert.equal(logoutRes.statusCode, 200);

            const logs = parseCapturedJsonLogs();
            const loginLog = logs.find((l) => l.data.event === 'auth.login.success');
            const refreshLog = logs.find((l) => l.data.event === 'auth.refresh.success');
            const logoutLog = logs.find((l) => l.data.event === 'auth.logout.success');

            assert.ok(loginLog, 'Expected auth.login.success log');
            assert.equal(loginLog.data.userSub, 'google-sub-alice');
            assert.equal(loginLog.data.email, 'Alice.Unique@example.com');

            assert.ok(refreshLog, 'Expected auth.refresh.success log');
            assert.equal(refreshLog.data.userSub, 'google-sub-alice');
            assert.equal(refreshLog.data.email, 'Alice.Unique@example.com');

            assert.ok(logoutLog, 'Expected auth.logout.success log');
            assert.equal(logoutLog.data.userSub, 'google-sub-alice');
            assert.equal(logoutLog.data.email, 'Alice.Unique@example.com');

            const allRawLogs = capturedLines.map((c) => c.raw).join('\n');
            assert.ok(!allRawLogs.includes(rawGoogleCredential), 'Google credential leaked into logs');
            assert.ok(!allRawLogs.includes(issuedJwt), 'Issued JWT leaked into logs');
            assert.ok(!allRawLogs.includes(refreshedJwt), 'Refreshed JWT leaked into logs');
            assert.ok(!allRawLogs.includes(rawOpaqueRefresh), 'Refresh token leaked into logs');
            assert.ok(!allRawLogs.includes(TEST_JWT_SECRET), 'JWT secret leaked into logs');
        } finally {
            server.close();
        }
    });

    it('logs auth.login.failed and auth.bearer.rejected on invalid attempts without exposing tokens', async () => {
        const authController = createAuthController({
            userModel: { findOne: async () => null, findOneAndUpdate: async () => null },
            refreshSessionModel: { create: async () => ({}), findOne: async () => null },
            getConfig: () => ({
                googleClientId: TEST_GOOGLE_CLIENT_ID,
                jwtSecret: TEST_JWT_SECRET,
                jwtIssuer: 'whatsapp-clone-api',
                jwtAudience: 'whatsapp-clone-client',
                nodeEnv: 'development',
                allowedOrigins: ['http://localhost:3000'],
                refreshSessionTtlMs: 10000
            }),
            getOAuthClient: () => ({
                async verifyIdToken() {
                    throw new Error('Wrong number of segments in Token: bad.secret.credential');
                }
            }),
            isDatabaseReady: () => true
        });

        const requireAuth = createRequireAuth({
            getConfig: () => ({
                jwtSecret: TEST_JWT_SECRET,
                jwtIssuer: 'whatsapp-clone-api',
                jwtAudience: 'whatsapp-clone-client'
            })
        });

        const app = express();
        app.use(express.json());
        app.use(createRequestLoggerMiddleware());
        app.post('/auth/google', authController.googleLogin);
        app.get('/protected', requireAuth, (_req, res) => res.json({ ok: true }));

        const { server, port } = await startApp(app);
        try {
            const badLogin = await requestHttp(port, {
                method: 'POST',
                path: '/auth/google',
                body: { credential: 'invalid-google-token-secret' }
            });
            assert.equal(badLogin.statusCode, 401);

            const badBearer = await requestHttp(port, {
                method: 'GET',
                path: '/protected',
                headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.invalidSigValue' }
            });
            assert.equal(badBearer.statusCode, 401);

            const logs = parseCapturedJsonLogs();
            const failedLoginLog = logs.find((l) => l.data.event === 'auth.login.failed');
            const bearerRejectedLog = logs.find((l) => l.data.event === 'auth.bearer.rejected');
            const httpLogs = logs.filter((l) => l.data.event === 'http.request');

            assert.ok(failedLoginLog, 'Expected auth.login.failed log');
            assert.equal(failedLoginLog.data.statusCode, 401);
            assert.ok(bearerRejectedLog, 'Expected auth.bearer.rejected log');
            assert.equal(bearerRejectedLog.data.path, '/protected');
            assert.equal(httpLogs.length, 2);
            assert.ok(httpLogs.every((l) => typeof l.data.requestId === 'string' && typeof l.data.durationMs === 'number'));

            const allRawLogs = capturedLines.map((c) => c.raw).join('\n');
            assert.ok(!allRawLogs.includes('invalid-google-token-secret'));
            assert.ok(!allRawLogs.includes('invalidSigValue'));
        } finally {
            server.close();
        }
    });

    it('logs message, conversation, and file access events without leaking private message text', async () => {
        const messages = [];
        const savedConvUpdates = [];

        const conversationModel = {
            async findByIdAndUpdate(id, update) {
                savedConvUpdates.push({ id, update });
                return { _id: id };
            },
            async findById(id) {
                return { _id: id, members: ['sub-alice', 'sub-bob'], historyGeneration: 1 };
            }
        };

        class FakeMessage {
            constructor(doc) {
                Object.assign(this, doc, { _id: 'msg-log-1' });
            }
            async save() {
                messages.push(this);
                return this;
            }
        }
        FakeMessage.findById = async (id) => messages.find((m) => String(m._id) === String(id)) || null;
        FakeMessage.findOneAndUpdate = async (query, update) => {
            const found = messages.find((m) => String(m._id) === String(query._id));
            if (!found) return null;
            if (update.$set) Object.assign(found, update.$set);
            if (update.$unset?.attachment) delete found.attachment;
            return { ...found };
        };
        FakeMessage.find = async () => messages;

        const messageController = createMessageController({
            messageModel: FakeMessage,
            conversationModel,
            conversationUserStateModel: null,
            emitToUsers: () => {},
            cleanupAttachmentFile: async () => ({ deleted: true }),
            isDatabaseReady: () => true
        });

        const fileController = createFileController({
            getBuckets: () => ({ primaryBucket: null, legacyBucket: null }),
            messageModel: FakeMessage,
            conversationUserStateModel: null,
            isDatabaseReady: () => true
        });

        const conversationController = createConversationController({
            conversationModel,
            messageModel: FakeMessage,
            userModel: { find: async () => [] },
            conversationUserStateModel: {
                async findOneAndUpdate() {
                    return { clearedAt: new Date('2026-12-14T10:00:00.000Z') };
                },
                async find() {
                    return [{ userSub: 'sub-alice', clearedAt: new Date('2026-12-14T10:00:00.000Z'), purgeAckGeneration: 1 }];
                }
            },
            emitToUsers: () => {},
            isDatabaseReady: () => true
        });

        const sendRes = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; }
        };
        await messageController.newMessage({
            body: {
                conversationId: 'conv-log-1',
                senderId: 'sub-alice',
                receiverId: 'sub-bob',
                type: 'text',
                text: 'TOP SECRET PRIVATE MESSAGE BODY DO NOT LOG'
            }
        }, sendRes);
        assert.equal(sendRes.statusCode, 200);

        const delRes = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; }
        };
        await messageController.deleteMessageForEveryone({
            user: { sub: 'sub-alice' },
            params: { messageId: 'msg-log-1' }
        }, delRes);
        assert.equal(delRes.statusCode, 200);

        const clearRes = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; }
        };
        await conversationController.clearConversation({
            user: { sub: 'sub-alice' },
            params: { id: 'conv-log-1' }
        }, clearRes);
        assert.equal(clearRes.statusCode, 200);

        const badUploadRes = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; }
        };
        await fileController.uploadImage({
            user: { sub: 'sub-alice' },
            file: {
                originalname: 'malware.exe',
                mimetype: 'application/x-msdownload',
                size: 12,
                buffer: Buffer.from('MZ123456')
            }
        }, badUploadRes);
        assert.equal(badUploadRes.statusCode, 400);

        logUserActivity('manual.probe', { userSub: 'sub-alice' });

        const logs = parseCapturedJsonLogs();
        assert.ok(logs.some((l) => l.data.event === 'message.sent' && l.data.senderId === 'sub-alice'));
        assert.ok(logs.some((l) => l.data.event === 'message.deleted_for_everyone' && l.data.actorSub === 'sub-alice'));
        assert.ok(logs.some((l) => l.data.event === 'conversation.cleared' && l.data.userSub === 'sub-alice'));
        assert.ok(logs.some((l) => l.data.event === 'file.upload_rejected' && l.data.userSub === 'sub-alice'));

        const allRawLogs = capturedLines.map((c) => c.raw).join('\n');
        assert.ok(!allRawLogs.includes('TOP SECRET PRIVATE MESSAGE BODY DO NOT LOG'), 'Private message text leaked into logs');
    });

    it('getUser returns 200 with user list and logs users.listed without ReferenceError', async () => {
        const originalFind = User.find;
        User.find = () => ({
            sort: async () => [
                { sub: 'sub-alice', name: 'Alice', email: 'alice@example.com' },
                { sub: 'sub-bob', name: 'Bob', email: 'bob@example.com' }
            ]
        });

        try {
            const res = {
                statusCode: 200,
                status(code) { this.statusCode = code; return this; },
                json(payload) { this.body = payload; return this; }
            };
            await getUser({ user: { sub: 'sub-alice' } }, res);

            assert.equal(res.statusCode, 200);
            assert.equal(res.body.length, 2);

            const logs = parseCapturedJsonLogs();
            const listedLog = logs.find((l) => l.data.event === 'users.listed');
            assert.ok(listedLog, 'Expected users.listed log entry');
            assert.equal(listedLog.data.actorSub, 'sub-alice');
            assert.equal(listedLog.data.count, 2);
        } finally {
            User.find = originalFind;
        }
    });
});
